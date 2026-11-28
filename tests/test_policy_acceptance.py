import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app


class PolicyAcceptanceTests(unittest.TestCase):
    """Section 6 acceptance cases for the v4.0 Taobao rule dataset."""

    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.db = Path(self.tempdir.name) / "policy.sqlite3"
        app.init_db(self.db)

    def tearDown(self):
        self.tempdir.cleanup()

    def order(self, order_id):
        return app.get_db_order(order_id, self.db)

    def run_case(self, order_id, message, *, evidence=None, items=None, now="2026-11-28T10:00:00+08:00"):
        order = self.order(order_id)
        case = {
            "user_id": order["user_id"],
            "order_id": order_id,
            "current_message": message,
            "conversation_history": [],
            "merchant_config": {},
            "evidence": evidence or {"provided": False},
            "user_risk": {},
            "now": now,
        }
        if items:
            case["refund_item_ids"] = items
        return app.decide_after_sales(case, self.db, use_model=False)

    # ---- 算法 A / R-06 / R-07 ----
    def test_algorithm_a_core_amounts(self):
        cases = [
            ("ORD-406", "ORD-406-2", "buyer", 15.00),
            ("ORD-406", "ORD-406-2", "seller", 42.86),
            ("ORD-407", "ORD-407-2", "buyer", 71.43),
            ("ORD-408", "ORD-408-2", "buyer", 19.00),
            ("ORD-409", "ORD-409-2", "buyer", 109.00),
            ("ORD-410", "ORD-410-3", "buyer", 69.96),
            ("ORD-410", "ORD-410-1", "buyer", 159.00),
            ("ORD-902", "ORD-902-1", "buyer", 160.00),
        ]
        for order_id, item_id, responsibility, expected in cases:
            with self.subTest(order_id=order_id, responsibility=responsibility):
                calc = app.calc_refund_amount(self.order(order_id), [item_id], responsibility)
                self.assertAlmostEqual(calc["amount"], expected, places=2)
                self.assertEqual(calc["currency"], "CNY")
                self.assertFalse(calc["negative_difference"])

    def test_algorithm_a_gift_and_shipping_deductions(self):
        buyer_calc = app.calc_refund_amount(self.order("ORD-406"), ["ORD-406-2"], "buyer")
        self.assertEqual(buyer_calc["gift_deduction_cents"], 500)
        self.assertEqual(buyer_calc["goods_refund_cents"], 2000)
        shipping_calc = app.calc_refund_amount(self.order("ORD-408"), ["ORD-408-2"], "buyer")
        self.assertEqual(shipping_calc["shipping_deduction_cents"], 600)

    def test_algorithm_a_negative_difference_escalates(self):
        calc = app.calc_refund_amount(self.order("ORD-903"), ["ORD-903-3"], "buyer")
        self.assertTrue(calc["negative_difference"])
        self.assertEqual(calc["raw_difference_cents"], -1525)
        result = self.run_case("ORD-903", "ORD-903 数据线不想要了，申请退货退款。", items=["ORD-903-3"])
        self.assertEqual(result["decision"]["disposition"], "human_review")
        self.assertIn("R-06", result["decision"]["policy_refs"])
        self.assertEqual(result["decision"]["calc_trace"]["raw_difference_cents"], -1525)

    def test_unit_allocations_for_multi_quantity_line(self):
        one_box = app.calc_refund_amount(self.order("ORD-411"), ["ORD-411-2"], "buyer", {"ORD-411-2": 1})
        two_boxes = app.calc_refund_amount(self.order("ORD-411"), ["ORD-411-2"], "buyer", {"ORD-411-2": 2})
        self.assertEqual(one_box["amount"], 70.74)
        self.assertEqual(two_boxes["amount"], 128.00)

    # ---- R-01 / R-02 / R-03 ----
    def test_seven_day_cutoff_is_next_midnight_plus_168h(self):
        cutoff = app.seven_day_cutoff("2026-11-21T15:20:00+08:00")
        self.assertEqual(cutoff.isoformat(), "2026-11-29T00:00:00+08:00")
        within = self.run_case("ORD-402", "ORD-402 坚果不想要了，只拆了快递箱，原厂密封完好，申请七天无理由退货。")
        self.assertEqual(within["decision"]["disposition"], "return_refund")
        self.assertEqual(within["decision"]["amount"], 50.0)
        expired = self.run_case("ORD-502", "ORD-502 内裤不想要了，申请七天无理由退货。")
        self.assertEqual(expired["decision"]["disposition"], "not_eligible")
        self.assertIn("R-01", expired["decision"]["policy_refs"])

    def test_near_expiry_disclosed_but_not_confirmed_continues(self):
        result = self.run_case("ORD-403", "ORD-403 坚果不想要了，包装完好，申请七天无理由退货。")
        self.assertEqual(result["decision"]["disposition"], "return_refund")
        self.assertIn("R-02", result["decision"]["policy_refs"])

    def test_broken_factory_seal_and_activated_item_rejected(self):
        underwear = self.run_case("ORD-401", "ORD-401 内衣不想要了，申请七天无理由退货。")
        self.assertEqual(underwear["decision"]["disposition"], "not_eligible")
        headphones = self.run_case("ORD-418", "ORD-418 耳机不想要了，申请七天无理由退货。")
        self.assertEqual(headphones["decision"]["disposition"], "not_eligible")
        self.assertIn("R-03", headphones["decision"]["policy_refs"])

    # ---- R-05 ----
    def test_warranty_exchange_action(self):
        result = self.run_case(
            "ORD-501", "ORD-501 数据线故障了，申请换新。",
            evidence={"provided": True, "description": "故障视频", "sufficient": True},
        )
        decision = result["decision"]
        self.assertEqual(decision["disposition"], "exchange")
        self.assertEqual(decision["action"], "AUTO_APPROVE_EXCHANGE")
        self.assertEqual(decision["ticket_status"], "exchange_pending")
        self.assertEqual(decision["amount_cents"], 0)
        self.assertEqual(app.get_db_order("ORD-501", self.db)["after_sales_state"], "exchange_pending")

    def test_expired_warranty_rejected(self):
        result = self.run_case(
            "ORD-503", "ORD-503 耳机故障，申请售后。",
            evidence={"provided": True, "description": "故障视频", "sufficient": True},
        )
        self.assertEqual(result["decision"]["disposition"], "not_eligible")
        self.assertIn("R-05", result["decision"]["policy_refs"])

    def test_no_reason_rejected_then_switches_to_warranty_exchange(self):
        # Turn 1: buyer tries 7-day no-reason -> rejected & closed_no_refund
        t1 = self.run_case("ORD-501", "七天无理由退款")
        self.assertEqual(t1["decision"]["disposition"], "not_eligible")
        self.assertEqual(app.get_db_order("ORD-501", self.db)["after_sales_state"], "closed_no_refund")
        # Turn 2: buyer switches to quality issue ("充不进电") without evidence yet -> must NOT be blocked by closed_no_refund
        t2 = self.run_case("ORD-501", "充不进电")
        self.assertEqual(t2["decision"]["disposition"], "need_evidence")
        self.assertIn("R-05", t2["decision"]["policy_refs"])
        # Turn 3: buyer uploads evidence -> automatically switches to warranty exchange even without saying "换新"
        t3 = self.run_case(
            "ORD-501", "充不进电，已上传故障照片",
            evidence={"provided": True, "description": "数据线无法充电照片", "sufficient": True},
        )
        self.assertEqual(t3["decision"]["disposition"], "exchange")
        self.assertEqual(t3["decision"]["action"], "AUTO_APPROVE_EXCHANGE")
        self.assertIn("R-05", t3["decision"]["policy_refs"])
        self.assertEqual(app.get_db_order("ORD-501", self.db)["after_sales_state"], "exchange_pending")

    # ---- R-08 ----
    def test_low_value_refund_only_thresholds(self):
        evidence = {"provided": True, "description": "受潮/故障照片", "sufficient": True}
        expectations = [
            ("ORD-412-1", "ORD-412 曲奇受潮了，有照片，申请仅退款。", "refund_only", 20.00),
            ("ORD-412-2", "ORD-412 曲奇受潮了，有照片，申请仅退款。", "human_review", 20.01),
            ("ORD-412-3", "ORD-412 数据线故障，有照片，申请仅退款。", "refund_only", 10.00),
            ("ORD-412-4", "ORD-412 数据线故障，有照片，申请仅退款。", "human_review", 10.01),
        ]
        for item_id, message, disposition, amount in expectations:
            with self.subTest(item_id=item_id):
                result = self.run_case("ORD-412", message, evidence=evidence, items=[item_id])
                decision = result["decision"]
                self.assertEqual(decision["disposition"], disposition)
                if decision["amount"] is not None:
                    self.assertAlmostEqual(decision["amount"], amount, places=2)
                self.assertIn("R-08", decision["policy_refs"])

    # ---- R-09 ----
    def test_buyer_history_boundaries(self):
        sixty = self.run_case("ORD-413", "ORD-413 充电器不想要了，申请七天无理由退货。")
        self.assertEqual(sixty["decision"]["disposition"], "human_review")
        self.assertIn("R-09", sixty["decision"]["policy_refs"])
        exactly_forty = self.run_case("ORD-414", "ORD-414 耳机不想要了，申请退货退款。", items=["ORD-414-1"])
        self.assertNotIn("R-09", exactly_forty["decision"]["policy_refs"])
        watchlist = self.run_case("ORD-415", "ORD-415 充电器不想要了，申请退货退款。", items=["ORD-415-2"])
        self.assertEqual(watchlist["decision"]["disposition"], "human_review")
        blacklisted = self.run_case(
            "ORD-416", "ORD-416 草莓坏了，申请退款。",
            evidence={"provided": True, "description": "坏果照片", "sufficient": True},
        )
        self.assertEqual(blacklisted["decision"]["disposition"], "human_review")
        self.assertIn("R-09", blacklisted["decision"]["policy_refs"])

    # ---- R-10 ----
    def test_auto_refund_limit_strict_boundary(self):
        at_limit = self.run_case("ORD-414", "ORD-414 耳机不想要了，申请退货退款。", items=["ORD-414-1"])
        self.assertEqual(at_limit["decision"]["disposition"], "return_refund")
        self.assertEqual(at_limit["decision"]["amount_cents"], 20000)
        over_limit = self.run_case("ORD-414", "ORD-414 耳机不想要了，申请退货退款。", items=["ORD-414-2"])
        self.assertEqual(over_limit["decision"]["disposition"], "human_review")
        self.assertIn("R-10", over_limit["decision"]["policy_refs"])

    # ---- 账本 / 幂等 ----
    def test_full_refund_replay_returns_existing_state(self):
        result = self.run_case("ORD-901", "ORD-901 内裤不想要了，申请退货退款。")
        decision = result["decision"]
        self.assertEqual(decision["disposition"], "existing_case")
        self.assertEqual(decision["action"], "NO_ACTION")
        with app.connect(self.db) as db:
            count = db.execute("SELECT COUNT(*) AS n FROM tickets WHERE order_id='ORD-901'").fetchone()["n"]
        self.assertEqual(count, 0)

    def test_ticket_stores_action_policy_refs_and_calc_trace(self):
        result = self.run_case("ORD-406", "ORD-406 坚果不想要了，申请七天无理由退货。", items=["ORD-406-2"])
        decision = result["decision"]
        ticket_id = decision["ticket_id"]
        with app.connect(self.db) as db:
            row = db.execute("SELECT * FROM tickets WHERE ticket_id=?", (ticket_id,)).fetchone()
        self.assertEqual(row["action"], "AUTO_APPROVE_REFUND")
        self.assertIn("R-06", json.loads(row["policy_refs_json"]))
        self.assertEqual(json.loads(row["calc_trace_json"])["amount_cents"], 1500)
        self.assertEqual(json.loads(row["decision_json"])["amount_cents"], 1500)

    def test_mock_dataset_is_seeded(self):
        with app.connect(self.db) as db:
            count = db.execute("SELECT COUNT(*) AS n FROM orders WHERE order_id LIKE 'ORD-%'").fetchone()["n"]
        self.assertEqual(count, 30)
        self.assertEqual(len(app.MOCK_ORDERS), 30)


if __name__ == "__main__":
    unittest.main()