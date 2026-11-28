import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app


class WorkflowEngineTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.db = Path(self.tempdir.name) / "test.sqlite3"
        app.init_db(self.db)

    def tearDown(self):
        self.tempdir.cleanup()

    def run_case(self, case):
        return app.decide_after_sales(case, self.db, use_model=False)

    def test_unshipped_paid_order_full_refund(self):
        result = self.run_case(app.DEMO_CASES["unshipped"])
        self.assertEqual(result["decision"]["disposition"], "refund_only")
        self.assertEqual(result["decision"]["amount"], 129.9)
        self.assertIn("R02", result["decision"]["rules"])
        self.assertIsNotNone(result["decision"]["ticket_id"])
        self.assertEqual(app.get_db_order("A1001", self.db)["after_sales_state"], "simulated_refund_approved")

    def test_quality_issue_with_evidence_return_refund(self):
        result = self.run_case(app.DEMO_CASES["quality"])
        self.assertEqual(result["decision"]["disposition"], "return_refund")
        self.assertEqual(result["decision"]["amount"], 119.9)
        self.assertIn("R04", result["decision"]["rules"])
        self.assertEqual(app.get_db_order("A1002", self.db)["after_sales_state"], "return_refund_pending")

    def test_seven_day_no_reason(self):
        result = self.run_case(app.DEMO_CASES["no_reason"])
        self.assertEqual(result["decision"]["disposition"], "return_refund")
        self.assertIn("R05", result["decision"]["rules"])

    def test_high_risk_freeze_to_human(self):
        result = self.run_case(app.DEMO_CASES["risk"])
        self.assertEqual(result["decision"]["disposition"], "human_review")
        self.assertIn("R08", result["decision"]["rules"])
        self.assertEqual(app.get_db_order("A1004", self.db)["after_sales_state"], "manual_review")

    def test_unknown_order_does_not_create_ticket(self):
        result = self.run_case(app.DEMO_CASES["unknown_order"])
        self.assertEqual(result["decision"]["disposition"], "not_found")
        self.assertIn("R01", result["decision"]["rules"])
        self.assertNotIn("ticket_id", result["decision"])

    def test_logistics_timeout_escalates(self):
        result = self.run_case(app.DEMO_CASES["logistics_timeout"])
        self.assertEqual(result["decision"]["disposition"], "human_review")
        self.assertIn("EX-TOOL-TIMEOUT", result["decision"]["rules"])
        self.assertEqual(app.get_db_order("A1002", self.db)["after_sales_state"], "manual_review")

    def test_not_owner_rejected(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["user_id"] = "buyer_002"
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "not_found")
        self.assertEqual(result["decision"]["rules"], ["R01"])

    def test_duplicate_request_returns_existing_ticket(self):
        first = self.run_case(app.DEMO_CASES["quality"])
        second = self.run_case(app.DEMO_CASES["quality"])
        self.assertEqual(second["decision"]["disposition"], "existing_case")
        self.assertEqual(first["decision"]["ticket_id"], second["decision"]["ticket_id"])

    def test_price_protection_difference(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["current_message"] = "订单A1001降价了，申请价保退差价。"
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "price_difference_refund")
        self.assertEqual(result["decision"]["amount"], 10.0)

    def test_single_order_auto_selected_when_missing(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["order_id"] = ""
        case["current_message"] = "我要退款，帮我看看我的订单。"
        result = self.run_case(case)
        self.assertEqual(result["facts"]["order_id"], "A1001")
        self.assertTrue(any(step["tool"] == "list_user_orders" for step in result["trace"]))

    def test_multiple_orders_requires_confirmation(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["order_id"] = ""
        case["current_message"] = "我要退款，帮我看看我的订单。"
        with app.connect(self.db) as db:
            extra = dict(app.SEED_ORDERS[0])
            extra["order_id"] = "A1099"
            extra["user_id"] = "buyer_001"
            db.execute("INSERT INTO orders(order_id,user_id,payload_json,state,updated_at) VALUES(?,?,?,?,?)",
                       ("A1099", "buyer_001", json.dumps(extra, ensure_ascii=False), "none", "2026-11-27T00:00:00+00:00"))
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "need_more_info")
        self.assertIn("EX-ORDER-AMBIGUOUS", result["decision"]["rules"])

    def test_audit_log_written(self):
        result = self.run_case(app.DEMO_CASES["quality"])
        state = app.latest_state(self.db)
        ids = [row["audit_id"] for row in state["audits"]]
        self.assertIn(result["audit_id"], ids)

    def test_legacy_log_aliases(self):
        path = Path(__file__).resolve().parents[1] / "data" / "sample_inputs" / "legacy_log.json"
        result = self.run_case(json.loads(path.read_text(encoding="utf-8")))
        self.assertEqual(result["facts"]["order_id"], "A1004")
        self.assertEqual(result["decision"]["disposition"], "return_refund")
        self.assertEqual(result["facts"]["extractor"], "offline_rules")

    def test_complex_log_sample(self):
        path = Path(__file__).resolve().parents[1] / "data" / "sample_inputs" / "complex_log.json"
        result = self.run_case(json.loads(path.read_text(encoding="utf-8")))
        self.assertEqual(result["decision"]["disposition"], "refund_only")
        self.assertIn("R02", result["decision"]["rules"])
        self.assertEqual(len(result["trace"]), 14)

    def test_event_stream_log(self):
        path = Path(__file__).resolve().parents[1] / "data" / "sample_inputs" / "event_stream_log.json"
        result = self.run_case(json.loads(path.read_text(encoding="utf-8")))
        self.assertEqual(result["facts"]["order_id"], "A3000")
        self.assertEqual(result["decision"]["disposition"], "return_refund")
        self.assertIn("R04", result["decision"]["rules"])

    def test_order_embedded_in_log_is_imported(self):
        case = dict(app.DEMO_CASES["quality"])
        case["user_id"] = "buyer_009"
        case["order_id"] = "A2000"
        case["orders"] = [{
            "order_id": "A2000", "user_id": "buyer_009", "paid": True, "payment_status": "paid",
            "shipment_status": "delivered", "delivered_at": "2026-11-26T10:00:00+08:00",
            "paid_at": "2026-11-25T10:00:00+08:00",
            "items": [{"product_id": "P100", "name": "便携咖啡杯", "category": "日用百货", "quantity": 1, "unit_price": 129.9}],
            "goods_amount": 129.9, "shipping_fee": 0.0, "discount_amount": 0.0, "paid_amount": 129.9,
            "after_sales_state": "none",
        }]
        result = self.run_case(case)
        self.assertEqual(result["facts"]["order_id"], "A2000")
        self.assertEqual(result["decision"]["disposition"], "return_refund")

    def test_scripted_user_simulator(self):
        case, meta = app.simulate_user_case("scripted", "quality")
        self.assertEqual(meta["mode"], "scripted")
        self.assertTrue(case.get("orders"))
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "return_refund")

    def test_reply_guard_blocks_internal_info(self):
        issues = app.validate_reply("请访问 http://internal.example.com 查看，风险分是80", {}, {})
        self.assertGreaterEqual(len(issues), 2)

    def test_evidence_text_mismatch_goes_to_human(self):
        from unittest.mock import patch
        case = dict(app.DEMO_CASES["quality"])
        case["evidence"] = {"provided": True, "description": "damage.png", "images": [{"name": "damage.png", "media_type": "image/png"}], "sufficient": True}
        with patch.object(app, "extract_multimodal", return_value={"used": True, "summary": "图片为纯色背景，画面中未观察商品实物，无破损痕迹。", "source": "vision_model:deepseek-v4.1-flash", "modalities": ["image"]}):
            result = self.run_case(case)
        self.assertIn("EX-EVIDENCE-MISMATCH", result["decision"]["rules"])
        self.assertEqual(result["decision"]["disposition"], "human_review")

    def test_evidence_text_consistent(self):
        result = app.assess_evidence_consistency(
            {"current_message": "杯子有裂纹", "evidence": {"provided": True}},
            {"evidence_description": "裂纹照片", "intent": "quality_issue"},
            {"summary": "商品杯身有明显裂纹，包装完好。", "source": "vision_model:deepseek-v4.1-flash"},
        )
        self.assertEqual(result["status"], "consistent")

    def test_wrong_item_with_unrelated_image_goes_to_inventory_review(self):
        case = {
            "user_id": "buyer_003", "order_id": "A1003",
            "current_message": "我收到的是袜子，根本不是充电器，发错货了。",
            "conversation_history": [], "merchant_config": {}, "products": [app.PRODUCTS["P400"]],
            "evidence": {"provided": True, "description": "收到的实物照片", "sufficient": True},
            "user_risk": {"refund_rate": 0.05, "linked_accounts": 1},
        }
        with unittest.mock.patch.object(app, "extract_multimodal", return_value={"used": True, "summary": "图片里是一双黑色袜子。", "source": "vision_model:deepseek-v4.1-flash", "modalities": ["image"]}):
            result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "human_review")
        self.assertIn("R11", result["decision"]["rules"])
        self.assertIn("EX-WRONG-ITEM", result["decision"]["rules"])
        self.assertIn("库存", result["decision"]["summary"])

    def test_wrong_item_without_evidence_requests_photos(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["order_id"] = "A1003"
        case["user_id"] = "buyer_003"
        case["current_message"] = "你们发错货了，我要退款。"
        case["evidence"] = {"provided": False}
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "need_evidence")
        self.assertIn("EX-WRONG-ITEM", result["decision"]["rules"])

    def test_coupon_partial_refund_recalculates_threshold(self):
        case = {
            "user_id": "buyer_006", "order_id": "A1006",
            "current_message": "A1006我只想退充电器，杯子保留，商品完好，走七天无理由。",
            "conversation_history": [], "merchant_config": {}, "products": [app.PRODUCTS["P100"], app.PRODUCTS["P400"]],
            "evidence": {"provided": False}, "user_risk": {"refund_rate": 0.03, "linked_accounts": 1},
        }
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "return_refund")
        self.assertIn("R12", result["decision"]["rules"])
        self.assertEqual(result["decision"]["amount"], 59.0)
        self.assertTrue(result["decision"]["amount_breakdown"]["coupon_recalculated"])

    def test_warranty_boundary_switches_to_warranty_service(self):
        case = {
            "user_id": "buyer_007", "order_id": "A1007",
            "current_message": "订单A1007的充电器有故障，已经过了很久，但应该还在质保期，请处理。",
            "conversation_history": [], "merchant_config": {"quality_claim_days": 15, "warranty_days": 365},
            "products": [app.PRODUCTS["P400"]], "evidence": {"provided": True, "description": "故障视频", "sufficient": True},
            "user_risk": {"refund_rate": 0.02, "linked_accounts": 1},
        }
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "human_review")
        self.assertIn("R13", result["decision"]["rules"])

    def test_workflow_has_required_node_types(self):
        node_types = {node["type"] for node in app.WORKFLOW_NODES}
        self.assertTrue({"code", "tool", "ifelse", "loop", "llm"}.issubset(node_types))

    def test_spam_supplier_ad_with_wechat_blocked_without_ticket(self):
        case = {
            "user_id": "spam_bot_01",
            "current_message": "老板你好，我们是深圳源头工厂一手货源一件代发，爆款低价供货，加我微信 wx_factory8899 详聊！",
            "conversation_history": [],
        }
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        self.assertIsNone(result["decision"].get("ticket_id"))
        self.assertNotIn("wx_factory8899", result["reply"]["text"])
        self.assertEqual(len(app.latest_state(self.db)["tickets"]), 0)
        self.assertGreaterEqual(len(app.latest_state(self.db)["audits"]), 1)

    def test_spam_qq_group_lure_without_order_blocked(self):
        case = {
            "user_id": "spam_bot_03",
            "current_message": "你好，加QQ 88776655 进群免费领内部优惠券！",
            "conversation_history": [],
        }
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        self.assertIn("qq:88***55", result["decision"]["spam_guard"]["masked_contacts"])

    def test_spam_brushing_ad_with_phone_and_url_blocked_and_masked(self):
        case = {
            "user_id": "spam_bot_02",
            "current_message": "专业淘宝刷单补单代运营冲销量，电话13812345678，点链接 https://t.cn/promo999 领方案",
            "conversation_history": [],
        }
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        guard = result["decision"]["spam_guard"]
        self.assertIn("phone:138****5678", guard["masked_contacts"])
        self.assertNotIn("13812345678", str(guard))

    def test_normal_buyer_sharing_phone_number_not_false_positive(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["current_message"] = "你好，订单A1001还没发货，我新手机号是13987654321，不想要了申请全额退款。"
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "refund_only")
        self.assertIn("R02", result["decision"]["rules"])
        self.assertNotIn("EX-SPAM-AD", result["decision"]["rules"])

    def test_legit_order_with_off_platform_wechat_lure_escalates_human(self):
        case = dict(app.DEMO_CASES["unshipped"])
        case["current_message"] = "订单A1001还没发货我要退款，别走平台了加我微信 wx_private99 私下转账返现吧"
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "human_review")
        self.assertIn("R08", result["decision"]["rules"])
        self.assertIn("EX-OFF-PLATFORM", result["decision"]["rules"])

    def test_l1_obfuscated_homophone_and_dashed_phone_blocked(self):
        case = {
            "user_id": "spam_bot_04",
            "current_message": "老板同款拿货价走量，加个绿泡泡或打 1-3-8-1-2-3-4-5-6-7-8 详聊",
            "conversation_history": [],
        }
        result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        self.assertEqual(result["decision"]["spam_guard"]["detection_layer"], "L1_ANTI_OBFUSCATION_RULE")
        self.assertIn("phone:138****5678", result["decision"]["spam_guard"]["masked_contacts"])

    def test_l2_multimodal_qr_poster_ad_blocked_for_stranger(self):
        case = {
            "user_id": "stranger_99",
            "current_message": "老板看看这个",
            "conversation_history": [],
            "evidence": {"provided": True, "images": [{"name": "poster.jpg", "media_type": "image/jpeg"}]},
        }
        with unittest.mock.patch.object(
            app,
            "extract_multimodal",
            return_value={
                "used": True,
                "summary": "图片是一张工厂批发报价单，底部带有微信二维码和招代理字样。",
                "source": "vision_model:deepseek-v4.1-flash",
                "modalities": ["image"],
            },
        ):
            result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        self.assertEqual(result["decision"]["spam_guard"]["detection_layer"], "L2_MULTIMODAL_VISION_GUARD")
        self.assertEqual(len(app.latest_state(self.db)["tickets"]), 0)

    def test_l3_subtle_slang_caught_by_llm_semantic_guard(self):
        case = {
            "user_id": "stranger_100",
            "current_message": "老板您好，我们这边同款可以帮您压低三成进货成本，方便私下聊聊吗",
            "conversation_history": [],
        }
        with unittest.mock.patch.object(
            app,
            "extract_with_model",
            return_value={
                "extractor": "model",
                "intent": "spam_ad",
                "order_id": None,
                "item_condition": "unknown",
                "evidence_description": None,
                "explicit_human": False,
                "angry_or_distressed": False,
                "spam_or_ad_detected": True,
            },
        ):
            result = app.decide_after_sales(case, self.db, use_model=True)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        self.assertEqual(result["decision"]["spam_guard"]["detection_layer"], "L3_LLM_SEMANTIC_GUARD")

    def test_cost_aware_gate_skips_trusted_buyer_and_scans_stranger(self):
        trusted_gate = app.risk_engine.should_run_deep_spam_check(
            user_profile={"account_age_days": 420},
            has_store_order=True,
            has_multimodal=False,
            l1_result={"action": "pass", "gray_suspect": False, "inferred_after_sales": True},
        )
        self.assertFalse(trusted_gate["run_deep_check"])
        self.assertEqual(trusted_gate["gate_tier"], "TRUSTED_SKIP")

        stranger_gate = app.risk_engine.should_run_deep_spam_check(
            user_profile={"account_age_days": 5},
            has_store_order=False,
            has_multimodal=True,
            l1_result={"action": "pass", "gray_suspect": False, "inferred_after_sales": False},
        )
        self.assertTrue(stranger_gate["run_deep_check"])
        self.assertEqual(stranger_gate["gate_tier"], "DEEP_SCAN_REQUIRED")

    def test_short_wholesale_and_yiwu_spam_with_agent_greeting_never_refunds(self):
        # 复现现场截屏场景：即使历史记录里有客服开场白（含“售后”字样）且选中了未发货订单 A1001，
        # 发“老板，批发价”或“老板，义乌低价货源”也绝不能误触发退款！
        for msg in ("老板，批发价", "老板，义乌低价货源"):
            case = {
                "user_id": "buyer_001",
                "order_id": "A1001",
                "current_message": msg,
                "conversation_history": [
                    {"role": "assistant", "content": "您好，我是河套生活小店售后助手，已收到您的消息。请问这笔订单遇到了什么问题？"}
                ],
            }
            result = self.run_case(case)
            self.assertEqual(result["decision"]["disposition"], "spam_blocked", msg)
            self.assertIn("EX-SPAM-AD", result["decision"]["rules"], msg)
            self.assertEqual(app.get_db_order("A1001", self.db)["after_sales_state"], "none", msg)

    def test_image_only_ad_blocked_even_after_prior_refund_turn(self):
        case = {
            "user_id": "buyer_001",
            "order_id": "A1001",
            "current_message": "[图片/视频]",
            "conversation_history": [
                {"role": "user", "content": "订单A1001还没发货，申请退款"},
                {"role": "assistant", "content": "已为您登记模拟退款。"},
            ],
            "evidence": {"provided": True, "images": [{"name": "ad.jpg", "media_type": "image/jpeg"}]},
        }
        with unittest.mock.patch.object(
            app,
            "extract_multimodal",
            return_value={
                "used": True,
                "summary": "图片中仅有一行文字，内容为“老板，低价货源18129443002”，包含手机号码联系方式，属于商业推广或招揽信息。",
                "source": "vision_model:deepseek-chat",
                "modalities": ["image"],
            },
        ):
            result = self.run_case(case)
        self.assertEqual(result["decision"]["disposition"], "spam_blocked")
        self.assertIn("EX-SPAM-AD", result["decision"]["rules"])
        self.assertEqual(result["decision"]["spam_guard"]["detection_layer"], "L2_MULTIMODAL_VISION_GUARD")
        self.assertIn("image_phone:181****3002", result["decision"]["spam_guard"]["masked_contacts"])
        self.assertIn("谢绝商业推广", result["reply"]["text"])

    def test_calc_refund_algorithm_a_buyer_vs_seller_and_gift(self):
        # 对齐 SHOP_RULES.md 第4.1节 & 第6节验收样例3：16000数码 + 5000零食，满20000减3000，实付18000，赠品500分
        order = {
            "order_id": "ORD-406",
            "goods_gross_cents": 21000,
            "goods_paid_cents": 18000,
            "original_shipping_paid_cents": 0,
            "items": [
                {"order_item_id": "ORD-406-1", "product_id": "PROD-EL-302", "quantity": 1, "unit_price_cents": 16000, "line_gross_cents": 16000, "allocated_discount_cents": 2286, "line_paid_cents": 13714},
                {"order_item_id": "ORD-406-2", "product_id": "PROD-SN-401", "quantity": 1, "unit_price_cents": 5000, "line_gross_cents": 5000, "allocated_discount_cents": 714, "line_paid_cents": 4286},
            ],
            "promotions": [
                {"promotion_id": "PROMO-200-30", "promotion_type": "FULL_REDUCTION", "rule_name": "满200减30", "scope": "ALL", "tiers": [{"threshold_cents": 20000, "discount_cents": 3000}], "discount_cents": 3000, "eligible_order_item_ids": ["ORD-406-1", "ORD-406-2"]}
            ],
            "gift_items": [{"gift_id": "G1", "disclosed_value_cents": 500, "gift_return_status": "NOT_RETURNED"}],
        }
        # 1) 个人退零食（无赠品扣款传0）：应退 2000 分 = 20.00 元
        buyer_no_gift = app.calc_refund_amount(order, ["ORD-406-2"], responsibility="buyer", gift_deduction_cents=0)
        self.assertEqual(buyer_no_gift["amount_cents"], 2000)
        self.assertEqual(buyer_no_gift["amount"], 20.0)
        self.assertTrue(buyer_no_gift["coupon_recalculated"])
        # 2) 个人退零食（未退500分赠品）：净退 1500 分 = 15.00 元，历史计价基数仍为 2000 分
        buyer_with_gift = app.calc_refund_amount(order, ["ORD-406-2"], responsibility="buyer")
        self.assertEqual(buyer_with_gift["amount_cents"], 1500)
        self.assertEqual(buyer_with_gift["calc_trace"]["settled_goods_basis_cents"], 2000)
        self.assertEqual(buyer_with_gift["calc_trace"]["gift_deduction_cents"], 500)
        # 3) 商家质量责任退零食：不惩罚扣回满减，按固定分摊退 4286 分 = 42.86 元
        seller_fault = app.calc_refund_amount(order, ["ORD-406-2"], responsibility="seller")
        self.assertEqual(seller_fault["amount_cents"], 4286)
        self.assertEqual(seller_fault["amount"], 42.86)
        self.assertFalse(seller_fault["coupon_recalculated"])

    def test_calc_refund_tiered_downgrade_stacked_coupons_and_qty_split(self):
        # 1) 阶梯降档：22900 + 12900 = 35800，满20000减3000/满30000减5000，实付30800；退12900剩22900降3000档 -> 退10900分
        ord_tier = {
            "goods_gross_cents": 35800, "goods_paid_cents": 30800, "original_shipping_paid_cents": 0,
            "items": [
                {"order_item_id": "T-1", "quantity": 1, "unit_price_cents": 22900, "line_gross_cents": 22900, "allocated_discount_cents": 3198, "line_paid_cents": 19702},
                {"order_item_id": "T-2", "quantity": 1, "unit_price_cents": 12900, "line_gross_cents": 12900, "allocated_discount_cents": 1802, "line_paid_cents": 11098},
            ],
            "promotions": [
                {"promotion_id": "TIER", "tiers": [{"threshold_cents": 20000, "discount_cents": 3000}, {"threshold_cents": 30000, "discount_cents": 5000}], "discount_cents": 5000, "eligible_order_item_ids": ["T-1", "T-2"]}
            ],
        }
        res_tier = app.calc_refund_amount(ord_tier, ["T-2"], responsibility="buyer")
        self.assertEqual(res_tier["amount_cents"], 10900)
        self.assertTrue(res_tier["coupon_recalculated"])

        # 2) 跨店满300减50 + 数码品类券满200减20 叠加：22900 + 12900 + 7900 = 43700，实付36700
        ord_stack = {
            "goods_gross_cents": 43700, "goods_paid_cents": 36700, "original_shipping_paid_cents": 0,
            "items": [
                {"order_item_id": "S-1", "quantity": 1, "unit_price_cents": 22900, "line_gross_cents": 22900, "allocated_discount_cents": 4620, "line_paid_cents": 18280},
                {"order_item_id": "S-2", "quantity": 1, "unit_price_cents": 12900, "line_gross_cents": 12900, "allocated_discount_cents": 1476, "line_paid_cents": 11424},
                {"order_item_id": "S-3", "quantity": 1, "unit_price_cents": 7900, "line_gross_cents": 7900, "allocated_discount_cents": 904, "line_paid_cents": 6996},
            ],
            "promotions": [
                {"promotion_id": "P-ALL", "tiers": [{"threshold_cents": 30000, "discount_cents": 5000}], "discount_cents": 5000, "eligible_order_item_ids": ["S-1", "S-2", "S-3"]},
                {"promotion_id": "P-C03", "tiers": [{"threshold_cents": 20000, "discount_cents": 2000}], "discount_cents": 2000, "eligible_order_item_ids": ["S-1"]},
            ],
        }
        # 退内裤7900：两券均未破，不分摊数码券 -> 6996分
        self.assertEqual(app.calc_refund_amount(ord_stack, ["S-3"], responsibility="buyer")["amount_cents"], 6996)
        # 退耳机22900：两券均击穿 -> 36700 - 20800 = 15900分
        self.assertEqual(app.calc_refund_amount(ord_stack, ["S-1"], responsibility="buyer")["amount_cents"], 15900)

        # 3) 同款 qty=2 拆件退：12900×1 + 7900×2 = 28700，满20000减3000，实付25700
        ord_qty = {
            "goods_gross_cents": 28700, "goods_paid_cents": 25700, "original_shipping_paid_cents": 0,
            "items": [
                {"order_item_id": "Q-1", "quantity": 1, "unit_price_cents": 12900, "line_gross_cents": 12900, "allocated_discount_cents": 1348, "line_paid_cents": 11552},
                {"order_item_id": "Q-2", "quantity": 2, "unit_price_cents": 7900, "line_gross_cents": 15800, "allocated_discount_cents": 1652, "line_paid_cents": 14148},
            ],
            "promotions": [
                {"promotion_id": "P-200", "tiers": [{"threshold_cents": 20000, "discount_cents": 3000}], "discount_cents": 3000, "eligible_order_item_ids": ["Q-1", "Q-2"]}
            ],
        }
        # 仅退1盒(剩20800>=20000) -> 7074分；退2盒(剩12900<20000) -> 12800分
        self.assertEqual(app.calc_refund_amount(ord_qty, responsibility="buyer", refund_items=[{"order_item_id": "Q-2", "quantity": 1}])["amount_cents"], 7074)
        self.assertEqual(app.calc_refund_amount(ord_qty, responsibility="buyer", refund_items=[{"order_item_id": "Q-2", "quantity": 2}])["amount_cents"], 12800)

    def test_calc_refund_shipping_deduction_and_consecutive_negative_diff(self):
        # 1) 失包邮扣款：6900(4400+2500)满4900包邮，基础运费600，退2500剩4400<4900 -> 净退1900分
        ord_ship = {
            "goods_gross_cents": 6900, "goods_paid_cents": 6900, "original_shipping_paid_cents": 0,
            "shipping_terms_snapshot": {"free_shipping_type": "CONDITIONAL_FREE_SHIPPING", "threshold_cents": 4900, "base_outbound_fee_cents": 600, "shipping_benefit_status": "APPLIED"},
            "items": [
                {"order_item_id": "SH-1", "quantity": 1, "unit_price_cents": 4400, "line_gross_cents": 4400, "allocated_discount_cents": 0, "line_paid_cents": 4400},
                {"order_item_id": "SH-2", "quantity": 1, "unit_price_cents": 2500, "line_gross_cents": 2500, "allocated_discount_cents": 0, "line_paid_cents": 2500},
            ],
        }
        res_ship = app.calc_refund_amount(ord_ship, ["SH-2"], responsibility="buyer")
        self.assertEqual(res_ship["amount_cents"], 1900)
        self.assertEqual(res_ship["calc_trace"]["shipping_deduction_cents"], 600)

        # 2) 连续退负差额（第4.2节）：24000满20000减3000实付21000，已按分摊退3000(基数2625)，再退1100剩19900 -> 差额 -1525分转人工
        ord_neg = {
            "goods_gross_cents": 24000, "goods_paid_cents": 21000, "original_shipping_paid_cents": 0,
            "items": [
                {"order_item_id": "N-1", "quantity": 1, "unit_price_cents": 19900, "line_gross_cents": 19900, "allocated_discount_cents": 2488, "line_paid_cents": 17412},
                {"order_item_id": "N-2", "quantity": 1, "unit_price_cents": 3000, "line_gross_cents": 3000, "allocated_discount_cents": 375, "line_paid_cents": 2625},
                {"order_item_id": "N-3", "quantity": 1, "unit_price_cents": 1100, "line_gross_cents": 1100, "allocated_discount_cents": 137, "line_paid_cents": 963},
            ],
            "promotions": [
                {"promotion_id": "P-200", "tiers": [{"threshold_cents": 20000, "discount_cents": 3000}], "discount_cents": 3000, "eligible_order_item_ids": ["N-1", "N-2", "N-3"]}
            ],
            "refund_ledger": [
                {"refund_id": "RF-1", "order_item_id": "N-2", "refunded_quantity": 1, "settled_goods_basis_cents": 2625, "refund_status": "SUCCEEDED"}
            ],
        }
        res_neg = app.calc_refund_amount(ord_neg, ["N-3"], responsibility="buyer")
        self.assertTrue(res_neg["requires_human_review"])
        self.assertEqual(res_neg["calc_trace"]["raw_diff_cents"], -1525)
        self.assertEqual(res_neg["amount_cents"], 0)


if __name__ == "__main__":
    unittest.main()
