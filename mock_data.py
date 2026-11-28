"""Adapter for the GitHub `feat/mock-test-data` acceptance dataset (v4.0).

The dataset stores money as integer cents and uses Taobao-shaped order fields.
The demo engine speaks yuan floats and a flatter order shape, so this module
loads the source JSON and projects it into the demo schema while keeping the
original record under ``_policy`` for deterministic refund calculation.
"""
from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
MOCK_DIR = ROOT / "data" / "mock"
CN_TZ = dt.timezone(dt.timedelta(hours=8))

CATEGORY_LABELS: dict[str, str] = {
    "C01": "服装鞋帽", "C02": "家居日用", "C03": "数码设备及配件", "C04": "大小家电",
    "C05": "美妆护肤", "C06": "个护贴身用品", "C07": "常温预包装食品", "C08": "生鲜易腐",
    "C09": "图书文具", "C10": "数字内容",
}
CATEGORY_RETURNABLE: dict[str, bool] = {
    "C01": True, "C02": True, "C03": True, "C04": True, "C05": True,
    "C06": True, "C07": True, "C08": False, "C09": True, "C10": False,
}
IMAGE_BY_PRODUCT: dict[str, str] = {
    "PROD-UW-101": "/products/underwear_women.jpg",
    "PROD-UW-102": "/products/underwear_men.jpg",
    "PROD-FR-201": "/products/cherry.jpg",
    "PROD-FR-202": "/products/strawberry.jpg",
    "PROD-EL-301": "/products/headphones.jpg",
    "PROD-EL-302": "/products/charger_65w.jpg",
    "PROD-EL-303": "/products/cable.jpg",
    "PROD-SN-401": "/products/nuts.jpg",
    "PROD-SN-402": "/products/cookies.jpg",
}


def _read_json(name: str) -> Any:
    path = MOCK_DIR / name
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []


def _yuan(cents: Any) -> float:
    try:
        return round(int(cents) / 100, 2)
    except (TypeError, ValueError):
        return 0.0


def _signed_at(raw: dict[str, Any]) -> str | None:
    signed = None
    for fulfillment in raw.get("fulfillments") or []:
        candidate = fulfillment.get("platform_signed_at") or fulfillment.get("received_at")
        if candidate and (signed is None or candidate > signed):
            signed = candidate
    return signed


def _shipment_status(raw: dict[str, Any], signed: str | None) -> str:
    trade_status = str(raw.get("trade_status") or "")
    if trade_status == "WAIT_SELLER_SEND_GOODS":
        return "not_shipped"
    if any(str(f.get("logistics_status") or "").upper() == "LOGISTICS_EXCEPTION" for f in raw.get("fulfillments") or []):
        return "logistics_exception"
    if signed:
        return "delivered"
    if trade_status in ("TRADE_FINISHED", "TRADE_CLOSED"):
        return "delivered"
    return "shipped"


def _logistics(raw: dict[str, Any]) -> dict[str, Any]:
    fulfillments = raw.get("fulfillments") or []
    first = fulfillments[0] if fulfillments else {}
    events: list[dict[str, Any]] = []
    for fulfillment in fulfillments:
        for text in fulfillment.get("logistics_events") or []:
            parts = str(text).split(" ", 1)
            events.append({"time": parts[0], "status": parts[1] if len(parts) > 1 else str(text)})
        for key, label in (
            ("shipment_marked_at", "商家发货"), ("carrier_accepted_at", "快递揽收"),
            ("platform_signed_at", "平台签收"), ("received_at", "买家签收"),
        ):
            if fulfillment.get(key):
                events.append({"time": fulfillment[key], "status": label})
    return {"carrier": first.get("carrier"), "tracking_no": first.get("tracking_ref"), "events": events}


def _after_sales_state(raw: dict[str, Any]) -> str:
    succeeded = [r for r in raw.get("refund_ledger") or [] if str(r.get("refund_status")) == "SUCCEEDED"]
    if str(raw.get("trade_status")) == "TRADE_CLOSED" and succeeded:
        return "simulated_refund_approved"
    total_gross = sum(int(item.get("line_gross_cents") or 0) for item in raw.get("items") or [])
    refunded_ids = {str(r.get("order_item_id")) for r in succeeded if r.get("order_item_id")}
    refunded_gross = sum(
        int(item.get("line_gross_cents") or 0)
        for item in raw.get("items") or [] if str(item.get("order_item_id")) in refunded_ids
    )
    if total_gross and refunded_gross >= total_gross:
        return "simulated_refund_approved"
    return "none"


def _buyer_address(raw_orders: list[dict[str, Any]], buyer_id: str) -> str:
    for order in raw_orders:
        if str(order.get("buyer_id")) != buyer_id:
            continue
        address = order.get("shipping_address") or {}
        parts = [address.get(k) for k in ("province", "city", "district", "detail_address")]
        value = "".join(str(part) for part in parts if part)
        if value:
            return value
    return ""


def adapt_product(raw: dict[str, Any]) -> dict[str, Any]:
    code = str(raw.get("after_sales_category_code") or "")
    attrs = raw.get("product_attributes") or {}
    attributes = {
        "类目": f"{code} {CATEGORY_LABELS.get(code, '')}".strip(),
        "SKU": raw.get("sku_id"),
        "规格": raw.get("sku_spec"),
        "品牌": raw.get("brand"),
        "质保": f"{raw.get('warranty_days') or 0} 天",
        "原厂密封": "需要" if attrs.get("requires_factory_seal") else "不适用",
        "激活": "需要" if attrs.get("requires_activation") else "不适用",
        "服务承诺": " / ".join(attrs.get("special_promises") or []),
    }
    return {
        "product_id": raw.get("product_id"),
        "sku_id": raw.get("sku_id"),
        "name": raw.get("title"),
        "category": CATEGORY_LABELS.get(code, code or "未分类"),
        "category_code": code,
        "returnable": CATEGORY_RETURNABLE.get(code, True),
        "unit_price": _yuan(raw.get("unit_price_cents")),
        "image": IMAGE_BY_PRODUCT.get(str(raw.get("product_id")), ""),
        "attributes": attributes,
        "product_attributes": attrs,
        "warranty_days": int(raw.get("warranty_days") or 0),
        "platform_category_id": raw.get("platform_category_id"),
        "platform_category_path": raw.get("platform_category_path"),
        "dataset": "mock-v4",
    }


def adapt_item(raw: dict[str, Any]) -> dict[str, Any]:
    quantity = int(raw.get("quantity") or 1)
    line_gross = int(raw.get("line_gross_cents") or int(raw.get("unit_price_cents") or 0) * quantity)
    line_paid = int(raw.get("line_paid_cents") if raw.get("line_paid_cents") is not None else line_gross - int(raw.get("allocated_discount_cents") or 0))
    return {
        "order_item_id": raw.get("order_item_id"),
        "product_id": raw.get("product_id"),
        "sku_id": raw.get("sku_id"),
        "name": raw.get("title_snapshot"),
        "title_snapshot": raw.get("title_snapshot"),
        "sku_spec": raw.get("sku_spec_snapshot"),
        "category_code": raw.get("after_sales_category_code"),
        "category": CATEGORY_LABELS.get(str(raw.get("after_sales_category_code") or ""), "未分类"),
        "quantity": quantity,
        "unit_price": _yuan(raw.get("unit_price_cents")),
        "line_gross_cents": line_gross,
        "allocated_discount_cents": int(raw.get("allocated_discount_cents") or 0),
        "line_paid_cents": line_paid,
        "unit_allocations": raw.get("unit_allocations") or [],
        "observed_condition": raw.get("observed_condition") or {},
        "product_attribute_snapshot": raw.get("product_attribute_snapshot") or {},
    }


def adapt_order(raw: dict[str, Any], buyer_address: str = "") -> dict[str, Any]:
    signed = _signed_at(raw)
    items = [adapt_item(item) for item in raw.get("items") or []]
    goods_gross = int(raw.get("goods_gross_cents") or sum(i["line_gross_cents"] for i in items))
    goods_paid = int(raw.get("goods_paid_cents") or sum(i["line_paid_cents"] for i in items))
    shipping_paid = int(raw.get("original_shipping_paid_cents") or 0)
    total_paid = int(raw.get("total_paid_cents") or goods_paid + shipping_paid)
    address = raw.get("shipping_address") or {}
    order = {
        **raw,
        "user_id": raw.get("buyer_id"),
        "buyer_id": raw.get("buyer_id"),
        "paid": str(raw.get("payment_status") or "paid").lower() in ("paid", "partially_refunded", "refunded"),
        "payment_status": str(raw.get("payment_status") or "paid").lower(),
        "buyer_name": "",
        "buyer_phone": address.get("receiver_phone_masked", ""),
        "buyer_address": buyer_address,
        "goods_amount": _yuan(goods_gross),
        "discount_amount": _yuan(goods_gross - goods_paid),
        "shipping_fee": _yuan(shipping_paid),
        "paid_amount": _yuan(total_paid),
        "goods_gross_cents": goods_gross,
        "goods_paid_cents": goods_paid,
        "original_shipping_paid_cents": shipping_paid,
        "total_paid_cents": total_paid,
        "shipment_status": _shipment_status(raw, signed),
        "delivered_at": signed,
        "logistics": _logistics(raw),
        "items": items,
        "after_sales_state": _after_sales_state(raw),
        "price_protection": {
            "current_unit_price": items[0]["unit_price"] if items else None,
            "eligible_until": raw.get("paid_at"),
        },
        "dataset": "mock-v4",
        "_dataset": "mock-v4",
        "_policy": raw,
    }
    return order


def load_dataset() -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, Any]], list[dict[str, Any]]]:
    raw_products = _read_json("products.json")
    raw_buyers = _read_json("buyers.json")
    raw_orders = _read_json("orders.json")
    products = [adapt_product(p) for p in raw_products if isinstance(p, dict) and p.get("product_id")]
    product_map = {str(p["product_id"]): p for p in products}

    orders = []
    for raw_order in raw_orders:
        if not isinstance(raw_order, dict) or not raw_order.get("order_id"):
            continue
        buyer_id = str(raw_order.get("buyer_id") or "")
        orders.append(adapt_order(raw_order, _buyer_address(raw_orders, buyer_id)))

    buyer_profiles: dict[str, dict[str, Any]] = {}
    buyer_histories: dict[str, dict[str, Any]] = {}
    for buyer in raw_buyers:
        if not isinstance(buyer, dict) or not buyer.get("buyer_id"):
            continue
        buyer_id = str(buyer["buyer_id"])
        buyer_profiles[buyer_id] = {
            "name": buyer.get("nickname", buyer_id),
            "phone": buyer.get("phone_masked", ""),
            "address": _buyer_address(raw_orders, buyer_id),
            "member_tier": buyer.get("member_tier", ""),
        }
        history = buyer.get("history") if isinstance(buyer.get("history"), dict) else {}
        buyer_histories[buyer_id] = {
            **history,
            "buyer_id": buyer_id,
            "nickname": buyer.get("nickname", buyer_id),
            "member_tier": buyer.get("member_tier", ""),
        }
    return products, buyer_profiles, buyer_histories, orders


MOCK_PRODUCTS, MOCK_BUYERS, MOCK_BUYER_HISTORIES, MOCK_ORDERS = load_dataset()
MOCK_PRODUCT_MAP: dict[str, dict[str, Any]] = {str(p["product_id"]): p for p in MOCK_PRODUCTS}
MOCK_ORDER_MAP: dict[str, dict[str, Any]] = {str(o["order_id"]): o for o in MOCK_ORDERS}