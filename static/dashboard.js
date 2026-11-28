const $ = (selector) => document.querySelector(selector);
const DISPOSITION = {
  refund_only: ['仅退款（模拟通过）', 'ok'],
  return_refund: ['退货退款（待退回）', 'ok'],
  price_difference_refund: ['价保差额退款（模拟通过）', 'ok'],
  exchange: ['质保换新/补发', 'ok'],
  human_review: ['转人工复核', 'warn'],
  need_more_info: ['需要补充信息', 'warn'],
  need_evidence: ['需要补充凭证', 'warn'],
  not_eligible: ['不符合自动退赔', 'bad'],
  not_found: ['订单未核实', 'bad'],
  existing_case: ['已有售后处理中', 'warn'],
  spam_blocked: ['网关已拦截 · 未送达商家', 'bad'],
};
const STATUS_LABEL = {
  not_shipped: '未发货', unshipped: '未发货', shipped: '已发货', logistics_exception: '物流异常', delivered: '已签收', returned: '已退回',
  none: '无售后', simulated_refund_approved: '退款已登记', return_refund_pending: '退货待处理',
  exchange_pending: '换新/补发处理中',
  manual_review: '人工处理中', awaiting_evidence: '待补凭证', awaiting_information: '待补充信息', closed_no_refund: '已关闭',
};
let currentSessionId = null;
let currentOrderId = null;
let pendingFile = null;
let pollTimer = null;
let promptData = null;
let allOrders = [];
let orderFilter = 'all';
const PENDING_STATES = new Set(['manual_review', 'awaiting_evidence', 'awaiting_information', 'return_refund_pending', 'exchange_pending']);
const CHAT_STORE_PREFIX = 'aftersales-chat:';

function clearStoredSessions() {
  try {
    Object.keys(sessionStorage).filter((key) => key.startsWith(CHAT_STORE_PREFIX)).forEach((key) => sessionStorage.removeItem(key));
  } catch {}
}

function storedSession(orderId) {
  try { return sessionStorage.getItem(CHAT_STORE_PREFIX + orderId); } catch { return null; }
}

function rememberSession(orderId, sessionId) {
  try { sessionStorage.setItem(CHAT_STORE_PREFIX + orderId, sessionId); } catch {}
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function pretty(value) { try { return JSON.stringify(value, null, 2); } catch { return String(value); } }
async function api(path, options = {}) {
  const response = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await response.json().catch(() => ({ error: '响应不是合法 JSON' }));
  if (!response.ok) throw new Error(data.error || data.detail || `HTTP ${response.status}`);
  return data;
}

async function loadApiStatus() {
  try {
    const data = await api('/api/state');
    const badge = $('#apiBadge');
    if (data.api.configured) {
      badge.className = 'badge green'; badge.textContent = `模型已接入 · ${data.api.model}`;
    } else {
      badge.className = 'badge amber'; badge.textContent = '离线规则模式 · 未配置 API Key';
    }
  } catch { $('#apiBadge').className = 'badge gray'; $('#apiBadge').textContent = '状态未知'; }
}

const DEMO5_ORDER_IDS = ['ORD-406', 'ORD-413', 'ORD-501', 'A1004', 'ORD-417'];

function visibleOrders() {
  if (orderFilter === 'demo5') {
    return DEMO5_ORDER_IDS.map((id) => allOrders.find((o) => o.order_id === id)).filter(Boolean);
  }
  if (orderFilter === 'mock') return allOrders.filter((order) => order.dataset === 'mock-v4');
  if (orderFilter === 'risk') {
    const rank = { high: 0, mid: 1, low: 2 };
    return allOrders
      .filter((order) => order.buyer_risk && (order.buyer_risk.level === 'high' || order.buyer_risk.level === 'mid'))
      .sort((a, b) => (rank[a.buyer_risk.level] ?? 9) - (rank[b.buyer_risk.level] ?? 9));
  }
  if (orderFilter === 'demo') return allOrders.filter((order) => order.dataset !== 'mock-v4');
  if (orderFilter === 'pending') return allOrders.filter((order) => PENDING_STATES.has(order.after_sales_state));
  return allOrders;
}

function riskBadgeHtml(risk) {
  if (!risk || !risk.label) return '';
  const level = risk.level === 'high' ? 'high' : risk.level === 'mid' ? 'mid' : 'low';
  return `<span class="risk-badge ${level}" title="${esc(risk.detail || risk.label)}">${esc(risk.label)}</span>`;
}

function renderOrderList() {
  const orders = visibleOrders();
  $('#orderCount').textContent = `${orders.length}/${allOrders.length}`;
  const list = $('#orderList');
  if (!orders.length) { list.innerHTML = '<p class="empty">该筛选下暂无订单</p>'; return; }
  list.innerHTML = orders.map((order) => {
    const hasSub = (order.item_count || 0) > 1;
    const subPreview = hasSub && Array.isArray(order.order_items)
      ? order.order_items.map((it) => {
          const n = String(it.name || it.product_id || '商品');
          return (n.length > 10 ? n.slice(0, 10) + '…' : n) + (it.quantity > 1 ? `×${it.quantity}` : '');
        }).join(' + ')
      : '';
    return `
    <div class="order-card ${order.order_id === currentOrderId ? 'active' : ''} ${hasSub ? 'has-suborders' : ''}" data-order-id="${esc(order.order_id)}">
      <div class="order-thumb">${order.product_image ? `<img src="${esc(order.product_image)}" alt="${esc(order.product_name)}">` : '<span>商品</span>'}</div>
      <div class="order-body">
        <div class="order-topline">
          <span class="oid">${esc(order.order_id)}</span>
          <span class="amount">¥${Number(order.paid_amount || 0).toFixed(2)}</span>
        </div>
        <div class="product">${esc(order.product_name)} × ${esc(order.quantity)}</div>
        ${hasSub ? `<div class="suborder-row"><span class="bundle-badge">📦 含${order.item_count}个子单</span>${subPreview ? `<span class="suborder-preview" title="${esc(subPreview)}">${esc(subPreview)}</span>` : ''}</div>` : ''}
        <div class="buyer-line">买家：${esc(order.buyer_name || order.user_id)} · ${riskBadgeHtml(order.buyer_risk)}</div>
        <div class="meta">
          <span class="order-state">${esc(STATUS_LABEL[order.after_sales_state] || order.after_sales_state || '无售后')}</span>
          <span>${esc(STATUS_LABEL[order.shipment_status] || order.shipment_status || '')}</span>
          <span class="ds-badge ${order.dataset === 'mock-v4' ? 'mock' : ''}">${order.dataset === 'mock-v4' ? '赛题' : '演示'}</span>
        </div>
      </div>
    </div>
  `;
  }).join('');
  list.querySelectorAll('.order-card').forEach((card) => {
    card.addEventListener('click', () => openOrderDetail(card.dataset.orderId));
  });
}

async function loadOrders() {
  const data = await api('/api/orders');
  allOrders = data.orders || [];
  renderOrderList();
  return allOrders;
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
    $('#simStatus').textContent = '场景加载失败：' + err.message;
  }
}

async function runDashboardSimulation() {
  const btn = $('#simRunBtn');
  btn.disabled = true;
  $('#simStatus').textContent = '模拟器中…';
  try {
    const data = await api('/api/chat/simulate', { method: 'POST', body: JSON.stringify({ mode: $('#simMode').value, scenario: $('#simScenario').value }) });
    currentSessionId = data.session.session_id;
    currentOrderId = data.session.order.order_id;
    rememberSession(currentOrderId, currentSessionId);
    await loadOrders();
    renderChat(data.session);
    $('#simStatus').textContent = data.simulator.warnings && data.simulator.warnings.length ? data.simulator.warnings.join('；') : '已发送模拟消息';
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    pollTimer = setTimeout(refreshChat, 700);
  } catch (err) {
    $('#simStatus').textContent = '模拟失败：' + err.message;
  } finally {
    btn.disabled = false;
  }
}

let currentDetailOrderId = null;
let currentOrderDetail = null;

async function openOrderDetail(orderId) {
  try {
    const detail = await api('/api/order_detail?order_id=' + encodeURIComponent(orderId));
    currentDetailOrderId = orderId;
    currentOrderDetail = detail;
    const order = detail.order;
    const product = detail.product || {};
    $('#detailOrderId').textContent = `订单详情 · ${order.order_id}`;
    $('#detailProductImage').src = order.product_image || product.image || '';
    $('#detailThumb').src = order.product_image || product.image || '';
    $('#detailProductName').textContent = order.product_name || product.name || '商品';
    $('#detailStatusBadge').textContent = STATUS_LABEL[order.after_sales_state] || order.after_sales_state || '无售后';
    $('#detailOrderNo').textContent = `订单号：${order.order_id}`;
    $('#detailPrice').textContent = Number(order.paid_amount || 0).toFixed(2);
    $('#detailQty').textContent = `数量 × ${(order.items && order.items[0] && order.items[0].quantity) || 1}`;
    const attrs = order.product_attributes || product.attributes || {};
    $('#detailAttrs').innerHTML = Object.entries(attrs).map(([key, value]) => `<div>${esc(key)}<b>${esc(value)}</b></div>`).join('') || '<div>商品属性：标准款</div>';
    const risk = order.buyer_risk || null;
    $('#detailBuyer').innerHTML = `<div>${esc(order.buyer_name || '买家')} · ${esc(order.buyer_phone || '')} ${riskBadgeHtml(risk)}</div><div>${esc(order.buyer_address || '')}</div>${risk && risk.detail ? `<div class="buyer-risk-line ${esc(risk.level || 'low')}">风控画像：${esc(risk.detail)}</div>` : ''}`;
    renderOrderDetailTab('order');
    $('#orderDetailModal').classList.remove('hidden');
  } catch (err) {
    alert('订单详情加载失败：' + err.message);
  }
}

function renderOrderDetailTab(tab) {
  const detail = currentOrderDetail;
  if (!detail) return;
  document.querySelectorAll('.detail-tab').forEach((el) => el.classList.toggle('active', el.dataset.orderTab === tab));
  const order = detail.order;
  const body = $('#detailTabContent');
  if (tab === 'order') {
    const items = order.items || [];
    body.innerHTML = `<div class="detail-info-grid">
      <div class="detail-info-item"><span>订单编号</span><span>${esc(order.order_id)}</span></div>
      <div class="detail-info-item"><span>支付状态</span><span>${order.payment_status === 'paid' ? '已付款' : esc(order.payment_status || '未付款')}</span></div>
      <div class="detail-info-item"><span>下单时间</span><span>${esc((order.created_at || '').replace('T', ' ').slice(0, 19))}</span></div>
      <div class="detail-info-item"><span>付款时间</span><span>${esc((order.paid_at || '').replace('T', ' ').slice(0, 19))}</span></div>
      <div class="detail-info-item"><span>商品金额</span><span>¥${Number(order.goods_amount || 0).toFixed(2)}</span></div>
      <div class="detail-info-item"><span>运费</span><span>¥${Number(order.shipping_fee || 0).toFixed(2)}</span></div>
      <div class="detail-info-item"><span>优惠</span><span>-¥${Number(order.discount_amount || 0).toFixed(2)}</span></div>
      <div class="detail-info-item"><span>实付金额</span><span>¥${Number(order.paid_amount || 0).toFixed(2)}</span></div>
    </div><div class="detail-section-title" style="margin-top:14px">商品明细</div>${items.map((item) => `<div class="detail-info-item"><span>${esc(item.name || '商品')}</span><span>× ${esc(item.quantity || 1)} · ¥${Number(item.unit_price || 0).toFixed(2)}</span></div>`).join('')}`;
  } else if (tab === 'logistics') {
    const events = (detail.timeline || []).filter((e) => e.state === 'logistics');
    body.innerHTML = events.length ? `<div class="detail-timeline">${events.map((e) => `<div class="timeline-item"><span class="timeline-time">${esc((e.time || '').replace('T', ' ').slice(0, 19))}</span><span class="timeline-label">${esc(e.label)}</span></div>`).join('')}</div>` : '<div class="detail-empty">暂无物流轨迹</div>';
  } else {
    body.innerHTML = (detail.tickets || []).length ? `${detail.tickets.map((t) => `<div class="detail-info-item"><span>${esc(t.ticket_id)}</span><span>${esc(t.disposition)} · ${esc(t.status)} · ${t.amount != null ? '¥' + Number(t.amount).toFixed(2) : '无金额'}</span></div>`).join('')}` : '<div class="detail-empty">暂无售后记录</div>';
  }
}

async function openOrder(orderId) {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  currentOrderId = orderId;
  await loadOrders();
  // Reuse the conversation for this order while switching orders in the same page load.
  const savedSession = storedSession(orderId);
  if (savedSession) {
    try {
      const state = await api('/api/chat/state?session_id=' + encodeURIComponent(savedSession));
      currentSessionId = savedSession;
      renderChat(state);
      if (state.busy) pollTimer = setTimeout(refreshChat, 700);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    } catch {
      try { sessionStorage.removeItem(CHAT_STORE_PREFIX + orderId); } catch {}
    }
  }
  const data = await api('/api/chat/session', { method: 'POST', body: JSON.stringify({ order_id: orderId }) });
  currentSessionId = data.session_id;
  rememberSession(orderId, data.session_id);
  $('#activeOrderPill').textContent = `${data.order.order_id} · ${data.order.buyer_name || '买家'} · ¥${Number(data.order.paid_amount).toFixed(2)} · ${STATUS_LABEL[data.order.shipment_status] || data.order.shipment_status || ''} · ${STATUS_LABEL[data.order.after_sales_state] || data.order.after_sales_state || '无售后'}`;
  renderChat(data);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function refreshChat() {
  if (!currentSessionId) return;
  try {
    const data = await api('/api/chat/state?session_id=' + encodeURIComponent(currentSessionId));
    renderChat(data);
    if (data.busy) {
      pollTimer = setTimeout(refreshChat, 700);
    } else {
      pollTimer = null;
    }
  } catch (err) {
    $('#chatStatus').textContent = '状态刷新失败：' + err.message;
  }
}

function attachmentHtml(attachment) {
  const url = attachment.url || '';
  const type = attachment.media_type || '';
  if (type.startsWith('image/')) return `<a href="${esc(url)}" target="_blank"><img src="${esc(url)}" alt="${esc(attachment.name || '图片')}"></a>`;
  if (type.startsWith('video/')) return `<video src="${esc(url)}" controls preload="metadata"></video>`;
  return `<a href="${esc(url)}" target="_blank">${esc(attachment.name || '附件')}</a>`;
}

const RULE_NAMES = {
  'R-01': '七天无理由时效', 'R-02': '商品完好与类目例外', 'R-03': '数码配件完好',
  'R-04': '质量与履约证据', 'R-05': '质保换新与食安', 'R-06': '满减分摊与门槛重算',
  'R-07': '赠品与运费扣减', 'R-08': '已签收仅退款风控', 'R-09': '买家历史风控信号',
  'R-10': '大额与食安人工复核', 'R01': '订单归属核验', 'R02': '未发货全额退',
  'R03': '在途拦截引导', 'R04': '质量问题退货', 'R05': '七天无理由',
  'R06': '无理由除外/超期', 'R07': '价保退差', 'R08': '高风险冻结转人工',
  'R09': '超自动额度转人工', 'R10': '情绪/要求转人工', 'R11': '发错货核对库存',
  'R12': '满减分摊重算', 'R13': '超窗切质保换新', 'EX-STOCK-IMAGE': '网图水印鉴假', 'EX-IMAGE-REUSE': '凭证跨单复用撞库',
  'EX-SPAM-AD': '反广告安全网关', 'EX-DEVICE-IP-BLOCK': 'IP/机器码黑产拦截', 'EX-OFF-PLATFORM': '站外导流冻结',
  'EX-EVIDENCE': '质量缺证补证', 'EX-EVIDENCE-MISMATCH': '图文不一致复核',
  'EX-ITEM-CLARIFY': '多商品拆退确认', 'EX-TOOL-TIMEOUT': '工具超时安全降级',
  'R-DUPLICATE-STATE': '幂等防重拦截',
};

function renderProvenanceBox(meta) {
  if (!meta || !meta.decision) return '';
  const d = meta.decision;
  const rules = (d.policy_refs && d.policy_refs.length ? d.policy_refs : (d.rules || []));
  const ruleTags = rules.map((r) => `<span class="prov-tag">${esc(r)}${RULE_NAMES[r] ? ' · ' + esc(RULE_NAMES[r]) : ''}</span>`).join('');
  const before = STATUS_LABEL[d.state_before] || d.state_before || '无售后';
  const after = STATUS_LABEL[d.state_after] || d.state_after || '无售后';
  const stateCls = d.disposition === 'human_review' ? 'warn' : (d.disposition === 'not_eligible' || d.disposition === 'spam_blocked' ? 'bad' : 'state');
  const calc = d.calc_trace || {};
  let calcLine = '';
  if (calc.status === 'CALCULATED') {
    const parts = [
      `原价 ¥${Number((calc.P_total_cents || 0) / 100).toFixed(2)}`,
      `实付 ¥${Number((calc.S_total_cents || 0) / 100).toFixed(2)}`,
      `退回 ¥${Number((calc.P_ret_cents || 0) / 100).toFixed(2)}`,
      `保留 ¥${Number((calc.P_keep_cents || 0) / 100).toFixed(2)}`,
    ];
    if (calc.D_cents) parts.push(`满减 ¥${Number(calc.D_cents / 100).toFixed(2)}→¥${Number((calc.applicable_discount_cents || 0) / 100).toFixed(2)}`);
    if (calc.gift_deduction_cents) parts.push(`扣赠品 ¥${Number(calc.gift_deduction_cents / 100).toFixed(2)}`);
    if (calc.shipping_deduction_cents) parts.push(`扣运费 ¥${Number(calc.shipping_deduction_cents / 100).toFixed(2)}`);
    parts.push(`净退 ¥${Number(calc.amount || 0).toFixed(2)}`);
    calcLine = `<div class="prov-calc">确定性核算：${esc(parts.join(' ｜ '))}</div>`;
  }
  const refs = d.knowledge_refs || {};
  const kbList = [...(refs.platform_rules || []), ...(refs.merchant_qa || [])].slice(0, 3);
  const ticketTag = d.ticket_id ? `<span class="prov-tag">工单 ${esc(d.ticket_id)}</span>` : '';
  const auditTag = meta.audit_id ? `<span class="prov-tag">审计 ${esc(meta.audit_id)}</span>` : '';
  const kbTag = kbList.length ? `<span class="prov-tag">依据 ${esc(kbList.join(', '))}</span>` : '';
  const devIntel = d.device_intel || (d.spam_guard && d.spam_guard.device_intel) || null;
  const devLine = devIntel && (devIntel.client_ip || devIntel.device_fingerprint) ? `<div class="prov-calc">终端风控指纹：IP ${esc(devIntel.client_ip || '-')}（${devIntel.ip_type === 'proxy_datacenter' ? '高危代理机房' : devIntel.ip_type === 'local_demo' ? '本地演示终端' : '普通IP'}）｜ 机器码 ${esc(devIntel.device_fingerprint || '-')}${devIntel.device_blacklisted || devIntel.ip_blacklisted ? ' ｜ 已入黑名单' : devIntel.recorded_to_intel_db ? ' ｜ 已留痕风控库' : ''}${devIntel.linked_accounts ? ` ｜ 关联${devIntel.linked_accounts}账号` : ''}</div>` : '';
  const imgReuse = d.image_reuse && d.image_reuse.reused ? d.image_reuse : null;
  const reuseLine = imgReuse ? `<div class="prov-calc">凭证哈希查重：⚠️ 撞库命中历史订单 ${esc(imgReuse.matched_order_id || '')}（买家 ${esc(imgReuse.matched_buyer_name || imgReuse.matched_user_id || '')}）｜ SHA-256 ${esc(String(imgReuse.sha256 || '').slice(0, 12))}…</div>` : '';
  return `
    <div class="provenance-box">
      <div class="provenance-head">
        <span>📋 判定来源与状态追溯</span>
        <span class="prov-tag ${stateCls}">状态：${esc(before)} → ${esc(after)}</span>
      </div>
      ${ruleTags ? `<div class="provenance-row"><span>引用规则：</span>${ruleTags}</div>` : ''}
      ${calcLine}
      ${devLine}
      ${reuseLine}
      <div class="provenance-row">${ticketTag}${auditTag}${kbTag}</div>
    </div>`;
}

function renderChat(state) {
  const messages = state.messages || [];
  const container = $('#chatMessages');
  const orderDetail = $('#orderDetail');
  if (state.order) {
    const order = state.order;
    $('#activeOrderPill').textContent = `${order.order_id} · ${order.buyer_name || '买家'} · ¥${Number(order.paid_amount || 0).toFixed(2)} · ${STATUS_LABEL[order.shipment_status] || order.shipment_status || ''} · ${STATUS_LABEL[order.after_sales_state] || order.after_sales_state || '无售后'}`;
  }
  if (state.order) {
    const order = state.order;
    const orderItems = order.items || [];
    const rawGifts = (order._policy && order._policy.gift_items) || order.gift_items || [];
    const rawPromos = (order._policy && order._policy.promotions) || order.promotions || [];
    const promoHtml = rawPromos.map((p) => `<span class="bundle-promo-chip">优惠：${esc(p.rule_name || '满减')} (-¥${Number((p.discount_cents || 0) / 100).toFixed(2)})</span>`).join('');
    const bundleHtml = (orderItems.length > 1 || rawGifts.length || rawPromos.length) ? `
      <div class="bundle-items">
        ${orderItems.length > 1 ? orderItems.map((it) => {
          const nm = it.name || it.title_snapshot || it.product_id || '商品';
          const shortName = nm.length > 16 ? nm.slice(0, 16) + '…' : nm;
          const subId = it.order_item_id || it.product_id || '';
          return `<span class="bundle-item-chip">${esc(shortName)} ×${esc(it.quantity || 1)} (¥${Number(it.unit_price || 0).toFixed(2)}) <button type="button" class="sub-refund-btn" data-oid="${esc(order.order_id)}" data-item-name="${esc(nm)}" data-item-id="${esc(subId)}">只退这件</button></span>`;
        }).join('') : ''}
        ${promoHtml}
        ${rawGifts.map((g) => `<span class="bundle-gift-chip">赠品：${esc(g.title || '随单赠品')} ¥${Number((g.disclosed_value_cents || 0) / 100).toFixed(2)}（${String(g.gift_return_status || '').toUpperCase() === 'RETURNED' ? '已退' : '未退'}）</span>`).join('')}
      </div>` : '';
    orderDetail.classList.remove('hidden');
    orderDetail.innerHTML = `
      ${order.product_image ? `<img src="${esc(order.product_image)}" alt="${esc(order.product_name || '商品')}">` : ''}
      <div class="detail-main">
        <strong>${esc(order.product_name || '商品')}${orderItems.length > 1 ? ` 等 ${orderItems.length} 件凑单` : ` × ${esc((orderItems[0] && orderItems[0].quantity) || 1)}`} · 实付 ¥${Number(order.paid_amount || 0).toFixed(2)}</strong>
        <div>买家：${esc(order.buyer_name || '')} · ${esc(order.buyer_address || '')}</div>
        <div>付款：${order.payment_status === 'paid' ? '已付款' : esc(order.payment_status || '未付款')}${order.paid_at ? ' · ' + esc(order.paid_at.replace('T', ' ').slice(0, 16)) : ''} · 下单 ${esc((order.created_at || '').replace('T',' ').slice(0,16))}</div>
        <div class="detail-tags"><span class="order-state">${esc(STATUS_LABEL[order.shipment_status] || order.shipment_status || '')}</span><span class="order-state">${esc(STATUS_LABEL[order.after_sales_state] || order.after_sales_state || '无售后')}</span>${riskBadgeHtml(order.buyer_risk)}</div>
        ${bundleHtml}
      </div>`;
    orderDetail.querySelectorAll('.sub-refund-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const oid = btn.dataset.oid || '';
        const itemName = btn.dataset.itemName || '';
        const itemId = btn.dataset.itemId || '';
        const input = $('#messageInput');
        input.value = `订单${oid}我只退${itemName}（${itemId}），其余商品保留，商品完好，申请七天无理由退货。`;
        input.focus();
      });
    });
  } else {
    orderDetail.classList.add('hidden');
  }
  const welcome = messages.length ? '' : `
    <div class="chat-welcome">
      <div class="welcome-avatar">店</div>
      <div class="bubble agent-bubble">
        <div class="bubble-label">售后客服</div>
        <div>您好，我是河套生活小店售后助手，已收到您的消息。请描述您遇到的问题，我会先核实订单再给出处理方案。</div>
      </div>
    </div>`;
  const rows = messages.map((message) => {
    if (message.role === 'system_warning') {
      return `
        <div class="gateway-warning-row">
          <div class="gateway-warning-card">
            <div class="gateway-warning-title">🛡️ 系统安全提示</div>
            <div class="gateway-warning-body">${esc(message.text || '').replace(/\n/g, '<br>')}</div>
            <div class="message-time">${esc((message.created_at || '').replace('T', ' ').slice(0, 19))}</div>
          </div>
        </div>`;
    }
    const isBuyer = message.role === 'buyer';
    const isBlocked = isBuyer && message.status === 'blocked_by_gateway';
    const attachments = (message.attachments || []).map(attachmentHtml).join('');
    const quote = (!isBuyer && message.reply_to && message.reply_to.content)
      ? `<div class="quote">引用买家：“${esc(message.reply_to.content)}”</div>` : '';
    const blockedTag = isBlocked ? `<div class="blocked-badge"><span class="blocked-exclaim">!</span> 未送达</div>` : '';
    const provenance = (!isBuyer && message.meta && message.meta.decision) ? renderProvenanceBox(message.meta) : '';
    return `
      <div class="message-row ${isBuyer ? 'buyer-row' : ''}">
        <div class="avatar ${isBuyer ? 'buyer' : 'agent'}">${isBuyer ? '买' : '客'}</div>
        <div class="bubble ${isBuyer ? 'buyer-bubble' : 'agent-bubble'} ${isBlocked ? 'blocked-bubble' : ''}">
          <div class="bubble-label">${isBuyer ? '买家（你）' : '售后客服'}</div>
          ${quote}${esc(message.text || '').replace(/\n/g, '<br>')}
          ${attachments ? `<div class="attachment-grid">${attachments}</div>` : ''}
          ${provenance}
          ${blockedTag}
          <div class="message-time">${esc((message.created_at || '').replace('T', ' ').slice(0, 19))}</div>
        </div>
      </div>`;
  }).join('');
  const typing = state.busy ? `
    <div class="message-row typing-row">
      <div class="avatar agent">客</div>
      <div class="bubble agent-bubble"><div class="bubble-label">售后客服</div>客服正在输入<span class="typing-dots">…</span><div class="message-time">${esc(state.typing || '正在核实订单、检索规则和生成回复…')}</div></div>
    </div>` : '';
  container.innerHTML = welcome + rows + typing;
  container.scrollTop = container.scrollHeight;
  $('#chatStatus').textContent = state.busy ? '客服正在处理 · 您可以继续补充信息' : '买家模拟模式 · 已选择订单';
  const thinkingPanel = $('#thinkingPanel');
  if (state.busy && state.thinking_text) {
    thinkingPanel.classList.remove('hidden');
    $('#thinkingText').textContent = state.thinking_text;
    $('#thinkingText').scrollTop = $('#thinkingText').scrollHeight;
  } else if (!state.busy) {
    thinkingPanel.classList.add('hidden');
    $('#thinkingText').textContent = '';
  }
  const liveTracePanel = $('#liveTracePanel');
  if (liveTracePanel) {
    if (state.busy && Array.isArray(state.live_trace) && state.live_trace.length) {
      liveTracePanel.classList.remove('hidden');
      $('#liveTraceList').innerHTML = renderToolTimeline(state.live_trace);
    } else {
      liveTracePanel.classList.add('hidden');
      $('#liveTraceList').innerHTML = '';
    }
  }
  const lastAgentWithMeta = [...messages].reverse().find((m) => (m.role === 'agent' || m.role === 'system_warning') && m.meta && m.meta.decision);
  if (state.last_result) renderInspector(state.last_result);
  else if (lastAgentWithMeta) renderInspector(lastAgentWithMeta.meta);
  else { $('#inspectorEmpty').classList.remove('hidden'); $('#inspectorContent').classList.add('hidden'); }
  if (state.order) {
    const row = allOrders.find((item) => item.order_id === state.order.order_id);
    if (row) {
      row.after_sales_state = state.order.after_sales_state;
      row.shipment_status = state.order.shipment_status;
    }
    renderOrderList();
  }
}

function renderInspector(result) {
  const decision = result.decision || result || {};
  const [label, tone] = DISPOSITION[decision.disposition] || [decision.disposition || '未知', 'warn'];
  $('#inspectorEmpty').classList.add('hidden');
  $('#inspectorContent').classList.remove('hidden');
  const amount = decision.amount != null ? `¥${Number(decision.amount).toFixed(2)}` : '';
  const selfCheck = result.self_check || decision.self_check || { ok: true, issues: [] };
  const judgeMode = decision.judge_mode || 'rule_only';
  const facts = result.facts || {};
  const evidenceText = facts.evidence_required ? (facts.has_evidence ? '已提供' : '待补充') : '不适用';
  const consistency = facts.evidence_consistency || {};
  const consistencyPill = consistency.status === 'conflict' ? '<span class="pill bad">图文不一致</span>' : consistency.status === 'consistent' ? '<span class="pill ok">图文一致</span>' : consistency.status === 'uncertain' ? '<span class="pill warn">图文待核</span>' : '';
  const completeness = `<span class="pill ${facts.has_issue ? 'ok' : 'warn'}">问题要素 ${facts.has_issue ? '已获取' : '待补充'}</span><span class="pill ${facts.has_evidence || !facts.evidence_required ? 'ok' : 'warn'}">证据要素 ${evidenceText}</span>${consistencyPill}`;
  const timings = decision.timings_ms || {};
  const timingPill = timings.judge_ms ? `<span class="pill">判别 ${Math.round(timings.judge_ms)}ms</span>` : '';
  const totalPill = timings.total_ms ? `<span class="pill">总耗时 ${Math.round(timings.total_ms)}ms</span>` : '';
  const amountCheck = decision.amount_check || {};
  const amountPill = amountCheck.ok === false ? '<span class="pill bad">金额双算已修正</span>' : (amountCheck.expected != null ? '<span class="pill ok">金额双算一致</span>' : '');
  const externalRisk = decision.risk_engine || {};
  const riskPill = externalRisk.available ? `<span class="pill ${externalRisk.risk_level === 'high' ? 'bad' : externalRisk.risk_level === 'mid' ? 'warn' : 'ok'}">独立风控 ${esc(externalRisk.risk_level || 'low')}</span>` : '';
  const actionLabels = {
    AUTO_APPROVE_REFUND: '自动通过退款', AUTO_APPROVE_EXCHANGE: '自动通过换新/补发',
    REQUEST_EVIDENCE: '请求补证', ESCALATE_TO_HUMAN: '转人工', REJECT: '驳回', NO_ACTION: '不重复处理',
  };
  const actionPill = decision.action ? `<span class="pill ${decision.action === 'ESCALATE_TO_HUMAN' || decision.action === 'REJECT' ? 'bad' : decision.action === 'REQUEST_EVIDENCE' ? 'warn' : 'ok'}">${esc(actionLabels[decision.action] || decision.action)}</span>` : '';
  const policyRefs = (decision.policy_refs && decision.policy_refs.length ? decision.policy_refs : (decision.rules || []));
  const rulePills = policyRefs.map((r) => `<span class="pill">${esc(r)}</span>`).join('');
  const calc = decision.calc_trace || {};
  const calcPill = calc.status === 'CALCULATED' ? `<span class="pill ${calc.negative_difference ? 'bad' : 'ok'}">算法A ${calc.negative_difference ? '负差额' : '¥' + Number(calc.amount || 0).toFixed(2)}</span>` : '';
  const calcPanel = calc.status === 'CALCULATED' ? `
    <details class="calc-trace">
      <summary>金额计算轨迹 · ${esc(calc.policy_branch || '')}</summary>
      <div class="calc-grid">
        <span>商品原价 P_total</span><b>¥${Number((calc.P_total_cents || 0) / 100).toFixed(2)}</b>
        <span>商品实付 S_total</span><b>¥${Number((calc.S_total_cents || 0) / 100).toFixed(2)}</b>
        <span>本次退回 P_ret</span><b>¥${Number((calc.P_ret_cents || 0) / 100).toFixed(2)}</b>
        <span>保留商品 P_keep</span><b>¥${Number((calc.P_keep_cents || 0) / 100).toFixed(2)}</b>
        <span>原优惠 D</span><b>¥${Number((calc.D_cents || 0) / 100).toFixed(2)}</b>
        <span>剩余可用优惠</span><b>¥${Number((calc.applicable_discount_cents || 0) / 100).toFixed(2)}</b>
        <span>已结算基数</span><b>¥${Number((calc.prior_settled_basis_cents || 0) / 100).toFixed(2)}</b>
        <span>赠品扣减</span><b>¥${Number((calc.gift_deduction_cents || 0) / 100).toFixed(2)}</b>
        <span>运费扣减</span><b>¥${Number((calc.shipping_deduction_cents || 0) / 100).toFixed(2)}</b>
        <span>本次净退款</span><b>¥${Number(calc.amount || 0).toFixed(2)}</b>
      </div>
    </details>` : '';
  const bh = decision.buyer_history && decision.buyer_history.signals ? decision.buyer_history.signals : null;
  const bhLevel = bh ? (bh.triggered ? 'high' : (bh.return_rate >= 0.3 ? 'mid' : 'low')) : '';
  const bhBanner = bh ? `<div class="buyer-risk-line ${bhLevel}">买家风控画像：近30天 ${bh.completed_orders_count}单退${bh.returned_orders_count}单(${Math.round((bh.return_rate || 0) * 100)}%) · 仅退款${bh.valid_refund_only_cases_count}次 · 名单:${esc(bh.risk_list_status)}${bh.verified_item_swap_flag ? ' · 有调包记录' : ''}</div>` : '';
  const devIntel = decision.device_intel || (decision.spam_guard && decision.spam_guard.device_intel) || null;
  const devLevel = devIntel ? (devIntel.risk_level === 'high' ? 'high' : (devIntel.risk_level === 'mid' ? 'mid' : 'low')) : '';
  const devUsersStr = devIntel && Array.isArray(devIntel.linked_user_list) && devIntel.linked_user_list.length ? `（${devIntel.linked_user_list.join('、')}）` : '';
  const devBanner = devIntel && (devIntel.client_ip || devIntel.device_fingerprint)
    ? `<div class="buyer-risk-line ${devLevel}">终端指纹风控：IP ${esc(devIntel.client_ip || '-')}（${devIntel.ip_type === 'proxy_datacenter' ? '高危代理机房' : devIntel.ip_type === 'local_demo' ? '本地演示终端' : '普通IP'}）· 机器码 ${esc(devIntel.device_fingerprint || '-')}${devIntel.multi_account_malicious ? ` · ⚠️ 同源多号恶意警告(${devIntel.linked_accounts}账号${esc(devUsersStr)})` : (devIntel.ip_blacklisted || devIntel.device_blacklisted ? ' · 已命中黑名单' : (devIntel.linked_accounts ? ` · 已记录${devIntel.linked_accounts}账号${esc(devUsersStr)}` : ''))}</div>`
    : '';
  const ir = decision.image_reuse && decision.image_reuse.reused ? decision.image_reuse : null;
  const irBanner = ir
    ? `<div class="buyer-risk-line high">⚠️ 凭证跨单复用撞库：SHA-256(${esc(String(ir.sha256 || '').slice(0, 12))}…) 与历史订单 ${esc(ir.matched_order_id)}（${esc(ir.matched_buyer_name || ir.matched_user_id)}）完全一致，已冻结赔付</div>`
    : '';
  $('#decisionCard').innerHTML = `
    <div class="top">
      <span class="decision-tag">${esc(judgeMode === 'llm' ? 'LLM 判定' : judgeMode === 'rule_fallback' ? 'LLM 回退' : '规则判定')}</span>
      <span class="decision-title">${esc(label)}</span>
      ${amount ? `<span class="decision-amount">${esc(amount)}</span>` : ''}
    </div>
    <div class="decision-summary">${esc(decision.summary || '')}</div>
    ${bhBanner}
    ${devBanner}
    ${irBanner}
    ${decision.counterfactual ? `<div class="counterfactual">下一步：${esc(decision.counterfactual)}</div>` : ''}
    ${decision.retention ? `<div class="retention">挽单建议：${esc(decision.retention.suggestion)}</div>` : ''}
    ${(decision.state_before || decision.state_after) ? `<div class="state-change">状态变化：${esc(STATUS_LABEL[decision.state_before] || decision.state_before || 'none')} → ${esc(STATUS_LABEL[decision.state_after] || decision.state_after || 'none')}</div>` : ''}
    <div class="pill-row">${actionPill}${rulePills}${completeness}${amountPill}${riskPill}${calcPill}${timingPill}${totalPill}${selfCheck.ok ? '<span class="pill ok">自验证通过</span>' : `<span class="pill bad">自验证修正 ${selfCheck.issues.length} 项</span>`}</div>
    ${calcPanel}
  `;
  const workflow = result.workflow || [];
  $('#workflowList').innerHTML = workflow.length ? workflow.map((node) => `
    <div class="wf-node ${node.status === 'skipped' ? 'skipped' : ''}">
      <span class="type">${esc(node.type)}</span><span class="name">${esc(node.name)}</span>
      <span class="status ${node.status === 'skipped' ? 'skipped' : ''}">${node.status === 'skipped' ? '跳过' : '完成'}</span>
    </div>`).join('') : '<span class="subtle">暂无</span>';
  const refs = decision.knowledge_refs || {};
  const refItems = [
    ['平台规则', refs.platform_rules], ['商家 QA', refs.merchant_qa], ['服务策略 SOP', refs.service_sop], ['行业知识', refs.industry_knowledge], ['LLM 引用', refs.llm_cited],
  ].flatMap(([label, values]) => (values || []).map((v) => `<div class="knowledge-item">${esc(label)} · ${esc(v)}</div>`));
  const similar = (decision.similar_cases || []).map((c) => `<div class="knowledge-item">相似案例 · ${esc(c.case_id)} · ${esc(c.title || '')} → ${esc(c.outcome || '')}</div>`).join('');
  $('#knowledgeList').innerHTML = refItems.join('') + similar || '<span class="subtle">暂无</span>';
  const trace = result.trace || [];
  const tc = $('#traceCount');
  if (tc) tc.textContent = trace.length ? `共 ${trace.length} 步 · 点击展开详情` : '';
  $('#miniTrace').innerHTML = trace.length ? renderToolTimeline(trace) : '<span class="subtle">暂无</span>';
}

const TOOL_LABEL = {
  extract_facts: ['意图与事实抽取', 'LLM / 规则'],
  multimodal_check: ['多模态凭证识别', '视觉理解'],
  check_evidence_consistency: ['图文一致性核验', '证据核查'],
  list_user_orders: ['查询买家订单列表', '订单库'],
  query_order: ['查询订单与快照', '订单库'],
  query_logistics: ['查询物流签收轨迹', '物流服务'],
  query_buyer_history: ['查询30天买家风控画像', '风控账本'],
  verify_evidence: ['校验售后凭证完备性', '证据核查'],
  check_image_reuse: ['凭证图片跨单哈希查重', '防盗图库'],
  calc_refund_amount: ['算法A确定性退款重算', '计价引擎'],
  policy_gate: ['规则条款确定性判定', '规则引擎'],
  check_risk: ['独立风控引擎打分', '风控引擎'],
  device_ip_risk_check: ['IP与设备机器码风控', '终端情报'],
  spam_harassment_guard: ['平台反广告安全网关', '安全网关'],
  l1_spam_guard: ['L1平台反广告快检', '安全网关'],
  l2_l3_spam_guard: ['L2/L3深度反骚扰检测', '安全网关'],
  llm_judge: ['判别LLM复核裁决', 'LLM判别'],
  create_ticket: ['写入售后工单', 'SQLite落盘'],
  create_exchange_task: ['创建质保换新/补发任务', '履约任务'],
  approve_refund_simulation: ['登记模拟退款流水', '退款账本'],
  escalate_to_human: ['冻结自动赔付并转人工', '人工队列'],
};

const INTENT_CN = {
  quality_issue: '质量问题', no_reason: '七天无理由', refund: '退款申请',
  price_protection: '价保退差', wrong_item: '发错货', spam_ad: '广告骚扰', other: '咨询/其他',
};

function summarizeToolStep(step) {
  const t = step.tool || '';
  const r = step.result && typeof step.result === 'object' ? step.result : {};
  if (step.status === 'running') return r.status || '执行中…';
  if (r.error || r.ok === false) return `异常：${r.error || r.error_message || '调用失败'}`;
  if (t === 'extract_facts') {
    const ext = r.extractor === 'openai_compatible_tool_call' ? 'DeepSeek LLM' : '离线规则';
    const it = INTENT_CN[r.intent] || r.intent || '未知';
    return `${ext} · 意图：${it}${r.order_id ? ` · ${r.order_id}` : ''}`;
  }
  if (t === 'query_order') {
    if (r.found === false) return '未找到对应订单';
    const amt = r.paid_amount != null ? `实付 ¥${Number(r.paid_amount).toFixed(2)}` : '';
    return `${r.order_id || ''} · ${r.shipment_status || ''} ${amt}`.trim();
  }
  if (t === 'query_logistics') {
    return `${r.status || '已查询'}${r.delivered_at ? ` · 签收 ${String(r.delivered_at).slice(0, 10)}` : ''}`;
  }
  if (t === 'query_buyer_history') {
    const rate = r.return_rate != null ? `${Math.round(Number(r.return_rate) * 100)}%` : '0%';
    const trig = Array.isArray(r.triggers) && r.triggers.length ? ` · 触发风控` : ' · 正常';
    return `近30天 ${r.completed_orders_count || 0}单退${r.returned_orders_count || 0}单(${rate})${trig}`;
  }
  if (t === 'check_risk') {
    return `风险分 ${r.risk_score ?? '-'} · 等级 ${r.risk_level || 'low'}${(r.reasons || []).length ? ` · ${r.reasons[0]}` : ''}`;
  }
  if (t === 'verify_evidence') {
    return r.sufficient ? '凭证充分' : (r.provided ? '已提交待核' : '未提供凭证');
  }
  if (t === 'check_image_reuse') {
    if (r.reused) return `⚠️ 撞库！与订单 ${r.matched_order_id}（${r.matched_buyer_name || r.matched_user_id}）图片完全一致 (SHA-256: ${String(r.sha256 || '').slice(0, 10)}…)`;
    return `查重通过 · 首次上传已登记指纹 (SHA-256: ${String(r.sha256 || '').slice(0, 10)}…)`;
  }
  if (t === 'multimodal_check') {
    if (!r.has_multimodal) return '无图片/视频附件';
    return `${(r.modalities || []).join('/')} · ${(r.summary || '已识别').slice(0, 40)}`;
  }
  if (t === 'check_evidence_consistency') {
    const map = { consistent: '图文一致', conflict: '图文不一致', uncertain: '图文待复核', not_applicable: '不适用' };
    return map[r.status] || r.status || '已核查';
  }
  if (t === 'calc_refund_amount') {
    const net = r.amount != null ? `净退 ¥${Number(r.amount).toFixed(2)}` : '';
    const extra = [];
    if (r.coupon_recalculated) extra.push('满减重算');
    if (r.gift_deduction_cents) extra.push(`扣赠品¥${(r.gift_deduction_cents / 100).toFixed(2)}`);
    if (r.shipping_deduction_cents) extra.push(`扣运费¥${(r.shipping_deduction_cents / 100).toFixed(2)}`);
    return `${net}${extra.length ? `（${extra.join('、')}）` : ''}`;
  }
  if (t === 'policy_gate') {
    const refs = (r.policy_refs || []).join(', ') || '无';
    return `动作 ${r.action || '-'} · 命中 ${refs}`;
  }
  if (t === 'create_ticket') {
    return `工单 ${r.ticket_id || ''} · 状态 ${r.status || ''}${r.updated ? '（原单推进）' : r.duplicate ? '（幂等复用）' : ''}`;
  }
  if (t === 'create_exchange_task') {
    return `换新任务 ${r.ticket_id || ''} · 运费${r.shipping_payer === 'seller' ? '商家承担' : '买家承担'}`;
  }
  if (t === 'approve_refund_simulation') {
    return `模拟退款 ¥${Number(r.amount || 0).toFixed(2)}（本地落盘，不真实打款）`;
  }
  if (t === 'escalate_to_human') {
    return `工单 ${r.ticket_id || ''} 已冻结自动打款并入人工队列`;
  }
  if (t === 'device_ip_risk_check') {
    const ipTag = r.ip_type === 'proxy_datacenter' ? '高危代理机房' : (r.ip_type === 'local_demo' ? '本地演示' : '常规IP');
    const users = Array.isArray(r.linked_user_list) && r.linked_user_list.length ? `[${r.linked_user_list.join(', ')}]` : '';
    const st = r.multi_account_malicious ? `⚠️ 同源多号恶意警告(${r.linked_accounts}账号 ${users})` : ((r.ip_blacklisted || r.device_blacklisted) ? '命中黑名单' : `正常(${r.linked_accounts || 1}账号 ${users})`);
    return `IP ${r.client_ip || '-'}(${ipTag}) · 机器码 ${r.device_fingerprint || '-'} · ${st}`;
  }
  if (t === 'spam_harassment_guard' || t === 'l1_spam_guard' || t === 'l2_l3_spam_guard') {
    return (r.action === 'block' || r.action === 'block_spam' || r.gate_tier) ? `拦截骚扰广告 · ${r.reason || ''}`.slice(0, 56) : (r.action === 'warn_off_platform' ? '站外导流转人工' : '通过安全检查');
  }
  return JSON.stringify(r).slice(0, 80);
}

function toolStepTone(step) {
  if (step.status === 'running') return 'running';
  const r = step.result && typeof step.result === 'object' ? step.result : {};
  if (r.error || r.ok === false || r.reused === true || r.action === 'block' || r.action === 'block_spam' || r.status === 'conflict' || r.risk_level === 'high') return 'bad';
  if (r.action === 'ESCALATE_TO_HUMAN' || r.action === 'REQUEST_EVIDENCE' || r.action === 'REJECT' || (Array.isArray(r.triggers) && r.triggers.length) || r.status === 'uncertain') return 'warn';
  return 'ok';
}

function renderToolTimeline(steps) {
  return steps.map((step, idx) => {
    const [cnName, tag] = TOOL_LABEL[step.tool] || [step.tool || '工具调用', 'TOOL'];
    const tone = toolStepTone(step);
    const num = String(idx + 1).padStart(2, '0');
    const icon = tone === 'running' ? '<span class="live-dot"></span>' : tone === 'bad' ? '!' : tone === 'warn' ? '●' : '✓';
    const summary = summarizeToolStep(step);
    const timeStr = step.at ? String(step.at).slice(11, 19) : '';
    return `
      <details class="tool-step ${tone}">
        <summary class="tool-step-head">
          <span class="tool-step-idx">${num}</span>
          <span class="tool-step-icon ${tone}">${icon}</span>
          <div class="tool-step-main">
            <div class="tool-step-top">
              <strong class="tool-step-name">${esc(cnName)}</strong>
              <span class="tool-step-tag">${esc(tag)}</span>
              ${timeStr ? `<span class="tool-step-time">${esc(timeStr)}</span>` : ''}
            </div>
            <div class="tool-step-summary">${esc(summary)}</div>
          </div>
        </summary>
        <div class="tool-step-body">
          <div class="tool-step-code">tool: ${esc(step.tool || '')}</div>
          <pre class="tool-step-json">${esc(JSON.stringify(step.result || {}, null, 2))}</pre>
        </div>
      </details>`;
  }).join('');
}

function getClientDeviceFingerprint() {
  try {
    const cached = localStorage.getItem('aftersales_demo_dev_fp');
    if (cached) return cached;
  } catch (_) {}
  const raw = [
    navigator.userAgent || '', navigator.platform || '', navigator.language || '',
    `${screen.width}x${screen.height}x${screen.colorDepth}`,
    Intl.DateTimeFormat().resolvedOptions().timeZone || '',
  ].join('|');
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const fp = 'DEV-' + (h >>> 0).toString(16).toUpperCase().padStart(8, '0');
  try { localStorage.setItem('aftersales_demo_dev_fp', fp); } catch (_) {}
  return fp;
}

async function sendMessage() {
  if (!currentSessionId) { alert('请先在左侧选择一个订单。'); return; }
  const text = $('#messageInput').value.trim();
  if (!text && !pendingFile) { $('#chatStatus').textContent = '请输入消息或选择图片/视频。'; return; }
  const attachments = pendingFile ? [pendingFile.payload] : [];
  const client_context = {
    device_fingerprint: getClientDeviceFingerprint(),
    user_agent: navigator.userAgent || '',
  };
  const btn = $('#sendBtn');
  btn.disabled = true;
  try {
    const result = await api('/api/chat/send', { method: 'POST', body: JSON.stringify({ session_id: currentSessionId, text, attachments, client_context }) });
    $('#messageInput').value = '';
    clearPendingFile();
    $('#chatStatus').textContent = '已发送，客服正在处理…';
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    await refreshChat();
    if (!pollTimer) pollChatLoop();
  } catch (err) {
    $('#chatStatus').textContent = '发送失败：' + err.message;
  } finally {
    btn.disabled = false;
  }
}

function pollChatLoop() {
  if (pollTimer) return;
  pollTimer = setTimeout(refreshChat, 700);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function chooseFile(file) {
  if (!file) return;
  if (file.size > 12 * 1024 * 1024) { alert('图片/视频不能超过 12MB。'); return; }
  const dataUrl = await readFileAsDataUrl(file);
  pendingFile = { payload: { name: file.name, media_type: file.type || 'application/octet-stream', data_url: dataUrl }, preview: URL.createObjectURL(file), kind: file.type };
  const preview = $('#attachmentPreview');
  preview.classList.remove('hidden');
  preview.innerHTML = `${file.type.startsWith('video/') ? `<video src="${pendingFile.preview}" muted></video>` : `<img src="${pendingFile.preview}" alt="">`}<span>${esc(file.name)} · ${(file.size / 1024).toFixed(0)} KB</span><button id="clearAttachment">移除</button>`;
  $('#clearAttachment').addEventListener('click', clearPendingFile);
}

function clearPendingFile() {
  pendingFile = null;
  $('#attachmentPreview').classList.add('hidden');
  $('#attachmentPreview').innerHTML = '';
  $('#fileInput').value = '';
}

function bindEvents() {
  $('#sendBtn').addEventListener('click', sendMessage);
  document.querySelectorAll('[data-order-filter]').forEach((button) => button.addEventListener('click', () => {
    orderFilter = button.dataset.orderFilter;
    document.querySelectorAll('[data-order-filter]').forEach((el) => el.classList.toggle('active', el === button));
    renderOrderList();
  }));
  $('#closeOrderDetailBtn').addEventListener('click', () => $('#orderDetailModal').classList.add('hidden'));
  $('#detailCloseBtn').addEventListener('click', () => $('#orderDetailModal').classList.add('hidden'));
  $('#detailChatBtn').addEventListener('click', () => { $('#orderDetailModal').classList.add('hidden'); if (currentDetailOrderId) openOrder(currentDetailOrderId); });
  document.querySelectorAll('.detail-tab').forEach((tab) => tab.addEventListener('click', () => renderOrderDetailTab(tab.dataset.orderTab)));
  $('#simRunBtn').addEventListener('click', runDashboardSimulation);
  $('#messageInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendMessage(); }
  });
  $('#fileInput').addEventListener('change', (event) => chooseFile(event.target.files && event.target.files[0]));
  $('#resetBtn').addEventListener('click', async () => {
    if (!confirm('重置演示工单、订单状态和会话记录吗？')) return;
    await api('/api/reset', { method: 'POST', body: '{}' });
    currentSessionId = null; currentOrderId = null;
    clearStoredSessions();
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    $('#activeOrderPill').textContent = '未选择订单';
    $('#chatMessages').innerHTML = '<div class="chat-welcome"><div class="welcome-avatar">店</div><div class="bubble agent-bubble"><div class="bubble-label">售后客服</div><div>您好，我是河套生活小店售后助手。请先选择一个订单，然后描述您遇到的问题，我会先核实订单再给出处理方案。</div></div></div>';
    await loadOrders();
    $('#inspectorEmpty').classList.remove('hidden');
    $('#inspectorContent').classList.add('hidden');
    $('#chatStatus').textContent = '买家模拟模式';
  });
  $('#reviewBtn').addEventListener('click', openReview);
  $('#configBtn').addEventListener('click', openConfig);
  $('#closeConfigBtn').addEventListener('click', () => $('#configModal').classList.add('hidden'));
  $('#configSaveBtn').addEventListener('click', saveConfig);
  $('#configPromptName').addEventListener('change', renderConfigEditor);
  document.querySelectorAll('.config-tab').forEach((tab) => tab.addEventListener('click', () => { configKind = tab.dataset.configKind; renderConfigEditor(); }));
  $('#closeReviewBtn').addEventListener('click', () => $('#reviewModal').classList.add('hidden'));
  document.querySelectorAll('.review-tab').forEach((tab) => tab.addEventListener('click', () => renderReview(tab.dataset.review)));
  $('#promptBtn').addEventListener('click', openPrompts);
  $('#closePromptBtn').addEventListener('click', () => $('#promptModal').classList.add('hidden'));
  document.querySelectorAll('.prompt-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.prompt-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      $('#promptText').textContent = (promptData && promptData[tab.dataset.prompt]) || '';
    });
  });
}

let configData = null;
let configKind = 'service_sop';

async function openConfig() {
  if (!configData) configData = await api('/api/admin/config');
  renderConfigEditor();
  renderConfigVersions();
  $('#configModal').classList.remove('hidden');
}

function renderConfigEditor() {
  document.querySelectorAll('.config-tab').forEach((el) => el.classList.toggle('active', el.dataset.configKind === configKind));
  const promptWrap = $('#configPromptNameWrap');
  if (configKind === 'prompt') {
    promptWrap.classList.remove('hidden');
    $('#configEditor').value = configData.defaults.prompts[$('#configPromptName').value] || '';
  } else {
    promptWrap.classList.add('hidden');
    $('#configEditor').value = JSON.stringify(configData.defaults[configKind] || [], null, 2);
  }
  $('#configStatusText').textContent = '';
}

function renderConfigVersions() {
  const rows = (configData && configData.versions) || [];
  $('#configVersions').textContent = rows.length ? rows.map((v) => `${v.id} · ${v.kind}/${v.name} · v${v.version} · ${v.status}${v.gray_percent ? ' ' + v.gray_percent + '%' : ''} · ${v.created_at}`).join('\n') : '暂无保存版本，当前使用默认配置。';
}

async function saveConfig() {
  const btn = $('#configSaveBtn');
  btn.disabled = true;
  try {
    let payload;
    if (configKind === 'prompt') {
      payload = { text: $('#configEditor').value };
    } else {
      payload = JSON.parse($('#configEditor').value);
      if (!Array.isArray(payload)) throw new Error('知识/策略必须是 JSON 数组');
    }
    const result = await api('/api/admin/config', { method: 'POST', body: JSON.stringify({ kind: configKind, name: configKind === 'prompt' ? $('#configPromptName').value : 'default', payload, status: $('#configStatus').value, gray_percent: Number($('#configGray').value || 0) }) });
    configData = result.snapshot;
    renderConfigVersions();
    $('#configStatusText').textContent = `已保存 v${result.config.version} · ${result.config.status}${result.config.status === 'gray' ? ' ' + result.config.gray_percent + '%' : ''}`;
  } catch (err) {
    $('#configStatusText').textContent = '保存失败：' + err.message;
  } finally {
    btn.disabled = false;
  }
}

let reviewData = null;
let reviewTab = 'rules';

async function openReview() {
  if (!reviewData) reviewData = await api('/api/review_info');
  renderReviewMetrics();
  renderReview(reviewTab);
  $('#reviewModal').classList.remove('hidden');
}

function renderReviewMetrics() {
  const m = reviewData.metrics || {};
  const items = [
    ['单测', m.unit_tests], ['离线评测', m.offline_eval], ['模型评测', m.model_eval],
    ['基础规则', m.rules], ['赛题规则', m.policy_rules], ['验收订单', m.mock_orders],
    ['验收样例', m.acceptance_cases], ['异常分支', m.exceptions], ['案例库', m.cases], ['知识条目', m.knowledge_items],
  ];
  $('#reviewMetrics').innerHTML = items.map(([label, value]) => `<div class="metric"><b>${esc(value)}</b><span>${esc(label)}</span></div>`).join('');
}

function renderReview(tab) {
  reviewTab = tab;
  document.querySelectorAll('.review-tab').forEach((el) => el.classList.toggle('active', el.dataset.review === tab));
  const body = $('#reviewBody');
  if (tab === 'rules' || tab === 'exceptions') {
    const rows = tab === 'rules' ? reviewData.rules : reviewData.exceptions;
    body.innerHTML = `<table class="review-table"><thead><tr><th>编号</th><th>条件</th><th>结论</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.condition)}</td><td>${esc(r.conclusion)}</td></tr>`).join('')}</tbody></table>`;
  } else if (tab === 'policy') {
    const layers = (reviewData.policy_layers || []).map((layer) => `
      <div class="policy-layer">
        <div class="policy-layer-head"><span class="type">${esc(layer.id)}</span><b>${esc(layer.name)}</b><span class="subtle">${esc(layer.code)}</span></div>
        <div class="policy-layer-body"><span>输入：${esc(layer.input)}</span><span>输出：${esc(layer.output)}</span></div>
      </div>`).join('');
    const rules = (reviewData.policy_rules || []).map((r) => `
      <tr><td>${esc(r.id)}<div class="subtle">${esc(r.layer)}</div></td><td><b>${esc(r.name)}</b><div class="subtle">${esc(r.source)}</div></td><td>${esc(r.condition)}</td><td>${esc(r.conclusion)}</td></tr>`).join('');
    const cases = (reviewData.acceptance_cases || []).map((c) => `
      <div class="acceptance-row"><div><b>${esc(c.id)} · ${esc(c.name)}</b><span class="subtle">${(c.orders || []).map(esc).join(' / ')}</span></div><div>${esc(c.expect)}</div></div>`).join('');
    body.innerHTML = `<div class="policy-layers">${layers}</div>
      <h4 class="review-subtitle">赛题规则 R-01 ～ R-10</h4>
      <table class="review-table policy-table"><thead><tr><th>编号/层级</th><th>规则</th><th>条件</th><th>结论</th></tr></thead><tbody>${rules}</tbody></table>
      <h4 class="review-subtitle">验收样例</h4>
      <div class="acceptance-list">${cases}</div>`;
  } else if (tab === 'workflow') {
    body.innerHTML = `<div class="workflow-graph">${(reviewData.workflow || []).map((n, i) => `<div class="graph-node"><span class="type">${esc(n.type)}</span><span>${esc(n.name)}</span>${i < reviewData.workflow.length - 1 ? '<span class="arrow">↓</span>' : ''}</div>`).join('')}</div>`;
  } else {
    const knowledge = reviewData.knowledge || {};
    const labels = { platform_rules: '平台规则', merchant_qa: '商家 QA', service_sop: '服务策略 SOP', industry_knowledge: '行业知识' };
    body.innerHTML = `<div class="knowledge-list">${Object.entries(knowledge).map(([key, count]) => `<div class="knowledge-item">${esc(labels[key] || key)} · ${esc(count)} 条</div>`).join('')}</div><p class="modal-note">平台规则、商家 QA、行业知识会按 case 关键词检索后注入判别 LLM 的 system prompt。</p>`;
  }
}

async function openPrompts() {
  if (!promptData) {
    promptData = await api('/api/prompts');
  }
  $('#promptText').textContent = promptData.judge_system_preview || promptData.judge_system_template || '';
  $('#promptModal').classList.remove('hidden');
}

(async function init() {
  bindEvents();
  clearStoredSessions();
  await loadApiStatus();
  await loadSimulatorScenarios();
  const params = new URLSearchParams(location.search);
  const pendingScenario = params.get('scenario');
  if (pendingScenario) {
    orderFilter = 'mock';
    document.querySelectorAll('[data-order-filter]').forEach((el) => el.classList.toggle('active', el.dataset.orderFilter === 'mock'));
  }
  const orders = await loadOrders();
  if (orders && orders.length && !currentOrderId) {
    const requested = params.get('order');
    await openOrder(requested || orders[0].order_id);
  }
  if (pendingScenario) {
    const select = $('#simScenario');
    if ([...select.options].some((option) => option.value === pendingScenario)) {
      select.value = pendingScenario;
      await runDashboardSimulation();
    }
  }
  if (params.get('review')) {
    await openReview();
    renderReview(params.get('review'));
  }
})();
