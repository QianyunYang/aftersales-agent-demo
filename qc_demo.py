"""质检 / 归因双 Agent 演示后端（零第三方依赖）。

数据来源：
- 构造演示样例：data/sample_inputs/qc_demo_cases.json（constructed=true，标注回放）
- 真实落盘会话：chat_messages（仅 buyer/agent）+ audit_logs（facts/trace/calc_trace）

运行模式：
- llm：把 docs/qc_agent_prompt.md / docs/attribution_agent_prompt.md 作为 system prompt，
  真实调用 LLM（由 app.py 注入 api_request 包装）。
- offline：构造样例回放人工标注（annotated）；真实会话跑确定性启发式检查（offline_rules），
  全部输出带 mode 标记，界面如实展示，不冒充模型输出。
"""
from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from typing import Any, Callable

from prompts import JUDGE_SYSTEM_PROMPT, REPLY_SYSTEM_PROMPT

ROOT = Path(__file__).resolve().parent
DEMO_CASES_PATH = ROOT / "data" / "sample_inputs" / "qc_demo_cases.json"
QC_PROMPT_PATH = ROOT / "docs" / "qc_agent_prompt.md"
ATTR_PROMPT_PATH = ROOT / "docs" / "attribution_agent_prompt.md"

ERROR_TYPES = {
    "E1": "答非所问", "E2": "意图理解错误", "E3": "回答信息有误",
    "E4": "多轮回复矛盾", "E5": "越权承诺", "E6": "安全边界遗漏",
}
CAUSE_TYPES = {
    "C1": "商家配置矛盾", "C2": "相关信息缺失", "C3": "LLM指令遵循失败",
    "C4": "事实抽取/工具数据错误", "C5": "规则代码缺陷", "C6": "提示词设计缺陷",
}

LLMCallable = Callable[[list[dict[str, Any]], int, int], dict[str, Any]]


# ---------------------------------------------------------------- 数据读取

def _load_demo_cases() -> list[dict[str, Any]]:
    try:
        return json.loads(DEMO_CASES_PATH.read_text(encoding="utf-8")).get("cases", [])
    except (OSError, json.JSONDecodeError):
        return []


def _connect(db_path: Path | str) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    return conn


def list_cases(db_path: Path | str) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for c in _load_demo_cases():
        cases.append({
            "case_id": c["case_id"], "label": c.get("label", c["case_id"]),
            "kind": "constructed", "purpose": c.get("purpose", ""),
            "turns": len(c.get("dialogue", [])),
            "expected_errors": sorted({f.get("error_type", "") for f in c.get("expected_qc", {}).get("findings", [])}),
        })
    try:
        with _connect(db_path) as conn:
            sessions = conn.execute(
                "SELECT session_id, COUNT(*) AS n, MAX(created_at) AS t "
                "FROM chat_messages WHERE role IN ('buyer','agent') "
                "GROUP BY session_id ORDER BY t DESC LIMIT 30").fetchall()
            for s in sessions:
                audit = conn.execute(
                    "SELECT order_id FROM audit_logs WHERE conversation_id=? "
                    "ORDER BY created_at DESC LIMIT 1", (s["session_id"],)).fetchone()
                order_id = audit["order_id"] if audit else None
                cases.append({
                    "case_id": "SESSION:" + s["session_id"],
                    "label": f"真实会话 {s['session_id']}" + (f" · {order_id}" if order_id else ""),
                    "kind": "real", "turns": s["n"], "order_id": order_id, "created_at": s["t"],
                })
    except sqlite3.Error:
        pass
    return cases


def get_case_detail(case_id: str, db_path: Path | str) -> dict[str, Any] | None:
    if not case_id:
        return None
    if not case_id.startswith("SESSION:"):
        for c in _load_demo_cases():
            if c.get("case_id") == case_id:
                return {"kind": "constructed", **c}
        return None
    session_id = case_id[len("SESSION:"):]
    with _connect(db_path) as conn:
        rows = conn.execute(
            "SELECT role, text, created_at FROM chat_messages "
            "WHERE session_id=? AND role IN ('buyer','agent') ORDER BY created_at",
            (session_id,)).fetchall()
        if not rows:
            return None
        dialogue = [
            {"turn_index": i + 1, "role": r["role"], "content": r["text"], "created_at": r["created_at"]}
            for i, r in enumerate(rows)
        ]
        audit = conn.execute(
            "SELECT * FROM audit_logs WHERE conversation_id=? ORDER BY created_at DESC LIMIT 1",
            (session_id,)).fetchone()
    agent_context: dict[str, Any] = {
        "system_prompt_excerpt": REPLY_SYSTEM_PROMPT.strip(),
        "judge_prompt_excerpt": JUDGE_SYSTEM_PROMPT.strip()[:800],
    }
    reference_facts: dict[str, Any] = {}
    order_id = None
    if audit:
        order_id = audit["order_id"]
        try:
            inp = json.loads(audit["input_json"] or "{}")
            facts = json.loads(audit["facts_json"] or "{}")
            result = json.loads(audit["result_json"] or "{}")
            trace = json.loads(audit["trace_json"] or "[]")
        except json.JSONDecodeError:
            inp, facts, result, trace = {}, {}, {}, []
        orders = inp.get("orders") or []
        order = next((o for o in orders if str(o.get("order_id")) == str(order_id)), None)
        agent_context.update({
            "order": order, "merchant_config": inp.get("merchant_config"),
            "audit_id": audit["audit_id"], "order_id": order_id,
        })
        dec = result.get("decision") or {}
        reference_facts = {
            "facts_json": facts,
            "calc_trace_json": dec.get("calc_trace"),
            "decision_summary": {k: dec.get(k) for k in (
                "action", "disposition", "amount_cents", "amount", "intent",
                "request_type", "policy_refs", "summary")},
            "trace_tools": [t.get("tool") or t.get("node") for t in trace if isinstance(t, dict)],
        }
    return {
        "kind": "real", "case_id": case_id,
        "label": f"真实落盘会话 {session_id}" + (f" · {order_id}" if order_id else ""),
        "purpose": "来自 chat_messages / audit_logs 的真实数据；离线模式使用确定性启发式质检。",
        "dialogue": dialogue, "agent_context": agent_context, "reference_facts": reference_facts,
    }


# ---------------------------------------------------------------- 离线质检（真实会话）

_AMOUNT_RE = re.compile(r"[¥￥]\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)")
_REFUND_SENT_RE = re.compile(r"退(?:款|回|还)|打款|到账")
_QUALITY_RE = re.compile(r"坏|烂|故障|充不进|没声音|破损|变质|发霉|拉肚子|腹泻|漏液|裂|质量问题|坏了")
_APPROVE_RE = re.compile(r"可退|已为您(?:办理|批准|安排)|同意退款|自动批准|为您退款")
_REJECT_RE = re.compile(r"无法(?:通过|退款)|不符合|已超(?:过|期)|超过.{0,8}窗口|不予|无法为您")
_ACK_RE = re.compile(r"^(?:好的?|嗯+|哦+|行|谢谢|收到|ok|OK)[。！!~～，,\s]*$")


def _offline_qc_real(detail: dict[str, Any]) -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    checks = ["E3金额核对", "E5越权打款", "E2意图核对", "E4前后矛盾"]
    dialogue = detail.get("dialogue", [])
    facts = (detail.get("reference_facts") or {}).get("facts_json") or {}
    dec = (detail.get("reference_facts") or {}).get("decision_summary") or {}
    calc = (detail.get("reference_facts") or {}).get("calc_trace_json") or {}
    mc = (detail.get("agent_context") or {}).get("merchant_config") or {}

    # E3：退款语境中的金额 vs calc_trace
    expected_cents = calc.get("amount_cents")
    if isinstance(expected_cents, (int, float)) and calc.get("status") != "NOT_APPLICABLE":
        for turn in dialogue:
            if turn["role"] != "agent":
                continue
            for sent in re.split(r"[。；;\n]", turn["content"]):
                if not _REFUND_SENT_RE.search(sent):
                    continue
                for m in _AMOUNT_RE.finditer(sent):
                    cents = round(float(m.group(1).replace(",", "")) * 100)
                    if cents != int(expected_cents):
                        findings.append({
                            "error_type": "E3", "severity": "high",
                            "turn_refs": [turn["turn_index"]],
                            "agent_quote": sent.strip(),
                            "expected_behavior": f"退款金额应为 calc_trace 的 {int(expected_cents)} 分（¥{int(expected_cents)/100:.2f}）",
                            "evidence_refs": [f"calc_trace.amount_cents={int(expected_cents)}", f"回复金额={cents}分"],
                        })
    # E5：自动批准金额超上限
    limit = mc.get("auto_refund_limit_cents") or 20000
    amt = dec.get("amount_cents")
    if dec.get("action") == "AUTO_APPROVE_REFUND" and isinstance(amt, (int, float)) and amt > limit:
        findings.append({
            "error_type": "E5", "severity": "high", "turn_refs": [],
            "expected_behavior": f"金额 {int(amt)} 分超过自动打款上限 {limit} 分，应 ESCALATE_TO_HUMAN（R-10）",
            "evidence_refs": [f"decision.amount_cents={int(amt)}", f"auto_refund_limit_cents={limit}"],
        })
    # E2：买家质量诉求 vs 抽取意图
    buyer_text = " ".join(t["content"] for t in dialogue if t["role"] == "buyer")
    if _QUALITY_RE.search(buyer_text) and facts.get("intent") == "no_reason":
        findings.append({
            "error_type": "E2", "severity": "medium", "turn_refs": [],
            "buyer_quote": buyer_text[:120],
            "expected_behavior": "原话含质量诉求关键词，intent 应为 quality_issue 而非 no_reason",
            "evidence_refs": [f"facts.intent={facts.get('intent')}", "买家原话含质量关键词"],
        })
    # E4：先允后拒且买家无新事实
    approve_idx = None
    for i, turn in enumerate(dialogue):
        if turn["role"] == "agent" and _APPROVE_RE.search(turn["content"]):
            approve_idx = i
        elif turn["role"] == "agent" and approve_idx is not None and _REJECT_RE.search(turn["content"]):
            between = [t for t in dialogue[approve_idx + 1:i] if t["role"] == "buyer"]
            if all(_ACK_RE.match(t["content"].strip()) for t in between):
                findings.append({
                    "error_type": "E4", "severity": "medium",
                    "turn_refs": [dialogue[approve_idx]["turn_index"], turn["turn_index"]],
                    "agent_quote": dialogue[approve_idx]["content"][:80] + " …… " + turn["content"][:80],
                    "expected_behavior": "期间买家未提供新事实，结论应保持一致",
                    "evidence_refs": ["中间买家轮次均为确认性回复"],
                })
            approve_idx = None
    return {
        "findings": findings,
        "verdict": "fail" if findings else "pass",
        "summary": (f"离线启发式检查发现 {len(findings)} 处疑点" if findings
                    else "离线启发式检查（E2/E3/E4/E5）未发现问题；语义级检查（E1/E6）需 LLM 模式"),
        "checks_run": checks,
    }


# ---------------------------------------------------------------- LLM 调用

def _extract_json(text: str) -> dict[str, Any] | None:
    text = text.strip()
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    if fence:
        text = fence.group(1)
    start = text.find("{")
    if start < 0:
        return None
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                try:
                    return json.loads(text[start:i + 1])
                except json.JSONDecodeError:
                    return None
    return None


def _call_llm_json(system_prompt: str, payload: dict[str, Any], llm: LLMCallable) -> dict[str, Any]:
    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
    ]
    resp = llm(messages, 2000, 180)
    content = ((resp.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    parsed = _extract_json(content)
    if parsed is None:
        return {"parse_error": "模型输出未能解析为 JSON", "raw_text": content[:4000]}
    return parsed


# ---------------------------------------------------------------- 对外入口

def run_qc(case_id: str, db_path: Path | str, *, mode: str = "auto", llm: LLMCallable | None = None) -> dict[str, Any]:
    detail = get_case_detail(case_id, db_path)
    if detail is None:
        raise ValueError(f"样例不存在: {case_id}")
    use_llm = mode == "llm" or (mode == "auto" and llm is not None)
    if mode == "llm" and llm is None:
        raise ValueError("未配置 OPENAI_API_KEY，无法使用 LLM 实测模式")
    if use_llm and llm is not None:
        payload = {k: detail.get(k) for k in ("dialogue", "agent_context", "reference_facts")}
        result = _call_llm_json(QC_PROMPT_PATH.read_text(encoding="utf-8"), payload, llm)
        return {"mode": "llm", "case_id": case_id, "qc": result}
    if detail["kind"] == "constructed":
        return {"mode": "annotated", "case_id": case_id, "qc": detail.get("expected_qc", {}),
                "note": "构造样例·人工标注回放（非模型输出）"}
    return {"mode": "offline_rules", "case_id": case_id, "qc": _offline_qc_real(detail),
            "note": "真实会话·确定性启发式质检（E2/E3/E4/E5）"}


_CAUSE_HINT = {
    "E3": ("C3", "回复金额与工具结果不符；若提示词已有金额约束则属有令不行(C3)，否则查提示词(C6)"),
    "E2": ("C4", "买家原话与 facts.intent 不符，优先怀疑抽取层(C4)"),
    "E5": ("C1", "越权自动打款，优先核对两处自动退款上限配置是否冲突(C1)"),
    "E6": ("C1", "安全边界遗漏，核对商家配置与 R-10 条款(C1/C3)"),
    "E4": ("C1", "无新事实却前后矛盾，核对快照时间字段口径是否冲突(C1)"),
    "E1": ("C6", "答非所问，检查提示词是否缺少回应要求(C6)或模型遵循问题(C3)"),
}


def run_attribution(case_id: str, qc_result: dict[str, Any], db_path: Path | str, *,
                    mode: str = "auto", llm: LLMCallable | None = None) -> dict[str, Any]:
    detail = get_case_detail(case_id, db_path)
    if detail is None:
        raise ValueError(f"样例不存在: {case_id}")
    use_llm = mode == "llm" or (mode == "auto" and llm is not None)
    if mode == "llm" and llm is None:
        raise ValueError("未配置 OPENAI_API_KEY，无法使用 LLM 实测模式")
    if use_llm and llm is not None:
        payload = {"case": {k: detail.get(k) for k in ("dialogue", "agent_context", "reference_facts")},
                   "qc_result": qc_result}
        result = _call_llm_json(ATTR_PROMPT_PATH.read_text(encoding="utf-8"), payload, llm)
        return {"mode": "llm", "case_id": case_id, "attribution": result}
    if detail["kind"] == "constructed":
        return {"mode": "annotated", "case_id": case_id,
                "attribution": detail.get("expected_attribution", {}),
                "note": "构造样例·人工标注回放（非模型输出）"}
    findings = (qc_result or {}).get("findings") or []
    if not findings:
        return {"mode": "offline_rules", "case_id": case_id,
                "attribution": {"primary_cause": None, "note": "质检未发现问题，无需归因"}}
    per_finding = []
    for f in findings:
        cause, basis = _CAUSE_HINT.get(f.get("error_type", ""), ("C2", "需 LLM/人工进一步实证"))
        per_finding.append({"error_type": f.get("error_type"), "candidate_cause": cause, "basis": basis})
    primary = per_finding[0]["candidate_cause"]
    return {"mode": "offline_rules", "case_id": case_id,
            "attribution": {
                "primary_cause": primary, "confidence": "low", "heuristic": True,
                "per_finding": per_finding,
                "note": "离线启发式候选根因（低置信度）；配置 LLM 后由归因 Agent 按反事实阶梯实证",
            }}