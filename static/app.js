const $ = (sel) => document.querySelector(sel);
let lastState = null;
let activeTab = 'tickets';
let cases = {};

const DISPOSITION = {
  refund_only: ['仅退款（模拟通过）', 'ok'],
  return_refund: ['退货退款（待退回）', 'ok'],
  price_difference_refund: ['价保差额退款（模拟通过）', 'ok'],
  human_review: ['转人工复核', 'warn'],
  need_more_info: ['需要补充信息', 'warn'],
  need_evidence: ['需要补充凭证', 'warn'],
  not_eligible: ['不符合自动退赔', 'bad'],
  not_found: ['订单未核实', 'bad'],
  existing_case: ['已有售后处理中', 'warn'],
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function pretty(value) {
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await response.json().catch(() => ({ error: '响应不是合法 JSON' }));
  if (!response.ok) throw new Error(data.error || data.detail || `HTTP ${response.status}`);
  return data;
}

async function loadState() {
  try {
    lastState = await api('/api/state');
    renderApiBadge(lastState.api);
    renderTable();
  } catch (err) {
    $('#tableWrap').innerHTML = `<p class="run-status err">状态加载失败：${esc(err.message)}</p>`;
  }
}

function renderApiBadge(info) {
  const badge = $('#apiBadge');
  if (!info) { badge.className = 'badge gray'; badge.textContent = '模型状态未知'; return; }
  if (info.configured) {
    badge.className = 'badge green';
    badge.textContent = `模型已接入 · ${info.model}`;
  } else {
    badge.className = 'badge amber';
    badge.textContent = '离线规则模式 · 未配置 API Key';
  }
}

async function loadCases() {
  const data = await api('/api/cases');
  cases = data.cases || {};
  const select = $('#caseSelect');
  for (const key of Object.keys(cases)) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = caseLabel(key);
    select.appendChild(option);
  }
  $('#payload').value = pretty(cases.quality);
}

async function loadSimulatorScenarios() {
  try {
    const data = await api('/api/simulator/scenarios');
    const select = $('#simScenario');
    Object.entries(data.scenarios || {}).forEach(([key, scenario]) => {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = scenario.label || key;
      select.appendChild(option);
    });
  } catch (err) {
    $('#simStatus').textContent = '模拟场景加载失败：' + err.message;
  }
}

function caseLabel(key) {
  const labels = {
    complex_log: '复杂日志 · 全字段示例',
    event_stream_log: '事件流日志 · 自动装配',
    legacy_log: '旧版日志 · 别名兼容',
    unshipped: '未发货 · 全额仅退款',
    quality: '质量问题 · 凭证充分',
    no_reason: '七天无理由 · 商品完好',
    risk: '风控拦截 · 高退款率 + 可疑凭证',
    unknown_order: '异常 · 订单号不存在',
    logistics_timeout: '异常 · 物流接口超时',
  };
  return labels[key] || key;
}

function setFlow(mode) {
  const steps = document.querySelectorAll('.flow-step');
  steps.forEach((step, index) => {
    step.classList.toggle('done', mode === 'done');
    step.classList.remove('skipped');
    step.classList.toggle('active', mode === 'running' ? index === 1 : mode === 'idle' ? index === 0 : false);
  });
}

function setupEvents() {
  $('#loadCaseBtn').addEventListener('click', () => {
    const key = $('#caseSelect').value;
    if (key && cases[key]) {
      $('#payload').value = pretty(cases[key]);
      $('#runStatus').textContent = '已载入案例，可直接运行。';
      $('#runStatus').classList.remove('err');
    }
  });

  $('#runBtn').addEventListener('click', runWorkflow);

  $('#simulateBtn').addEventListener('click', runSimulation);

  $('#fileInput').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        $('#payload').value = pretty(parsed);
        $('#runStatus').textContent = `已导入 ${file.name}，可直接运行。`;
        $('#runStatus').classList.remove('err');
      } catch (err) {
        $('#runStatus').textContent = '文件不是合法 JSON：' + err.message;
        $('#runStatus').classList.add('err');
      }
    };
    reader.readAsText(file, 'utf-8');
    event.target.value = '';
  });

  $('#testApiBtn').addEventListener('click', async () => {
    const btn = $('#testApiBtn');
    btn.disabled = true;
    btn.textContent = '测试中…';
    try {
      const result = await api('/api/test-api', { method: 'POST', body: '{}' });
      btn.textContent = '连通 ✓';
      btn.title = result.detail;
      setTimeout(() => { btn.textContent = '测试真实 API'; }, 2600);
    } catch (err) {
      btn.textContent = '连接失败';
      btn.title = err.message;
      alert('真实 API 测试失败：' + err.message);
      setTimeout(() => { btn.textContent = '测试真实 API'; }, 2600);
    } finally {
      btn.disabled = false;
    }
  });

  $('#resetBtn').addEventListener('click', async () => {
    if (!confirm('确定重置演示工单、审计日志和订单状态吗？')) return;
    try {
      const data = await api('/api/reset', { method: 'POST', body: '{}' });
      lastState = { ...(lastState || {}), ...data };
      renderTable();
      clearResult();
      $('#runStatus').textContent = '演示数据已重置。';
      $('#runStatus').classList.remove('err');
    } catch (err) {
      alert('重置失败：' + err.message);
    }
  });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      activeTab = tab.dataset.tab;
      renderTable();
    });
  });
}

async function runSimulation() {
  const btn = $('#simulateBtn');
  const mode = $('#simMode').value;
  const scenario = $('#simScenario').value;
  if (!scenario) { $('#simStatus').textContent = '请先选择模拟场景。'; return; }
  btn.disabled = true;
  $('#simStatus').textContent = mode === 'llm' ? 'API 正在模拟用户…' : '正在加载自定义案例…';
  $('#quickAck').classList.remove('hidden');
  try {
    const data = await api('/api/simulate', { method: 'POST', body: JSON.stringify({ mode, scenario }) });
    $('#payload').value = pretty(data.case);
    renderResult(data.result);
    const warnings = (data.simulator && data.simulator.warnings) || [];
    $('#simStatus').textContent = mode === 'llm' ? 'API 模拟完成 · 已运行工作流' : '自定义案例已运行';
    if (warnings.length) $('#simStatus').textContent += ' · ' + warnings.join('；');
    $('#runStatus').textContent = '模拟器请求完成 · 已写入本地状态与审计日志';
    $('#runStatus').classList.remove('err');
    await loadState();
  } catch (err) {
    $('#simStatus').textContent = '模拟失败：' + err.message;
  } finally {
    btn.disabled = false;
    $('#quickAck').classList.add('hidden');
  }
}

async function runWorkflow() {
  let payload;
  try {
    payload = JSON.parse($('#payload').value);
  } catch (err) {
    $('#runStatus').textContent = 'JSON 格式错误：' + err.message;
    $('#runStatus').classList.add('err');
    return;
  }
  const btn = $('#runBtn');
  btn.disabled = true;
  setFlow('running');
  $('#quickAck').classList.remove('hidden');
  $('#runStatus').textContent = '工作流执行中…';
  $('#runStatus').classList.remove('err');
  try {
    const result = await api('/api/execute', { method: 'POST', body: JSON.stringify(payload) });
    renderResult(result);
    $('#runStatus').textContent = '执行完成 · 已写入本地状态与审计日志';
    await loadState();
  } catch (err) {
    $('#runStatus').textContent = '执行失败：' + err.message;
    $('#runStatus').classList.add('err');
  } finally {
    btn.disabled = false;
  }
}

function clearResult() {
  setFlow('idle');
  $('#emptyVerdict').classList.remove('hidden');
  $('#verdict').classList.add('hidden');
  $('#replyCard').classList.add('hidden');
  $('#quickAck').classList.add('hidden');
  $('#facts').innerHTML = '<span class="muted">尚未运行</span>';
  $('#rules').innerHTML = '<span class="muted">尚未运行</span>';
  $('#trace').innerHTML = '<span class="muted">尚未运行</span>';
  $('#traceCount').textContent = '';
}

function renderResult(result) {
  const decision = result.decision || {};
  setFlow('done');
  $('#quickAck').classList.add('hidden');
  (result.workflow || []).forEach((node) => {
    const element = document.querySelector(`[data-step="${node.id}"]`);
    if (element) element.classList.toggle('skipped', node.status === 'skipped');
  });
  const [label, tone] = DISPOSITION[decision.disposition] || [decision.disposition || '未知', 'warn'];
  const amount = decision.amount != null ? `¥${Number(decision.amount).toFixed(2)}` : '';
  const extractor = result.facts?.extractor || 'unknown';
  $('#emptyVerdict').classList.add('hidden');
  $('#verdict').classList.remove('hidden');
  $('#verdict').innerHTML = `
    <div class="row">
      <span class="pill ${tone === 'ok' ? 'ok' : tone === 'bad' ? 'bad' : 'warn'}">${tone === 'ok' ? '通过' : tone === 'bad' ? '拒绝' : '需处理'}</span>
      <span class="disposition">${esc(label)}</span>
      ${amount ? `<span class="amount">${esc(amount)}</span>` : ''}
    </div>
    <div class="summary">${esc(decision.summary || '')}</div>
    <div class="subline">
      ${decision.ticket_id ? `<span class="pill">工单 ${esc(decision.ticket_id)}</span>` : '<span class="pill">未创建退款工单</span>'}
      ${result.audit_id ? `<span class="pill">审计 ${esc(result.audit_id)}</span>` : ''}
      <span class="pill">${esc(extractor === 'offline_rules' || extractor === 'offline_fallback' ? '离线规则抽取' : '模型抽取')}</span>
      ${decision.judge_mode ? `<span class="pill ${decision.judge_mode === 'llm' ? 'ok' : 'warn'}">${esc(decision.judge_mode === 'llm' ? '判别 LLM' : decision.judge_mode === 'rule_fallback' ? 'LLM回退规则' : '规则模式')}</span>` : ''}
      ${result.self_check && !result.self_check.ok ? `<span class="pill bad">自验证 ${result.self_check.issues.length} 项修正</span>` : '<span class="pill ok">自验证通过</span>'}
      ${decision.duplicate ? '<span class="pill warn">命中幂等，返回原工单</span>' : ''}
    </div>
    ${(result.warnings || []).length ? `<div class="subline">${result.warnings.map((w) => `<span class="pill warn">${esc(w)}</span>`).join('')}</div>` : ''}
  `;

  const reply = result.reply || {};
  if (reply.text) {
    $('#replyCard').classList.remove('hidden');
    const quote = (reply.reply_to && reply.reply_to.content) || '';
    const meta = [
      reply.generation_mode === 'llm' ? 'LLM 生成' : '模板生成',
      reply.latency_ms != null ? `${reply.latency_ms} ms` : '',
      reply.interrupted ? '打断后续接' : '',
      reply.repetition_adjusted ? '已做去重调整' : '',
      reply.validation && reply.validation.ok ? '回复自检通过' : '回复已安全兜底',
    ].filter(Boolean).map((x) => `<span class="pill ${x === '回复已安全兜底' ? 'warn' : ''}">${esc(x)}</span>`).join('');
    $('#replyCard').innerHTML = `
      <div class="reply-label">用户侧回复预览 · 引用当前用户消息</div>
      <div class="quote">“${esc(quote)}”</div>
      <div class="quick-ack">${esc(reply.quick_ack || '')}</div>
      <div class="reply-text">${esc(reply.text)}</div>
      <div class="reply-meta">${meta}</div>
    `;
  } else {
    $('#replyCard').classList.add('hidden');
  }

  const facts = result.facts || {};
  const factEntries = [
    ['intent', facts.intent],
    ['order_id', facts.order_id],
    ['item_condition', facts.item_condition],
    ['evidence', facts.evidence_description],
    ['human/emotion', `${facts.explicit_human ? '要求人工' : '否'} / ${facts.angry_or_distressed ? '情绪激烈' : '平稳'}`],
    ['extractor', facts.extractor],
  ].filter(([, v]) => v !== null && v !== undefined && v !== '');
  $('#facts').innerHTML = factEntries.map(([k, v]) => `<div class="fact"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');

  const rules = decision.rules || [];
  $('#rules').innerHTML = rules.length
    ? rules.map((r) => `<span class="rule-pill">${esc(r)}</span>`).join('')
    : '<span class="muted">无命中规则</span>';

  const trace = result.trace || [];
  $('#traceCount').textContent = `· ${trace.length} 步`;
  $('#trace').innerHTML = trace.map((step) => {
    const isError = step.result && (step.result.ok === false || step.result.error);
    return `<div class="tool-row ${isError ? 'err' : ''}">
      <span class="tool-dot">${isError ? '!' : '✓'}</span>
      <span class="tool-name">${esc(step.tool)}</span>
      <span class="tool-result">${esc(JSON.stringify(step.result))}</span>
    </div>`;
  }).join('');
}

function renderTable() {
  if (!lastState) return;
  const wrap = $('#tableWrap');
  const state = lastState.state || lastState;
  if (activeTab === 'tickets') {
    const rows = state.tickets || [];
    wrap.innerHTML = tableHtml(['ticket_id', 'order_id', 'intent', 'disposition', 'amount', 'status', 'created_at'], rows.map((t) => [
      `<span class="tag">${esc(t.ticket_id)}</span>`, esc(t.order_id || '—'), esc(t.intent), esc(t.disposition),
      t.amount != null ? `¥${Number(t.amount).toFixed(2)}` : '—', esc(t.status), esc((t.created_at || '').replace('T', ' ').slice(0, 19)),
    ]), '暂无工单，运行一条案例后写入。');
  } else if (activeTab === 'orders') {
    const rows = state.orders || [];
    wrap.innerHTML = tableHtml(['order_id', 'user_id', '售后状态', '更新时间'], rows.map((o) => [
      `<span class="tag">${esc(o.order_id)}</span>`, esc(o.user_id), esc(o.state), esc((o.updated_at || '').replace('T', ' ').slice(0, 19)),
    ]), '暂无订单。');
  } else {
    const rows = state.audits || [];
    wrap.innerHTML = tableHtml(['audit_id', '订单', '抽取事实', '命中规则', '时间'], rows.map((a) => [
      `<span class="tag">${esc(a.audit_id)}</span>`, esc(a.order_id || '—'),
      `<span class="mono-inline">${esc(JSON.stringify(a.facts))}</span>`,
      esc(((a.result && a.result.decision && a.result.decision.rules) || []).join(', ')),
      esc((a.created_at || '').replace('T', ' ').slice(0, 19)),
    ]), '暂无审计日志。');
  }
}

function tableHtml(headers, rows, emptyText) {
  if (!rows.length) return `<p class="muted" style="padding:14px">${esc(emptyText)}</p>`;
  return `<table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((c, i) => `<td class="${i === 0 ? 'mono' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

(async function init() {
  setupEvents();
  try { await loadCases(); } catch (err) { $('#runStatus').textContent = '案例加载失败：' + err.message; }
  await loadSimulatorScenarios();
  await loadState();
})();
