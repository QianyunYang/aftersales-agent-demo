#!/usr/bin/env python3
"""Batch evaluation for the after-sales workflow. Offline by default; --with-model uses the API."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app


def clone(case: dict) -> dict:
    return json.loads(json.dumps(case, ensure_ascii=False))


def build_cases() -> list[dict]:
    cases = [
        {"name": "未发货 · 全额退款", "case": clone(app.DEMO_CASES["unshipped"]), "expect": ("refund_only", ["R02"])},
        {"name": "质量问题 · 凭证充分", "case": clone(app.DEMO_CASES["quality"]), "expect": ("return_refund", ["R04"])},
        {"name": "七天无理由 · 商品完好", "case": clone(app.DEMO_CASES["no_reason"]), "expect": ("return_refund", ["R05"])},
        {"name": "风控 · 高退款率/可疑凭证", "case": clone(app.DEMO_CASES["risk"]), "expect": ("human_review", ["R08"])},
        {"name": "异常 · 订单号不存在", "case": clone(app.DEMO_CASES["unknown_order"]), "expect": ("not_found", ["R01"])},
        {"name": "异常 · 物流接口超时", "case": clone(app.DEMO_CASES["logistics_timeout"]), "expect": ("human_review", ["EX-TOOL-TIMEOUT"])},
    ]
    not_owner = clone(app.DEMO_CASES["unshipped"])
    not_owner["user_id"] = "buyer_002"
    cases.append({"name": "异常 · 非本人订单", "case": not_owner, "expect": ("not_found", ["R01"])})

    price = clone(app.DEMO_CASES["unshipped"])
    price["current_message"] = "订单 A1001 降价了，申请价保退差价。"
    cases.append({"name": "价保 · 实付差额", "case": price, "expect": ("price_difference_refund", ["R07"])})

    no_evidence = clone(app.DEMO_CASES["quality"])
    no_evidence["evidence"] = {"provided": False}
    cases.append({"name": "异常 · 质量问题缺凭证", "case": no_evidence, "expect": ("need_evidence", ["EX-EVIDENCE"])})

    over_limit = clone(app.DEMO_CASES["quality"])
    over_limit["merchant_config"] = {"auto_refund_limit": 50}
    cases.append({"name": "风控 · 超商家额度", "case": over_limit, "expect": ("human_review", ["R04", "R09"])})

    custom = clone(app.DEMO_CASES["no_reason"])
    custom["order_id"] = "A1005"
    custom["user_id"] = "buyer_005"
    custom["current_message"] = "A1005 不喜欢这个定制杯子，商品完好，想七天无理由退货。"
    custom["products"] = [app.PRODUCTS["P200"]]
    cases.append({"name": "边界 · 定制商品无理由", "case": custom, "expect": ("not_eligible", ["R06"])})

    human = clone(app.DEMO_CASES["unshipped"])
    human["current_message"] = "订单 A1001 我要退款，请转人工处理。"
    cases.append({"name": "异常 · 明确要求人工", "case": human, "expect": ("human_review", ["R10"])})

    # --- 官方异常情形与 badcase 回归（2026-11-28 修复后新增） ---
    partial = clone(app.DEMO_CASES["partial_return"])
    cases.append({"name": "满减 · 部分退货重算", "case": partial, "expect": ("return_refund", ["R05", "R12"]), "expect_amount": 99.9})

    quality_single = clone(app.DEMO_CASES["partial_return"])
    quality_single["current_message"] = "充电器有质量问题充不进电，只退充电器，咖啡杯保留，故障视频已拍。"
    quality_single["evidence"] = {"provided": True, "description": "充电器故障视频", "sufficient": True}
    cases.append({"name": "满减 · 质量退单件重算", "case": quality_single, "expect": ("return_refund", ["R04", "R12"]), "expect_amount": 59.0})

    ambiguous = clone(app.DEMO_CASES["partial_ambiguous"])
    cases.append({"name": "异常 · 部分退商品歧义追问", "case": ambiguous, "expect": ("need_more_info", ["EX-ITEM-CLARIFY"])})

    colloquial = clone(app.DEMO_CASES["quality_colloquial"])
    cases.append({"name": "口语 · 质量描述缺凭证", "case": colloquial, "expect": ("need_evidence", ["EX-EVIDENCE"])})

    warranty = clone(app.DEMO_CASES["partial_return"])
    warranty["current_message"] = "充电器用了几天就坏了，充不进电，有照片为证。"
    warranty["evidence"] = {"provided": True, "description": "充电器接口烧毁照片", "sufficient": True}
    import datetime as _dt
    old_time = (_dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(days=20)).isoformat()
    with tempfile.TemporaryDirectory() as tmp:
        seed_db = Path(tmp) / "warranty_seed.sqlite3"
        app.init_db(seed_db)
        old_order = app.get_db_order("A1006", seed_db)
    old_order["delivered_at"] = old_time
    old_order["logistics"] = {"carrier": "演示快递", "tracking_no": "MOCK-1006", "events": [{"time": old_time, "status": "已签收"}]}
    warranty["orders"] = [old_order]
    cases.append({"name": "边界 · 超窗质保切换", "case": warranty, "expect": ("human_review", ["R13"])})
    return cases


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--with-model", action="store_true", help="使用真实 API 抽取事实；默认离线规则")
    args = parser.parse_args()
    if args.with_model and not app.api_configured():
        print("需要设置 OPENAI_API_KEY（或 DEEPSEEK_API_KEY）后才能使用 --with-model")
        return 2
    with tempfile.TemporaryDirectory() as tmp:
        rows = []
        for index, item in enumerate(build_cases()):
            # Each case starts from a clean snapshot so prior cases cannot change order state.
            db = Path(tmp) / f"eval_{index}.sqlite3"
            app.init_db(db)
            result = app.decide_after_sales(item["case"], db, use_model=args.with_model)
            decision = result["decision"]
            expected_disposition, expected_rules = item["expect"]
            passed = decision["disposition"] == expected_disposition and all(rule in decision["rules"] for rule in expected_rules)
            if "expect_amount" in item:
                passed = passed and decision.get("amount") is not None and abs(float(decision["amount"]) - item["expect_amount"]) < 0.01
            rows.append({
                "case": item["name"], "passed": passed,
                "expected": expected_disposition, "actual": decision["disposition"],
                "expected_rules": expected_rules, "actual_rules": decision["rules"],
                "amount": decision["amount"],
            })
        print(f"{'用例':<22} {'结果':<6} {'期望判定':<26} {'实际判定':<26} {'命中规则'}")
        print("-" * 112)
        for row in rows:
            print(f"{row['case']:<22} {'PASS' if row['passed'] else 'FAIL':<6} {row['expected']:<26} {row['actual']:<26} {','.join(row['actual_rules'])}")
        passed = sum(1 for row in rows if row["passed"])
        print("-" * 112)
        print(f"通过 {passed}/{len(rows)}，准确率 {passed / len(rows) * 100:.1f}%；抽取模式：{'模型' if args.with_model else '离线规则'}")
        return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
