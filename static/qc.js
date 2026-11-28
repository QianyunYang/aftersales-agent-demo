/* 质检·归因双Agent演示页 */
"use strict";

const $ = (id) => document.getElementById(id);
const state = { cases: [], detail: null, qc: null, qcMode: null, llmAvailable: false, errorTypes: {}, causeTypes: {} };

const MODE_LABEL = { annotated: "标注回放", offline_rules: "离线规则", llm: "LLM 实测" };
const SEV_LABEL = { high: "高", medium: "中", low: "低" };

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(t._timer); t._timer = setTimeout(() => { t.hidden = true; }, 4000);
}
async function api(path, body) {
  const opt = body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {};
  const resp = await fetch(path, opt);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}
function etypeName(code) { return state.errorTypes[code] ? `${code} ${state.errorTypes[code]}` : code; }
function causeName(code) { return state.causeTypes[code] ? `${code} ${state.causeTypes[code]}` : code; }
function setPipe(n, cls) { const el = $("pipe" + n); el.classList.remove("active", "done"); if (cls) el.classList.add(cls); }

/* ---------------- 样例列表 ---------------- */
async function init() {
  try {
    const data = await api("/api/qc/cases");
    state.cases = data.cases || [];
    state.errorTypes = data.error_types || {};
    state.causeTypes = data.cause_types || {};
    state.llmAvailable = !!data.llm_available;
    const badge = $("modeBadge");
    if (state.llmAvailable) { badge.textContent = "LLM 已配置 · 可实测"; badge.classList.add("llm"); }
    else { badge.textContent = "离线演示模式（未配置 API Key）"; }
    const llmOpt = document.querySelector('#modeSelect option[value="llm"]');
    if (!state.llmAvailable) { llmOpt.disabled = true; }
    renderCaseList();
  } catch (e) { toast("加载样例失败：" + e.message); }
}

function renderCaseList() {
  const groups = { constructed: [], real: [] };
  state.cases.forEach((c) => (groups[c.kind] || groups.real).push(c));
  let html = "";
  if (groups.constructed.length) {
    html += '<div class="group-title">构造演示样例（标注 badcase）</div>';
    html += groups.constructed.map(caseItemHtml).join("");
  }
  if (groups.real.length) {
    html += '<div class="group-title">真实落盘会话（chat_messages）</div>';
    html += groups.real.map(caseItemHtml).join("");
  }
  $("caseList").innerHTML = html || '<p class="muted">暂无样例</p>';
  document.querySelectorAll(".case-item").forEach((el) => {
    el.addEventListener("click", () => selectCase(el.dataset.id));
  });
}
function caseItemHtml(c) {
  const badges = (c.expected_errors || []).map((e) => `<span class="turnchip">${esc(e)}</span>`).join("");
  const meta = c.kind === "real" ? `${c.turns} 条消息` : `${c.turns} 轮对话`;
  return `<div class="case-item" data-id="${esc(c.case_id)}">
    <div class="cid">${esc(c.case_id)}</div>
    <div class="clabel">${esc(c.label)}</div>
    <div class="badges">${badges}<span class="turnchip">${esc(meta)}</span></div>
  </div>`;
}

/* ---------------- 样例详情 ---------------- */
async function selectCase(id) {
  try {
    const detail = await api("/api/qc/case_detail?case_id=" + encodeURIComponent(id));
    state.detail = detail; state.qc = null; state.qcMode = null;
    document.querySelectorAll(".case-item").forEach((el) => el.classList.toggle("selected", el.dataset.id === id));
    $("emptyHint").hidden = true; $("caseView").hidden = false;
    $("caseTitle").textContent = detail.label || id;
    $("casePurpose").textContent = detail.purpose || "";
    const kind = $("caseKind");
    kind.textContent = detail.kind === "constructed" ? "构造样例" : "真实落盘";
    kind.className = "kind-badge " + detail.kind;
    renderDialogue(detail.dialogue || []);
    $("ctxJson").textContent = JSON.stringify(detail.agent_context || {}, null, 2);
    $("factsJson").textContent = JSON.stringify(detail.reference_facts || {}, null, 2);
    $("qcPanel").hidden = true; $("attrPanel").hidden = true;
    $("attrBtn").disabled = true;
    $("modeNote").textContent = state.llmAvailable
      ? "自动模式将真实调用 LLM（system prompt = docs/ 下两份提示词）。"
      : "离线模式：构造样例回放人工标注；真实会话跑确定性规则质检（E2/E3/E4/E5）。配置 .env 后可 LLM 实测。";
    setPipe(1, "done"); setPipe(2, "active"); setPipe(3, ""); setPipe(4, "");
  } catch (e) { toast("加载样例失败：" + e.message); }
}

function renderDialogue(dialogue) {
  $("dialogue").innerHTML = dialogue.map((t) => `
    <div class="turn ${esc(t.role)}" data-turn="${t.turn_index}">
      <div class="avatar">${t.role === "buyer" ? "买家" : "客服"}</div>
      <div class="bubble"><span class="tidx">#${t.turn_index} ${esc(t.role)}</span>${esc(t.content)}</div>
    </div>`).join("");
}
function flagTurns(turns) {
  document.querySelectorAll(".turn").forEach((el) => el.classList.remove("flagged"));
  (turns || []).forEach((n) => {
    const el = document.querySelector(`.turn[data-turn="${n}"]`);
    if (el) { el.classList.add("flagged"); el.scrollIntoView({ behavior: "smooth", block: "center" }); }
  });
}

/* ---------------- 质检 ---------------- */
async function runQC() {
  if (!state.detail) return;
  const btn = $("qcBtn"); btn.disabled = true; btn.textContent = "质检中…";
  try {
    const mode = $("modeSelect").value;
    const out = await api("/api/qc/run", { case_id: state.detail.case_id, mode });
    state.qc = out.qc; state.qcMode = out.mode;
    renderQC(out);
    $("attrBtn").disabled = false;
    setPipe(2, "done"); setPipe(3, "active");
  } catch (e) { toast("质检失败：" + e.message); }
  finally { btn.disabled = false; btn.textContent = "运行质检"; }
}

function renderQC(out) {
  const qc = out.qc || {};
  $("qcPanel").hidden = false; $("attrPanel").hidden = true;
  const modeTag = $("qcMode");
  modeTag.textContent = MODE_LABEL[out.mode] || out.mode;
  modeTag.className = "tag " + out.mode;
  const verdict = $("qcVerdict");
  if (qc.parse_error) {
    verdict.textContent = "解析失败"; verdict.className = "tag fail";
    $("qcSummary").textContent = qc.parse_error;
    $("qcFindings").innerHTML = `<pre class="rawpre">${esc(qc.raw_text || "")}</pre>`;
    return;
  }
  const v = qc.verdict || (qc.findings && qc.findings.length ? "fail" : "pass");
  verdict.textContent = v === "pass" ? "通过" : "发现问题";
  verdict.className = "tag " + (v === "pass" ? "pass" : "fail");
  $("qcSummary").textContent = (qc.summary || "") + (out.note ? `（${out.note}）` : "");
  const findings = qc.findings || [];
  $("qcFindings").innerHTML = findings.length ? findings.map((f, i) => findingHtml(f, i)).join("")
    : '<p class="muted">未发现 badcase。</p>';
  document.querySelectorAll(".finding").forEach((el) => {
    el.addEventListener("click", () => flagTurns(JSON.parse(el.dataset.turns || "[]")));
  });
}
function findingHtml(f, i) {
  const sev = f.severity || "medium";
  const turns = f.turn_refs || [];
  const quotes = [
    f.buyer_quote ? `<blockquote>买家：${esc(f.buyer_quote)}</blockquote>` : "",
    f.agent_quote ? `<blockquote>智能体：${esc(f.agent_quote)}</blockquote>` : "",
  ].join("");
  const ev = (f.evidence_refs || []).map((e) => `<div class="ev">· ${esc(typeof e === "string" ? e : (e.source ? e.source + "：" + (e.quote || "") : JSON.stringify(e)))}</div>`).join("");
  return `<div class="finding ${esc(sev)}" data-turns='${esc(JSON.stringify(turns))}'>
    <div class="fhead">
      ${f.finding_id ? `<span class="turnchip">${esc(f.finding_id)}</span>` : ""}
      <span class="etype">${esc(etypeName(f.error_type || "?"))}</span>
      <span class="sev">严重度：${esc(SEV_LABEL[sev] || sev)}</span>
      ${turns.map((n) => `<span class="turnchip">轮次 #${n}</span>`).join("")}
    </div>
    ${quotes}
    ${f.expected_behavior ? `<div class="expect">✓ 应有行为：${esc(f.expected_behavior)}</div>` : ""}
    ${ev}
  </div>`;
}

/* ---------------- 归因 ---------------- */
async function runAttr() {
  if (!state.detail || !state.qc) return;
  const btn = $("attrBtn"); btn.disabled = true; btn.textContent = "归因中…";
  try {
    const mode = $("modeSelect").value;
    const out = await api("/api/qc/attribute", { case_id: state.detail.case_id, qc_result: state.qc, mode });
    renderAttr(out);
    setPipe(3, "done"); setPipe(4, "done");
  } catch (e) { toast("归因失败：" + e.message); }
  finally { btn.disabled = false; btn.textContent = "运行归因"; }
}

function renderAttr(out) {
  const a = out.attribution || {};
  $("attrPanel").hidden = false;
  const modeTag = $("attrMode");
  modeTag.textContent = MODE_LABEL[out.mode] || out.mode;
  modeTag.className = "tag " + out.mode;
  if (a.parse_error) {
    $("attrBody").innerHTML = `<p class="summary">${esc(a.parse_error)}</p><pre class="rawpre">${esc(a.raw_text || "")}</pre>`;
    return;
  }
  let html = "";
  if (a.summary) html += `<p class="summary">${esc(a.summary)}</p>`;
  // LLM 实测输出：逐 finding 归因卡片
  if (Array.isArray(a.attributions) && a.attributions.length) {
    html += a.attributions.map(attrCardHtml).join("");
  }
  if (Array.isArray(a.systemic_issues) && a.systemic_issues.length) {
    html += `<div class="attr-row"><b>系统性问题</b>${a.systemic_issues.map((s) => `<p>${esc(typeof s === "string" ? s : JSON.stringify(s))}</p>`).join("")}</div>`;
  }
  // 标注回放 / 离线启发式：扁平结构
  if (a.primary_cause) html += `<div class="cause-chip">根因 ${esc(causeName(a.primary_cause))}</div>`;
  if (a.confidence) html += `<span class="tag">置信度：${esc(a.confidence)}</span> `;
  if (a.heuristic) html += `<span class="tag offline_rules">启发式候选</span>`;
  if (a.note) html += `<p class="summary" style="margin-top:8px">${esc(a.note)}${out.note ? "（" + esc(out.note) + "）" : ""}</p>`;
  if (a.evidence) html += `<div class="attr-row"><b>证据</b><p>${esc(a.evidence)}</p></div>`;
  if (a.counterfactual_test) html += `<div class="attr-row"><b>反事实验证</b><p class="cf">${esc(a.counterfactual_test)}</p></div>`;
  if (a.secondary_causes && a.secondary_causes.length) html += `<div class="attr-row"><b>次要根因</b><p>${a.secondary_causes.map(esc).join("；")}</p></div>`;
  if (a.fix_owner) html += `<div class="attr-row"><b>修复责任方</b><span class="owner">${esc(a.fix_owner)}</span></div>`;
  if (a.per_finding && a.per_finding.length) {
    html += `<table class="per-finding"><tr><th>错误</th><th>候选根因</th><th>依据</th></tr>` +
      a.per_finding.map((p) => `<tr><td>${esc(etypeName(p.error_type))}</td><td>${esc(causeName(p.candidate_cause))}</td><td>${esc(p.basis)}</td></tr>`).join("") + "</table>";
  }
  const known = new Set(["primary_cause", "confidence", "heuristic", "note", "evidence", "counterfactual_test", "secondary_causes", "fix_owner", "per_finding", "attributions", "systemic_issues", "summary"]);
  const rest = Object.fromEntries(Object.entries(a).filter(([k]) => !known.has(k)));
  if (Object.keys(rest).length) html += `<details class="ctx"><summary>其他输出字段</summary><pre>${esc(JSON.stringify(rest, null, 2))}</pre></details>`;
  $("attrBody").innerHTML = html || '<p class="muted">无归因输出。</p>';
}

function attrCardHtml(t) {
  const ev = (t.evidence_refs || []).map((e) =>
    typeof e === "string" ? `<div class="ev">· ${esc(e)}</div>`
      : `<div class="ev">· ${esc(e.source || "")}</div><blockquote>${esc(e.quote || "")}</blockquote>`).join("");
  const conf = t.confidence != null ? `<span class="tag">置信度 ${esc(t.confidence)}</span>` : "";
  const secondary = (t.secondary_causes || []).length ? `<div class="attr-row"><b>次要根因</b><p>${t.secondary_causes.map(esc).join("；")}</p></div>` : "";
  return `<div class="finding" style="cursor:default;border-left-color:var(--purple)">
    <div class="fhead">
      <span class="etype" style="background:var(--purple-soft);color:var(--purple)">${esc(t.finding_id || "归因")}</span>
      <span class="cause-chip" style="margin:0;font-size:12px;padding:3px 10px">${esc(causeName(t.primary_cause || "?"))}</span>
      ${conf}
      ${t.fix_owner ? `<span class="owner">${esc(t.fix_owner)}</span>` : ""}
    </div>
    ${ev}
    ${t.counterfactual_test ? `<div class="attr-row"><b>反事实验证</b><p class="cf">${esc(t.counterfactual_test)}</p></div>` : ""}
    ${t.fix_suggestion ? `<div class="attr-row"><b>修复建议</b><p>${esc(t.fix_suggestion)}</p></div>` : ""}
    ${secondary}
  </div>`;
}

$("qcBtn").addEventListener("click", runQC);
$("attrBtn").addEventListener("click", runAttr);
init();