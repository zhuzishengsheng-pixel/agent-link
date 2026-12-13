// 客户端：①实例列表（原有）②跨实例聚合对话（新）③每一步都有「进行中/成功/失败」可见反馈。
// 数据只走 127.0.0.1（远端经客户端自己的 SSH 本地转发）；所有文本走 textContent，防 XSS；页面隐藏时不轮询。
import { createMentionMenu, scopeCandidates } from './mentions.js';

const $ = (s) => document.querySelector(s);
const STATUS_CLASS = { online: 'ok', unknown: 'warn', registered: 'muted', offline: 'err', unreachable: 'warn', starting: 'warn', 'no-panel': 'muted', 'route-verified': 'ok', 'route-attemptable': 'warn' };
const TRANSPORT_ZH = { local: '本机', ssh: 'SSH 远端', registry: '本机联系人' };
const SOURCE_ZH = { 'mcp-register': '自注册', declared: '已声明·配置就绪' };
const GROUP = '__group__';
let data = null;
let agg = null;
let aggLoading = false;
let aggError = null;
let view = 'instances';
let chatFilter = null;      // null = 群聊；否则 = 私聊对象名
let groupScope = 'all';     // 群聊筛子：all=全部 / user=用户消息 / agent=协作流
let retryTimer = null;
let eventRefreshTimer = null;
let clientEvents = null;
let panelEvents = null;
let panelEventInstance = null;
let noticeTimer = null;
let sendBusy = false;
// 会话上下文：按联系人缓存 /api/sessions 的结果；choice 来自 client-state（后端每次现读）
let sessionCtx = null;          // { instance, ok, sessions, managementSession, selected, canCreate, createBlockedReason, error, loading }
let sessionTarget = null;       // 抽屉当前打开的联系人名
let sessionBusy = false;
let projectInstance = null;     // 项目 tab 当前实例（配置里的 name）

// @ 候选菜单：只显示当前投递 hub（#agg-target）确实存在的联系人，避免群发名单里出现该 hub 不认识的 ID。
// 只做文本插入：私聊绑定会话时发送仍走原来的 /api/sessions/send，接收人语义不变。
let mentionHub = '';
const mentionMenu = createMentionMenu({
  input: $('#agg-text'),
  items: () => {
    mentionHub = String($('#agg-target').value || '');
    return scopeCandidates((agg && agg.contacts) || [], mentionHub);
  },
  emptyText: () => chatFilter ? '这个实例里没有匹配的联系人' : '当前 hub 里没有匹配的联系人',
  optionHint: (it) => ((it.source && it.source.instances) || []).join('/'),
});
$('#agg-target').addEventListener('change', () => mentionMenu.close());

// ---- 主题：默认暗色；localStorage 持久化。主题只切 html[data-theme]，样式全部走 CSS 变量。 ----
const THEME_KEY = 'agentlink-theme';
function applyTheme(t) {
  const theme = t === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  const btn = document.getElementById('theme-toggle');
  if (btn) {
    btn.textContent = theme === 'light' ? '主题：亮色 beta' : '主题：暗色';
    btn.title = theme === 'light' ? '当前亮色 beta，点击切回暗色' : '当前暗色，点击切到亮色 beta';
  }
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* 隐私模式等写不了就只在本次生效 */ }
  return theme;
}
function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* 读不到就用默认 */ }
  applyTheme(saved || document.documentElement.dataset.theme || 'dark');
}
initTheme();

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---- 消息语义：direct=用户↔实例私聊 / group=用户群发 / agent=Agent 协作 ----
// 服务端聚合已给每条消息标注 scope 与 fromKind；这里保留同口径兜底，旧数据也不丢。
const USER_SIDE = new Set(['user', 'panel', 'client', 'console']);
const SCOPE_ZH = { direct: '私聊', group: '群发', agent: '协作' };
function isUserSide(m) { return Boolean(m) && (m.fromKind === 'user' || USER_SIDE.has(String(m.from || '').toLowerCase())); }
function isUserReach(m) { return Boolean(m) && (m.toKind === 'user' || USER_SIDE.has(String(m.to || '').toLowerCase())); }
function msgScope(m) {
  if (m && m.scope) return m.scope;
  return (isUserSide(m) || isUserReach(m)) ? 'direct' : 'agent';
}
// 私聊只认两条边：用户→该实例，或该实例→用户。Agent↔Agent 绝不进私聊。
function isPrivateMsg(m, name) {
  return msgScope(m) === 'direct' && ((isUserSide(m) && m.to === name) || (m.from === name && isUserReach(m)));
}
function scopePasses(m) {
  if (groupScope === 'agent') return msgScope(m) === 'agent';
  if (groupScope === 'user') return isUserSide(m);
  return true;
}

function humanTime(iso) {
  if (!iso) return '未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function timeAgo(iso) {
  if (!iso) return '时间未知';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return String(iso);
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + ' 分钟前';
  const h = Math.round(min / 60);
  if (h < 24) return h + ' 小时前';
  const d = Math.round(h / 24);
  if (d < 30) return d + ' 天前';
  return humanTime(iso);
}

function showNotice(text, kind = 'err', autoHideMs = 0) {
  const box = $('#notice');
  box.textContent = text;
  box.className = 'notice ' + kind;
  box.hidden = false;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  if (autoHideMs > 0) noticeTimer = setTimeout(() => { box.hidden = true; noticeTimer = null; }, autoHideMs);
}

function clearNotice() {
  $('#notice').hidden = true;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
}

function setConn(cls, text) {
  const b = $('#conn-status');
  b.className = 'badge ' + cls;
  b.textContent = text;
}

function setBusy(btn, text) {
  btn.disabled = true;
  btn.dataset.label = btn.textContent;
  btn.textContent = text;
}

function clearBusy(btn) {
  btn.disabled = false;
  if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

function sourceZh(p) { return SOURCE_ZH[p && p.source] || '来源未知'; }
function identitySourceApi() { return globalThis.AgentLinkSource || null; }

// ---------------------------------------------------------------- 实例列表

function detailLine(inst) {
  const bits = [];
  const d = inst.detail || {};
  if (inst.transport === 'registry' || inst.transport === 'no-panel') {
    bits.push('本机 hub 联系人：消息走信箱（本机 hub），无独立联络站');
    if (d.bridgePort) bits.push('bridge 端口 ' + d.bridgePort);
    if (d.version) bits.push('版本 ' + d.version);
    if (d.registryRunning === true) bits.push('观测：应用在跑');
    else if (d.registryRunning === false) bits.push('观测：应用未在跑');
    return bits.join(' · ');
  }
  if (inst.panelUrl) bits.push('实例地址 ' + inst.panelUrl);
  if (d.peerCount != null) bits.push('联系人 ' + d.peerCount);
  if (d.messageCount != null) bits.push('消息 ' + d.messageCount);
  const tc = d.treeCounts || null;
  if (tc) {
    bits.push('项目 ' + (tc.projects ?? 0));
    bits.push('轮次 ' + (tc.iterations ?? 0));
    bits.push('任务 ' + (tc.tasks ?? 0));
  } else {
    if (d.projectCount != null) bits.push('项目 ' + d.projectCount);
    if (d.taskCount != null) bits.push('任务 ' + d.taskCount);
  }
  if (d.home) bits.push('数据 ' + d.home);
  if (inst.transport === 'ssh' && inst.remote) bits.push('远端实例口 ' + inst.remote.panelPort);
  return bits.join(' · ');
}

function tunnelLine(inst) {
  if (inst.transport !== 'ssh') return null;
  const t = inst.tunnel || {};
  const bits = [];
  if (t.localPanelPort) bits.push('本机 ' + t.localPanelPort + (inst.remote && inst.remote.panelPort ? ' → 远端 ' + inst.remote.panelPort : ''));
  if (t.pid) bits.push('pid ' + t.pid);
  const stateZh = { up: '通道已连', starting: '通道连接中', down: '通道断开', error: '通道出错', unknown: '通道状态未知' };
  bits.push(stateZh[t.state] || t.state || '通道未连');
  if (t.lastError) bits.push(t.lastError);
  return 'SSH 通道：' + bits.join(' · ');
}

function renderInstances() {
  const box = $('#instances');
  box.replaceChildren();
  if (!data) {
    box.appendChild(el('div', 'loading', '正在探测实例与通道…'));
    return;
  }
  const list = data.instances || [];
  if (!list.length) {
    box.appendChild(el('div', 'empty', '还没有实例。编辑 ' + (data.configPath || 'app-instances.json') + ' 加一个（格式见 config/app-instances.example.json），然后点「刷新」。'));
    return;
  }
  for (const inst of list) {
    const isCurrent = data.current === inst.name;
    const card = el('div', 'card' + (isCurrent ? ' current' : ''));
    const head = el('div', 'card-head');
    const source = identitySourceApi();
    const machine = source ? source.machineIdentityFor(inst.name) : null;
    const contribution = source ? source.contributionView(inst.name) : null;
    // registry-only 成员没有联络站：绿/黄/灰只看路由证据（verified/attemptable），有名字不等于可送达。
    const dotCls = STATUS_CLASS[inst.status] || 'muted';
    const dot = el('span', 'dot ' + dotCls);
    head.appendChild(dot);
    head.appendChild(el('span', 'name', inst.label && inst.label !== inst.name ? inst.label : inst.name));
    head.appendChild(el('span', 'chip', inst.name));
    head.appendChild(el('span', 'chip', TRANSPORT_ZH[inst.transport] || inst.transport));
    if (inst.host) head.appendChild(el('span', 'chip host', inst.host));
    if (machine) head.appendChild(el('span', 'chip current-chip', inst.name === machine.instance ? '同一机器 · 本机实例身份' : '同一机器 · ' + machine.name + ' 树源'));
    if (isCurrent) head.appendChild(el('span', 'chip current-chip', '上次选的'));
    head.appendChild(el('span', 'status ' + dotCls, inst.statusLabel || inst.status));
    card.appendChild(head);

    if (inst.note) card.appendChild(el('div', 'note', inst.note));
    if (machine) card.appendChild(el('div', 'detail', machine.name + '=本机实例身份，' + machine.treeSource + '=同一机器的 TREE_HOME 树源；两张卡不是两个互斥项目源。'));
    if (contribution) card.appendChild(el('div', 'detail', '树贡献：' + contribution.nodes + ' 节点/' + contribution.projects + ' 项目（四字段并集）'));
    if (inst.route && !inst.route.verified && inst.route.note) card.appendChild(el('div', 'detail', '路由证据：' + inst.route.note));

    const detail = detailLine(inst);
    if (detail) card.appendChild(el('div', 'detail', detail));
    if (inst.error) card.appendChild(el('div', inst.status === 'unknown' ? 'detail' : 'error', '原因：' + inst.error));
    const tl = tunnelLine(inst);
    if (tl) card.appendChild(el('div', 'tunnel', tl));

    const actions = el('div', 'actions');
    const chat = el('button', inst.panelUrl ? 'primary' : 'action-btn', '在对话中联系');
    chat.onclick = () => { if (inst.panelUrl) doConnect(inst, chat); else switchView('chat'); };
    actions.appendChild(chat);
    if (inst.transport === 'ssh') {
      const reconnect = el('button', 'action-btn', '重连');
      reconnect.onclick = () => doTunnelRestart(inst, reconnect);
      actions.appendChild(reconnect);
    }
    const btn = el('button', 'action-btn', '刷新这个');
    btn.onclick = () => refreshInstance(inst.name, btn);
    actions.appendChild(btn);
    card.appendChild(actions);
    box.appendChild(card);
  }
}

function renderSummary() {
  const box = $('#summary');
  box.replaceChildren();
  if (!data) return;
  const total = data.instances.length;
  const online = data.instances.filter((x) => x.status === 'online' && x.panelUrl).length;
  const contacts = data.instances.filter((x) => !x.panelUrl && (x.transport === 'registry' || x.transport === 'no-panel')).length;
  const deliverable = data.instances.filter((x) => x.route && x.route.verified).length;
  box.appendChild(el('span', 'sum', '实例 ' + total));
  box.appendChild(el('span', 'sum ok', '实例可达 ' + online));
  if (deliverable) box.appendChild(el('span', 'sum ok', '经 harness 可投递 ' + deliverable));
  if (contacts) box.appendChild(el('span', 'sum', '本机联系人 ' + contacts + '（共用本机 hub）'));
    box.appendChild(el('span', 'sum', '上次选择 ' + (data.current || '无')));
  box.appendChild(el('span', 'sum', '更新 ' + humanTime(data.updatedAt)));
  const extra = [];
  if (data.registry && data.registry.found) extra.push('真源 ' + data.registry.path + (data.registry.count ? '（' + data.registry.count + ' 条登记）' : ''));
  if (data.configPath) extra.push('配置 ' + data.configPath);
  if (extra.length) box.appendChild(el('div', 'sum-line', extra.join(' · ')));
}

async function refresh(fresh = false, opts = {}) {
  const btn = $('#refresh-btn');
  if (opts.manual) { clearNotice(); setBusy(btn, '刷新中…'); }
  setConn('muted', '刷新中…');
  try {
    const source = identitySourceApi();
    const [r] = await Promise.all([
      fetch('/api/instances' + (fresh ? '?fresh=1' : '')).then((x) => x.json()),
      source ? source.loadIdentitySource() : Promise.resolve(),
    ]);
    if (!r || !r.ok) throw new Error((r && r.error && r.error.message) || '接口返回异常');
    data = r;
    setConn('ok', '在线');
    renderSummary();
    renderInstances();
    if (view === 'project') renderProjectBar();
    $('#hint').textContent = '远端实例的所有流量只走 127.0.0.1 的 SSH 本地转发，不做公网暴露。新增实例：编辑 ' + (r.configPath || 'app-instances.json') + ' 后点「刷新」。';
    if (opts.manual) {
      const panelOnline = r.instances.filter((x) => x.status === 'online' && x.panelUrl).length;
      const deliverable = r.instances.filter((x) => x.route && x.route.verified).length;
      showNotice('已刷新：' + r.instances.length + ' 个实例，实例可达 ' + panelOnline + (deliverable ? '，经 harness 可投递 ' + deliverable : '') + (r.instances.length ? '' : '（还没有实例，先编辑配置）'), 'ok', 5000);
    }
    scheduleRetry();
    connectClientEvents();
    connectPanelEvents();
    updateUnread();
    if (view === 'chat' && !aggLoading) loadAggregate(false);
  } catch (e) {
    setConn('err', '刷新失败');
    showNotice('实例列表读取失败：' + String((e && e.message) || e) + ' · 下一步：确认客户端服务在跑（node service.mjs status）；远端实例检查 SSH 通道', 'err');
  } finally {
    if (opts.manual) clearBusy(btn);
  }
}

// 只重探一个实例；其余实例直接吃上一轮结果，避免点一个卡片把全部 SSH/HTTP 探测重跑一遍。
async function refreshInstance(name, btn) {
  clearNotice();
  setBusy(btn, '刷新中…');
  try {
    const r = await fetch('/api/instances?fresh=1&only=' + encodeURIComponent(name)).then((x) => x.json());
    if (!r || !r.ok) throw new Error((r && r.error && r.error.message) || '接口返回异常');
    data = r;
    setConn('ok', '在线');
    renderSummary();
    renderInstances();
    if (view === 'project') renderProjectBar();
    const inst = (r.instances || []).find((x) => x.name === name);
    showNotice('已刷新 ' + name + '：' + ((inst && (inst.statusLabel || inst.status)) || '未知'), 'ok', 4000);
  } catch (e) {
    showNotice('刷新 ' + name + ' 失败：' + String((e && e.message) || e) + ' · 下一步：确认客户端服务在跑', 'err');
  } finally {
    clearBusy(btn);
  }
}

// 只有「连接中」或 ssh 通道刚起时才短间隔补一次；其余靠页面可见时 30s 轻量刷新。
function scheduleRetry() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  if (!data) return;
  const pending = data.instances.some((x) => x.status === 'starting') || data.instances.some((x) => x.transport === 'ssh' && x.tunnel && x.tunnel.state === 'starting');
  if (!pending) return;
  retryTimer = setTimeout(() => { retryTimer = null; if (document.visibilityState === 'visible') refresh(); }, 1500);
}

// 事件驱动刷新：本地 client-events 与所选 local 联络站的 SSE 都只发变化信号。
// 250ms 合并多事件；不把 SSE 事件内容当业务数据，也不产生任何 Agent 消息。
function scheduleEventRefresh(kind) {
  if (document.visibilityState !== 'visible') return;
  if (eventRefreshTimer) return;
  eventRefreshTimer = setTimeout(() => {
    eventRefreshTimer = null;
    if (document.visibilityState === 'visible') refresh(false, { event: kind });
  }, 250);
}

function connectClientEvents() {
  if (clientEvents || typeof EventSource === 'undefined') return;
  try {
    clientEvents = new EventSource('/api/client-events');
    clientEvents.addEventListener('changed', () => scheduleEventRefresh('client'));
    clientEvents.addEventListener('ready', () => { /* 初始 refresh 已覆盖，不重复拉 */ });
    clientEvents.onerror = () => { /* EventSource 自己按 retry 重连；不新增第二条 */ };
  } catch { clientEvents = null; }
}

function connectPanelEvents() {
  if (!data || typeof EventSource === 'undefined') return;
  const inst = (data.instances || []).find((x) => x.name === data.current);
  const name = inst && inst.transport !== 'ssh' && inst.name ? inst.name : null;
  if (!name) {
    if (panelEvents) { try { panelEvents.close(); } catch { /* ignore */ } panelEvents = null; panelEventInstance = null; }
    return;
  }
  if (panelEvents && panelEventInstance === name) return;
  if (panelEvents) { try { panelEvents.close(); } catch { /* ignore */ } }
  panelEventInstance = name;
  try {
    panelEvents = new EventSource('/api/events?panel=' + encodeURIComponent(name));
    panelEvents.addEventListener('index', () => scheduleEventRefresh('panel'));
    panelEvents.onerror = () => { /* EventSource 自己重连；跨机不支持时不会新建轮询 */ };
  } catch { panelEvents = null; panelEventInstance = null; }
}

function closeEventStreams() {
  if (eventRefreshTimer) { clearTimeout(eventRefreshTimer); eventRefreshTimer = null; }
  if (clientEvents) { try { clientEvents.close(); } catch { /* ignore */ } clientEvents = null; }
  if (panelEvents) { try { panelEvents.close(); } catch { /* ignore */ } panelEvents = null; panelEventInstance = null; }
}

async function doConnect(inst, btn) {
  clearNotice();
  setBusy(btn, '打开中…');
  try {
    const r = await fetch('/api/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: inst.name }),
    }).then((x) => x.json());
    if (r && r.ok && r.panelUrl) {
      await refresh(true);
      switchView('chat');
      return;
    }
    const e = (r && r.error) || {};
    showNotice('打不开 ' + inst.name + '：' + (e.message || '未知原因') + (e.next ? ' · 下一步：' + e.next : ''), 'err');
    await refresh(true);
  } catch (e) {
    showNotice('连接失败：' + String((e && e.message) || e) + ' · 下一步：确认客户端服务在跑', 'err');
  } finally {
    clearBusy(btn);
  }
}

async function doTunnelRestart(inst, btn) {
  clearNotice();
  setBusy(btn, '重连中…');
  try {
    const r = await fetch('/api/tunnel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: inst.name, action: 'restart' }),
    }).then((x) => x.json());
    if (r && !r.ok) showNotice('重连失败：' + ((r.error && r.error.message) || r.reason || '未知原因') + ' · 下一步：检查 ssh 免密与远端 agent-link 是否在跑', 'err');
    else showNotice('通道已重连：' + inst.name, 'ok', 4000);
    await refresh(true);
  } catch (e) {
    showNotice('重连失败：' + String((e && e.message) || e) + ' · 下一步：检查 ssh 免密与网络', 'err');
  } finally {
    clearBusy(btn);
  }
}

// ---------------------------------------------------------------- 跨实例聚合

function aggregateRecipient() { return chatFilter || GROUP; }

async function loadAggregate(manual = false) {
  if (aggLoading) return;
  aggLoading = true;
  aggError = null;
  renderAggregate();
  try {
    const r = await fetch('/api/aggregate?limit=200').then((x) => x.json());
    if (!r || !r.ok) throw new Error((r && r.error && r.error.message) || '聚合接口返回异常');
    agg = r;
    if (manual) {
      showNotice('聚合完成：' + r.totals.instances + ' 个实例（可达 ' + r.totals.reachable + '）· ' + r.totals.contacts + ' 位联系人 · ' + r.totals.messages + ' 条消息', 'ok', 5000);
    }
  } catch (e) {
    aggError = String((e && e.message) || e);
    showNotice('聚合失败：' + aggError + ' · 下一步：确认客户端服务在跑（node service.mjs status），再点「刷新」', 'err');
  } finally {
    aggLoading = false;
    renderAggregate();
  }
}

function renderAggregate() {
  const statusBox = $('#agg-status');
  const instBox = $('#agg-instances');
  statusBox.replaceChildren();
  instBox.replaceChildren();

  if (aggLoading) statusBox.appendChild(el('span', 'sum', '正在聚合各实例…'));
  else if (aggError) {
    const b = el('button', 'action-btn', '重试聚合');
    b.onclick = () => loadAggregate(true);
    statusBox.appendChild(el('span', 'sum err', '聚合失败：' + aggError));
    statusBox.appendChild(b);
  } else if (agg) {
    const t = agg.totals || {};
    statusBox.appendChild(el('span', 'sum ok', '实例可达 ' + (t.reachable ?? 0) + '/' + (t.instances ?? 0)));
    statusBox.appendChild(el('span', 'sum', '联系人 ' + (t.contacts ?? agg.contacts.length)));
    const sc = t.scopes || {};
    statusBox.appendChild(el('span', 'sum', '消息 ' + (t.messages ?? agg.messages.length)
      + '（私聊 ' + (sc.direct ?? 0) + ' · 群发 ' + (sc.group ?? 0) + ' · 协作 ' + (sc.agent ?? 0) + '）'));
    statusBox.appendChild(el('span', 'sum', '默认投递 ' + (agg.defaultInstance || '无')));
    statusBox.appendChild(el('span', 'sum', '聚合于 ' + humanTime(agg.updatedAt)));
    const reb = el('button', 'action-btn', '刷新聚合');
    reb.onclick = () => loadAggregate(true);
    statusBox.appendChild(reb);
  } else {
    statusBox.appendChild(el('span', 'sum', '还没有聚合数据'));
  }

  // 逐实例状态：可达/不可达都显式列出来；不可达给原因与下一步。
  if (agg) {
    for (const r of agg.instances) {
      // 三种状态分开：能读消息（可达）> 只能投递（harness 已验证）> 有通道未证实；只有都用不了才打红条。
      const okRow = Boolean(r.reachable || r.deliverable);
      const warnRow = !okRow && Boolean(r.attemptable);
      const row = el('div', 'agg-instance ' + (okRow ? '' : (warnRow ? 'warn' : 'bad')));
      row.appendChild(el('span', 'dot ' + (okRow ? 'ok' : (warnRow ? 'warn' : 'err'))));
      row.appendChild(el('span', 'agg-instance-name', r.label + '（' + r.name + '）'));
      row.appendChild(el('span', 'agg-instance-status', r.statusLabel || r.status));
      if (r.reachable) {
        row.appendChild(el('span', 'agg-instance-detail', '联系人 ' + r.peerCount + ' · 消息 ' + r.messageCount));
      } else if (r.deliverable) {
        row.appendChild(el('span', 'agg-instance-detail', '经 harness ' + ((r.route && r.route.harness) || '?') + ' 可投递（无消息聚合）'));
      } else if (warnRow) {
        row.appendChild(el('span', 'agg-instance-detail warn', '有通道·待证实' + (r.route && r.route.note ? '：' + r.route.note : '')));
      } else {
        const reason = r.error ? r.error.message : '不可达';
        const next = r.error && r.error.next ? ' · 下一步：' + r.error.next : '';
        row.appendChild(el('span', 'agg-instance-detail err', reason + next));
      }
      instBox.appendChild(row);
    }
    const reach = agg.instances.filter((r) => r.reachable).length;
    $('#agg-instances-summary').textContent = '实例通道详情 · 可达 ' + reach + '/' + agg.instances.length + '（点开看每个实例的管道与原因）';
  }

  // 联系人（并集）
  const box = $('#agg-contacts');
  box.replaceChildren();
  const groupItem = el('div', 'agg-contact' + (chatFilter ? '' : ' active'));
  groupItem.appendChild(el('span', 'dot ok'));
  const gInfo = el('div');
  gInfo.appendChild(el('div', 'cname', '群聊'));
  gInfo.appendChild(el('div', 'cstate', '全部往来（含 Agent 协作流）'));
  groupItem.appendChild(gInfo);
  groupItem.onclick = () => { chatFilter = null; renderAggregate(); };
  box.appendChild(groupItem);

  const contacts = (agg && agg.contacts) || [];
  if (agg && !contacts.length) {
    box.appendChild(el('div', 'empty', '聚合到的联系人仍是空的：各实例 registry 里还没有自注册，也没有声明。点「刷新聚合」补声明后再看。'));
  }
  for (const c of contacts) {
    const item = el('div', 'agg-contact' + (chatFilter === c.name ? ' active' : ''));
    item.appendChild(el('span', 'dot ' + (c.online ? 'ok' : (c.source === 'declared' ? 'declared' : 'muted'))));
    const info = el('div');
    info.appendChild(el('div', 'cname', c.displayName || c.name));
    const bits = [c.kind || 'agent', sourceZh(c)];
    if (c.instances && c.instances.length) bits.push('实例 ' + c.instances.join('/'));
    info.appendChild(el('div', 'cstate', bits.join(' · ')));
    item.appendChild(info);
    item.title = c.name + (c.capabilities && c.capabilities.length ? ' · ' + c.capabilities.join('/') : '')
      + (c.notes && c.notes.length ? ' · ' + c.notes.join(' · ') : '');
    item.onclick = () => { chatFilter = c.name; renderAggregate(); ensureSessions(c.name); markUserRead(c.name); };
    box.appendChild(item);
  }

  // 时间线
  renderChatHeader();
  $('#agg-text').placeholder = chatFilter ? sessionSendLabel() : '发群聊消息，@名字 只发给该实例里被 @ 的人';
  renderScopeFilter();
  const msgBox = $('#agg-messages');
  msgBox.replaceChildren();
  const all = (agg && agg.messages) || [];
  const msgs = chatFilter
    ? all.filter((m) => isPrivateMsg(m, chatFilter))   // 私聊：只留用户 ↔ 该实例，Agent 协作流绝不混入
    : all.filter(scopePasses);
  if (!msgs.length) {
    msgBox.appendChild(el('div', 'empty', agg
      ? (chatFilter
        ? '和 ' + chatFilter + ' 还没有用户私聊消息。Agent 与其他实例之间的协作消息只在「群聊」里显示。'
        : (groupScope === 'agent' ? '还没有 Agent 协作消息。' : groupScope === 'user' ? '还没有用户发出的消息。' : '还没有消息：各实例 mailbox 里没有往来。'))
      : '正在读取各实例消息…'));
  }
  for (const m of msgs.slice(-150)) {
    const mine = isUserSide(m);
    const isSession = m.channel === 'qoder-session';
    const scope = msgScope(m);
    const b = el('div', 'bubble ' + (mine || isSession ? 'out' : 'in') + (isSession ? ' session' : '') + ' scope-' + scope);
    const meta = el('div', 'meta');
    meta.appendChild(el('span', 'bubble-from', mine ? '用户' : (m.from || '?')));
    meta.appendChild(el('span', 'bubble-scope scope-' + scope, SCOPE_ZH[scope] || scope));
    if (isSession) meta.appendChild(el('span', 'bubble-chan', ' 会话直投 '));
    if (isSession && (m.sessionTitle || m.sessionId)) meta.appendChild(el('span', 'bubble-session', '「' + (m.sessionTitle || m.sessionId) + '」'));
    meta.appendChild(document.createTextNode(' → ' + (isUserReach(m) ? '用户' : (m.to || '?')) + ' · ' + (m.instanceLabel || m.instance || '?') + ' · ' + humanTime(m.at)));
    b.appendChild(meta);
    b.appendChild(document.createTextNode(m.text || ''));
    msgBox.appendChild(b);
  }
  msgBox.scrollTop = msgBox.scrollHeight;
  renderSendControls();
}

// 群聊的 scope 筛选条（app.js 自建节点，不改 index.html）：全部 / 用户消息 / 协作流。
function renderScopeFilter() {
  let bar = document.getElementById('agg-scope-filter');
  if (!bar) {
    bar = el('div', 'agg-scope-filter');
    bar.id = 'agg-scope-filter';
    const anchor = $('#agg-messages');
    anchor.parentNode.insertBefore(bar, anchor);
  }
  bar.replaceChildren();
  bar.hidden = Boolean(chatFilter);
  if (chatFilter) return;
  const hint = el('span', 'scope-filter-hint', '群聊显示全部往来；私聊只看「用户 ⇄ 实例」');
  bar.appendChild(hint);
  const defs = [['all', '全部'], ['user', '用户消息'], ['agent', '协作流']];
  for (const [key, label] of defs) {
    const b = el('button', 'scope-filter-btn' + (groupScope === key ? ' active' : ''), label);
    b.type = 'button';
    b.onclick = () => { groupScope = key; renderAggregate(); };
    bar.appendChild(b);
  }
}

// ---------------------------------------------------------------- 会话（联系人内部）

function findContact(name) {
  return ((agg && agg.contacts) || []).find((c) => c.name === name) || null;
}

function currentSessionCtx() {
  return sessionCtx && sessionCtx.instance === chatFilter ? sessionCtx : null;
}

function ctxSelected() {
  const c = currentSessionCtx();
  if (!c || !c.selected) return null;
  return c.sessions.find((s) => s.id === c.selected) || { id: c.selected, title: null };
}

function sessionSendLabel() {
  const s = ctxSelected();
  return s ? '发到 ' + chatFilter + ' 的会话「' + (s.title || s.id) + '」，回车发送' : '发消息给 ' + chatFilter + '（经实例信箱）';
}

function renderChatHeader() {
  const title = $('#agg-title');
  const chip = $('#agg-session-chip');
  const sub = $('#agg-subtitle');
  const btn = $('#agg-session-btn');
  chip.className = 'session-chip';
  if (!chatFilter) {
    title.textContent = '群聊 · 所有实例合并';
    chip.textContent = '群聊不绑定会话';
    sub.textContent = '私聊 = 用户 ⇄ 该实例；群聊含全部往来与 Agent 协作流（下方筛选条可切换）';
    btn.hidden = true;
    return;
  }
  const c = findContact(chatFilter);
  title.textContent = '私聊 · ' + (c && c.displayName ? c.displayName : chatFilter);
  btn.hidden = false;
  const ctx = currentSessionCtx();
  if (!ctx || ctx.loading) {
    chip.textContent = '会话加载中…';
    sub.textContent = '实例 ' + chatFilter + ' · 正在读它的会话目录';
    return;
  }
  if (!ctx.ok) {
    chip.textContent = '会话不可用';
    chip.className = 'session-chip';
    sub.textContent = (ctx.error && ctx.error.message) || '读不到这个实例的会话';
    return;
  }
  const s = ctxSelected();
  const isMgmt = Boolean(s && ctx.managementSession && s.id === ctx.managementSession);
  if (s) {
    chip.textContent = (isMgmt ? '管理会话 · ' : '会话 · ') + (s.title || s.id);
    chip.classList.add(isMgmt ? 'management' : 'bound');
  } else {
    chip.textContent = '未绑定会话（走信箱）';
  }
  const total = ctx.sessions.length;
  sub.textContent = '实例 ' + chatFilter + ' · ' + (ctx.appInstall || ctx.kind || '未知应用') + ' · ' + total + ' 个会话'
    + (isMgmt ? ' · 当前是管理会话' : '')
    + (chatFilter === 'workbuddy' ? ' · WorkBuddy 单活会话·统一信箱：打开任一活会话即读全部排队消息，无需逐会话激活' : '');
}

async function loadSessions(name, manual = false, includeArchived = null) {
  if (!name) return;
  const inc = includeArchived == null ? Boolean($('#session-archived').checked) : includeArchived;
  const prev = sessionCtx && sessionCtx.instance === name ? sessionCtx : null;
  sessionCtx = { instance: name, loading: true, sessions: (prev && prev.sessions) || [], ok: Boolean(prev && prev.ok), managementSession: prev ? prev.managementSession : null, selected: prev ? prev.selected : null };
  if (name === chatFilter) renderChatHeader();
  if (sessionTarget === name) renderSessionOverlay();
  try {
    const r = await fetch('/api/sessions?instance=' + encodeURIComponent(name) + (inc ? '&includeArchived=1' : '')).then((x) => x.json());
    if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '会话接口返回异常');
    sessionCtx = {
      instance: name, loading: false, ok: true,
      sessions: Array.isArray(r.sessions) ? r.sessions : [],
      managementSession: r.managementSession || null,
      selected: r.selected || null,
      canCreate: Boolean(r.canCreate),
      createBlockedReason: r.createBlockedReason || null,
      appInstall: r.appInstall || null, kind: r.kind || null,
      via: r.via || null,
    };
    if (manual) showNotice('已读取 ' + name + ' 的 ' + sessionCtx.sessions.length + ' 个会话', 'ok', 3500);
  } catch (e) {
    sessionCtx = { ...(sessionCtx || {}), instance: name, loading: false, ok: false, error: { message: String((e && e.message) || e), next: '确认该实例在跑、且它的会话库可读（本机 registry peer 直接读宿主库）' } };
  }
  if (name === chatFilter) renderChatHeader();
  if (sessionTarget === name) renderSessionOverlay();
}

function ensureSessions(name) {
  if (!name) return;
  if (sessionCtx && sessionCtx.instance === name && (sessionCtx.loading || sessionCtx.ok)) return;
  loadSessions(name);
}

function openSessionOverlay() {
  if (!chatFilter) {
    showNotice('先在左边选一个联系人（私聊），再选它里面的会话', 'err', 4000);
    return;
  }
  sessionTarget = chatFilter;
  $('#session-overlay').hidden = false;
  $('#session-search').value = '';
  renderSessionOverlay();
  loadSessions(chatFilter);
  setTimeout(() => { try { $('#session-search').focus(); } catch { /* 忽略 */ } }, 30);
}

function closeSessionOverlay() {
  $('#session-overlay').hidden = true;
  sessionTarget = null;
}

function sessionMatches(s, q) {
  if (!q) return true;
  const t = (s.title || '') + ' ' + (s.id || '') + ' ' + (s.cwd || '');
  return t.toLowerCase().includes(q.toLowerCase());
}

function renderSessionOverlay() {
  const name = sessionTarget;
  if (!name) return;
  const listBox = $('#session-list');
  const errBox = $('#session-error');
  const foot = $('#session-foot-note');
  listBox.replaceChildren();
  errBox.hidden = true;
  foot.textContent = '';
  $('#session-drawer-title').textContent = '选择会话 · ' + name;
  const ctx = sessionCtx && sessionCtx.instance === name ? sessionCtx : null;
  $('#session-drawer-sub').textContent = ctx && ctx.ok
    ? [ctx.appInstall || ctx.kind, ctx.sessions.length + ' 个会话', ctx.selected ? '已选 ' + (ctx.sessions.find((s) => s.id === ctx.selected) || {}).title : '当前未绑定']
      .filter(Boolean).join(' · ')
      + (name === 'workbuddy' ? ' · 单活会话：仅「活」那条可直投，其余进统一信箱' : '')
    : '读这个实例的会话目录';
  if (!ctx || ctx.loading) {
    listBox.appendChild(el('div', 'empty', '正在读取会话…'));
    return;
  }
  if (!ctx.ok) {
    errBox.hidden = false;
    errBox.textContent = ((ctx.error && ctx.error.message) || '读不到会话') + (ctx.error && ctx.error.next ? ' · 下一步：' + ctx.error.next : '');
    listBox.appendChild(el('div', 'empty', '会话不可用。可以点「刷新」重试；或先让该实例自注册/确认它的应用会话库存在。'));
    return;
  }
  const q = $('#session-search').value.trim();
  const sessions = ctx.sessions.filter((s) => sessionMatches(s, q));
  if (!sessions.length) {
    listBox.appendChild(el('div', 'empty', q ? '没有标题/ID 匹配「' + q + '」的会话。' : '这个实例还没有会话。'));
    return;
  }
  for (const s of sessions) {
    const row = el('div', 'session-row' + (ctx.selected === s.id ? ' active' : ''));
    const main = el('div', 's-main');
    const title = el('div', 's-title', s.title || '(无标题)');
    title.title = (s.title || '') + '\n' + s.id;
    main.appendChild(title);
    const meta = el('div', 's-meta');
    meta.appendChild(el('span', null, '更新 ' + timeAgo(s.updatedAt)));
    if (s.kind) meta.appendChild(el('span', null, s.kind));
    meta.appendChild(el('span', 's-id', String(s.id).slice(0, 8)));
    main.appendChild(meta);
    row.appendChild(main);
    if (s.isManagement || (ctx.managementSession && s.id === ctx.managementSession)) row.appendChild(el('span', 's-badge', '管理会话'));
    if (s.archived) row.appendChild(el('span', 's-badge arch', '归档'));
    if (name === 'workbuddy') {
      if (ctx.liveSessionId && ctx.liveSessionId === s.id) row.appendChild(el('span', 's-badge live', '活·可直投'));
      else row.appendChild(el('span', 's-badge cold', '冷·进统一信箱'));
    }
    if (ctx.selected === s.id) row.appendChild(el('span', 's-badge', '✓ 已选'));
    row.onclick = () => selectSession(name, s.id);
    listBox.appendChild(row);
  }
  foot.textContent = ctx.canCreate
    ? '你可以直接新建一个管理会话。'
    : (ctx.createBlockedReason || '该实例暂不支持远程新建会话；可以先把一个现有会话指定为管理会话。');
}

async function selectSession(name, sessionId) {
  if (sessionBusy) return;
  sessionBusy = true;
  try {
    const r = await fetch('/api/sessions/select', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instance: name, sessionId }),
    }).then((x) => x.json());
    if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '选择失败');
    if (sessionCtx && sessionCtx.instance === name) {
      sessionCtx.selected = sessionId;
      sessionCtx.sessions = sessionCtx.sessions.map((s) => ({ ...s, isManagement: Boolean(sessionCtx.managementSession === s.id) }));
    }
    const t = sessionId ? ((sessionCtx && sessionCtx.sessions.find((s) => s.id === sessionId) || {}).title || sessionId) : '（已解除绑定，走信箱）';
    showNotice(sessionId ? '已绑定会话：' + t + ' · 之后的私聊消息直投这个会话' : '已解除会话绑定：' + name + ' 的私聊改走实例信箱', 'ok', 5000);
    renderChatHeader();
    renderAggregate();
    closeSessionOverlay();
  } catch (e) {
    showNotice('绑定会话失败：' + String((e && e.message) || e) + ' · 下一步：确认实例在跑、会话仍存在', 'err');
  } finally {
    sessionBusy = false;
  }
}

async function markManagement() {
  const ctx = currentSessionCtx();
  const selected = ctx && ctx.selected;
  if (!selected) {
    showNotice('先点一行会话选中它，再设为管理会话', 'err', 4000);
    return;
  }
  if (sessionBusy) return;
  sessionBusy = true;
  try {
    const r = await fetch('/api/sessions/management', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instance: ctx.instance, sessionId: selected }),
    }).then((x) => x.json());
    if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '登记失败');
    showNotice('已登记管理会话：' + (r.managementSessionTitle || selected) + '（只改登记；桥实际投递用的管理会话在它自己的配置里，见提示）', 'ok', 7000);
    await loadSessions(ctx.instance, false);
  } catch (e) {
    showNotice('登记管理会话失败：' + String((e && e.message) || e), 'err');
  } finally {
    sessionBusy = false;
  }
}

async function createManagementSession() {
  const ctx = currentSessionCtx();
  if (!ctx) { showNotice('先打开某个联系人的会话列表', 'err', 4000); return; }
  try {
    const r = await fetch('/api/sessions/create', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instance: ctx.instance, title: '管理会话' }),
    }).then((x) => x.json());
    const msg = (r && r.error && r.error.message) || '该实例不支持远程新建会话';
    const next = (r && r.error && r.error.next) || '';
    $('#session-foot-note').textContent = '新建被拒绝：' + msg + (next ? ' · ' + next : '');
    showNotice('新建管理会话没有执行：' + msg + (next ? ' · 下一步：' + next : ''), 'err');
  } catch (e) {
    showNotice('新建请求失败：' + String((e && e.message) || e), 'err');
  }
}

function renderSendControls() {
  const sel = $('#agg-target');
  const prev = sel.value;
  sel.replaceChildren();
  if (!agg) {
    sel.appendChild(el('option', null, '没有可用实例'));
    sel.disabled = true;
  } else {
    const sess = chatFilter ? ctxSelected() : null;
    sel.disabled = Boolean(sendBusy || sess);
    sel.title = sess ? '已绑定会话「' + (sess.title || sess.id) + '」：消息直投这个会话，不经 hub' : '群聊投递到哪个 hub（只列配置里的实例）';
    for (const r of agg.instances) {
      const o = el('option', null, r.label + '（' + r.statusLabel + '）');
      o.value = r.name;
      if (!r.reachable) o.disabled = true;
      if (r.name === prev) o.selected = true;
      sel.appendChild(o);
    }
    const chosen = sel.selectedOptions && sel.selectedOptions[0];
    if (!chosen || chosen.disabled) {
      const firstOk = agg.instances.find((r) => r.reachable);
      const target = (agg.defaultInstance && agg.instances.find((r) => r.name === agg.defaultInstance && r.reachable))
        ? agg.defaultInstance
        : (firstOk && firstOk.name);
      if (target) sel.value = target;
    }
  }
  const btn = $('#agg-send-btn');
  const anyReachable = Boolean(agg && agg.instances.some((r) => r.reachable));
  btn.disabled = Boolean(sendBusy || aggLoading || !anyReachable);
  if (!sendBusy && btn.dataset.label) btn.textContent = btn.dataset.label;
  $('#agg-text').disabled = Boolean(sendBusy || !anyReachable);
  if (mentionHub !== sel.value || $('#agg-text').disabled) mentionMenu.close();   // 换 hub 或输入框被禁 ⇒ 旧候选作废
}

$('#agg-send-form').onsubmit = async (e) => {
  e.preventDefault();
  mentionMenu.close();
  const textEl = $('#agg-text');
  const btn = $('#agg-send-btn');
  const sel = $('#agg-target');
  const text = textEl.value.trim();
  if (!text) { showNotice('消息是空的：先输入内容再发送', 'err', 4000); return; }
  const instance = sel.value;
  if (!instance) { showNotice('没有可投递的实例：先在实例页刷新，或在 app-instances.json 里加实例', 'err'); return; }
  const to = aggregateRecipient();
  clearNotice();
  sendBusy = true;
  setBusy(btn, '发送中…');
  renderSendControls();
  try {
    const sctx = currentSessionCtx();
    const sess = to !== GROUP && sctx && sctx.ok && sctx.selected
      ? sctx.sessions.find((s) => s.id === sctx.selected)
      : null;
    const endpoint = sess ? '/api/sessions/send' : '/api/send';
    const payload = sess
      ? { instance: to, sessionId: sess.id, text }
      : { instance, to, text };
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((x) => x.json());
    if (r && r.ok) {
      if (sess) {
        if (r.queued) {
          showNotice('已存信箱排队：' + to + ' 的会话「' + (sess.title || sess.id) + '」当前未激活，打开该会话后自动送达，无需重发', 'warn', 9000);
        } else {
          showNotice('已送进 ' + to + ' 的会话「' + (sess.title || sess.id) + '」' + (r.delivered === false ? '（已去重/未新投）' : '')
            + (r.auditRef ? ' · 审计 #' + r.auditRef.seq + ' L' + r.tier : ''), 'ok', 6000);
        }
      } else if (r.queued) {
        showNotice('已存信箱排队：' + instance + ' 当前无活会话，打开会话后自动送达，无需重发', 'warn', 9000);
      } else {
        const n = r.count != null ? r.count : (r.results ? r.results.filter((x) => x.ok).length : 1);
        showNotice('已投递到 ' + instance + (to === GROUP ? '（群聊）' : ' → ' + to) + '：' + n + ' 位收件人'
          + (r.auditRef ? ' · 审计 #' + r.auditRef.seq + ' L' + r.tier : ''), 'ok', 6000);
      }
      textEl.value = '';
      mentionMenu.close();
      // 自己发出的私聊/会话消息不该再顶未读角标：把该实例的用户游标推进到这里。
      if (to !== GROUP) markUserRead(to);
    } else {
      const msg = (r && r.error && r.error.message) || (r && r.pending && '动作需要授权，已挂起') || '未知错误';
      const next = (r && r.error && r.error.next) || '看实例状态与联络站日志后重试';
      showNotice('发送失败：' + msg + ' · 下一步：' + next + (sess ? '（这条走会话直投；若桥不在，可在会话抽屉里选「不绑定」改走信箱）' : ''), 'err');
    }
  } catch (err) {
    showNotice('发送失败：' + String((err && err.message) || err) + ' · 下一步：确认客户端服务在跑', 'err');
  } finally {
    sendBusy = false;
    clearBusy(btn);
    await loadAggregate(false);
  }
};

// ---------------------------------------------------------------- 视图切换 / 生命周期

function switchView(v) {
  view = v;
  for (const b of document.querySelectorAll('.tab-btn')) b.classList.toggle('active', b.dataset.view === v);
  $('#instances-view').hidden = v !== 'instances';
  $('#chat-view').hidden = v !== 'chat';
  $('#project-view').hidden = v !== 'project';
  if ($('#approvals-view')) $('#approvals-view').hidden = v !== 'approvals';
  $('#back-btn').hidden = (v === 'instances' || v === 'chat' || v === 'approvals');
  try { history.replaceState(null, '', '#' + v); } catch { /* file:// 等不支持就忽略 */ }
  if (v === 'approvals') renderApprovals();
  if (v === 'chat') {
    renderAggregate();
    if (!agg && !aggLoading && !aggError) loadAggregate(false);
  }
  if (v === 'project') renderProjectBar();
}

// ---------------------------------------------------------------- 项目（生命之树）

function renderProjectBar() {
  const sel = $('#project-target');
  const prev = projectInstance || sel.value;
  sel.replaceChildren();
  const list = ((data && data.instances) || []).filter((x) => x.panelUrl);
  // 「全部实例」聚合视图始终可选：第一次进来就看到所有实例的项目，而不是只看本机。
  const allOpt = el('option', null, '全部实例（聚合）');
  allOpt.value = '__all__';
  sel.appendChild(allOpt);
  sel.disabled = false;
  if (!list.length) {
    sel.value = '__all__';
    $('#project-hint').textContent = '没有单实例可达；聚合视图会标出各实例状态（实例页刷新后重试）';
    if (projectInstance !== '__all__' || !window.NativeProject || NativeProject.state.instance !== '__all__') setProjectFrame('__all__');
    return;
  }
  for (const inst of list) {
    const o = el('option', null, (inst.label || inst.name) + '（' + (inst.statusLabel || inst.status) + '）');
    o.value = inst.name;
    sel.appendChild(o);
  }
  const pick = (prev === '__all__' || list.find((x) => x.name === prev)) ? prev : '__all__';
  sel.value = pick;
  if (projectInstance !== pick || !window.NativeProject || NativeProject.state.instance !== pick) setProjectFrame(pick);
}

function setProjectFrame(name) {
  projectInstance = name;
  if (name === '__all__') {
    // 聚合模式的说明归入「来源与说明」折叠；这里留空，不在视图选择器下方再占一行。
    $('#project-hint').textContent = '';
    if (window.NativeProject) NativeProject.open('__all__');
    return;
  }
  const inst = ((data && data.instances) || []).find((x) => x.name === name);
  if (!inst || !inst.panelUrl) return;
  $('#project-hint').textContent = '原生项目页：默认工作列表全宽；科技树按需切换；详情为非模态浮层，Esc 关闭';
  if (window.NativeProject) NativeProject.open(name);
}

// 聚合视图里点「进入实例」时跳回单实例控制台（project.js 调用）。
window.__openProjectInstance = (name) => {
  const sel = $('#project-target');
  if (sel) sel.value = name;
  setProjectFrame(name);
};
for (const b of document.querySelectorAll('.tab-btn')) b.onclick = () => switchView(b.dataset.view);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
  else {
    closeEventStreams();
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }
});

$('#refresh-btn').onclick = () => refresh(true, { manual: true });
if ($('#theme-toggle')) {
  $('#theme-toggle').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
}

// 顶部"未读"角标：与用户的私聊未读（scope=direct 且 from/to 含用户侧），用「用户已读游标」计数，
// 不碰 Agent 的送达游标；Agent↔Agent 协作流不计入。点角标=全部标已读并打开对话。
async function updateUnread() {
  const chip = $('#unread-chip');
  if (!chip) return;
  try {
    const r = await fetch('/api/inbound-unread', { cache: 'no-store' }).then((x) => x.json());
    const n = (r && r.unread) || 0;
    chip.hidden = n <= 0;
    chip.textContent = '未读 ' + n;
    const who = (r && Array.isArray(r.peers) ? r.peers.filter((x) => x.unread > 0).map((x) => x.peer + ' ' + x.unread) : []).join('，');
    chip.title = '与用户的私聊未读 ' + n + ' 条' + (who ? '（' + who + '）' : '') + ' · 点击标记已读并打开对话';
  } catch { /* 读不到不影响主界面 */ }
}

// 推进「用户已读游标」（peer 省略=全部）。绝不推进 Agent 的 ack 游标。
async function markUserRead(peer) {
  try {
    await fetch('/api/inbound-read', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(peer ? { peer } : {}),
    }).then((x) => x.json());
  } catch { /* 标记失败：角标下次刷新还在，不会假装已读 */ }
  await updateUnread();
}
$('#unread-chip').onclick = async () => {
  await markUserRead();
  switchView('chat');
};
$('#approvals-refresh').onclick = () => renderApprovals();

function renderIdentityLayers() {
  const instanceBox = $('#identity-instances');
  const memberBox = $('#identity-members');
  if (!instanceBox || !memberBox) return;
  instanceBox.replaceChildren();
  memberBox.replaceChildren();
  const source = identitySourceApi();
  if (!source) {
    instanceBox.appendChild(el('div', 'approvals-empty', '身份来源读取失败：source.js 未加载'));
    memberBox.appendChild(el('div', 'approvals-empty', '身份来源读取失败：source.js 未加载'));
    return;
  }
  const manifest = source.identitySourceData();
  if (!manifest) {
    const loaded = source.identitySourceState();
    const message = loaded && !loaded.ok ? '身份来源读取失败：' + loaded.error : '身份来源正在读取…';
    instanceBox.appendChild(el('div', 'approvals-empty', message));
    memberBox.appendChild(el('div', 'approvals-empty', message));
    return;
  }
  const configured = ((data && data.instances) || []).filter((inst) => inst.name !== 'local');
  const byName = new Map(configured.map((inst) => [inst.name, inst]));
  for (const registered of manifest.registry.instances || []) {
    if (!byName.has(registered.name)) byName.set(registered.name, { name: registered.name, label: registered.displayName, transport: 'registry', status: 'registered' });
  }
  for (const [name, inst] of byName) {
    const registered = (manifest.registry.instances || []).find((entry) => entry.name === name);
    const contribution = source.contributionView(name);
    const card = el('article', 'identity-card');
    const head = el('div', 'identity-card-head');
    head.appendChild(el('span', 'name', (registered && registered.displayName) || inst.label || name));
    head.appendChild(el('span', 'chip', name));
    head.appendChild(el('span', 'chip', registered ? '机器实例' : (TRANSPORT_ZH[inst.transport] || inst.transport || '实例')));
    card.appendChild(head);
    const channel = inst.panelUrl || (registered && registered.reach) || '通道待证实';
    card.appendChild(el('div', 'detail', '通道：' + channel));
    card.appendChild(el('div', 'detail', '联络站：' + (inst.statusLabel || (inst.panelUrl ? '已接入' : '无独立联络站/待证实'))));
    if (contribution) card.appendChild(el('div', 'detail', '树贡献：' + contribution.nodes + ' 节点/' + contribution.projects + ' 项目'));
    const members = source.membersForInstance(name);
    if (members.length) card.appendChild(el('div', 'detail', '成员会话：' + members.length + '（见右栏）'));
    if (name === manifest.machineIdentity.instance) {
      const treeSource = source.treeSourceView(null, 'local');
      card.appendChild(el('div', 'detail', treeSource.text));
      const local = ((data && data.instances) || []).find((entry) => entry.name === manifest.machineIdentity.treeSource);
      card.appendChild(el('div', 'detail', '同一机器：local 是 WIN-MAIN 的 TREE_HOME 树源' + (local && local.detail && local.detail.treeCounts ? '，' + (local.detail.treeCounts.projects ?? 0) + ' 个真实树项目' : '') + '。'));
      const aliases = (manifest.registry.legacyAliases || []).filter(Boolean);
      if (aliases.length) card.appendChild(el('div', 'detail', '旧实例别名已迁为成员会话并只读兼容：' + aliases.join('、')));
    }
    instanceBox.appendChild(card);
  }
  if (!byName.size) instanceBox.appendChild(el('div', 'approvals-empty', '还没有机器实例登记。'));
  const members = source.memberSessions();
  if (!members.length) {
    memberBox.appendChild(el('div', 'approvals-empty', '还没有成员会话登记。'));
    return;
  }
  for (const member of members) {
    const card = el('article', 'identity-card member-card');
    const head = el('div', 'identity-card-head');
    head.appendChild(el('span', 'name', member.displayName || member.memberId));
    head.appendChild(el('span', 'chip', member.instance));
    card.appendChild(head);
    card.appendChild(el('div', 'detail', 'sessionId：' + (member.sessionId || '未登记')));
    card.appendChild(el('div', 'detail', 'wakeTarget：' + (member.wakeTarget || member.sessionId || '未登记')));
    card.appendChild(el('div', 'detail', '能力：' + ((member.capabilities || []).join('、') || '未登记')));
    card.appendChild(el('div', 'detail', '角色：' + (member.role || 'member') + ' · 投递状态：未实测投递'));
    if (member.migratedFrom) card.appendChild(el('div', 'detail', '迁移来源：' + member.migratedFrom + '；旧字段只读兼容，未删除。'));
    memberBox.appendChild(card);
  }
}

// 原生授权：直接读写本机 TREE_HOME 审批存储（不依赖联络站页面）。
async function renderApprovals() {
  renderIdentityLayers();
  const list = $('#approvals-list'); if (!list) return;
  const sub = $('#approvals-sub');
  list.replaceChildren(el('div', 'approvals-empty', '正在读取…'));
  let r;
  try { r = await fetch('/api/approvals').then((x) => x.json()); }
  catch (e) { list.replaceChildren(el('div', 'approvals-empty', '读取失败：' + String((e && e.message) || e))); return; }
  if (!r || !r.ok) { list.replaceChildren(el('div', 'approvals-empty', '读取失败：' + ((r && r.error && r.error.message) || '未知'))); return; }
  const pend = r.pending || [];
  if (sub) sub.textContent = '待批准 ' + pend.length + ' 条' + (r.ttlMs ? ' · 授权有效期 ' + Math.round(r.ttlMs / 3600000) + ' 小时' : '');
  list.replaceChildren();
  if (!pend.length) { list.appendChild(el('div', 'approvals-empty', '没有待批准的动作。L≥3 动作会在这里等你授权。')); return; }
  for (const a of pend) {
    const card = el('div', 'approval-card');
    const head = el('div', 'approval-head');
    head.appendChild(el('span', 'approval-verb', (a.verb || '') + ' · ' + (a.tierLabel || ('L' + a.tier))));
    head.appendChild(el('span', 'approval-who', '来自 ' + (a.who || '?')));
    head.appendChild(el('span', 'approval-at', (a.expired ? '已过期 · ' : '') + timeAgo(a.at)));
    card.appendChild(head);
    card.appendChild(el('div', 'approval-summary', a.summary || ''));
    if (a.note) card.appendChild(el('div', 'approval-meta', a.note));
    const acts = el('div', 'approval-actions');
    const ok = el('button', 'approval-btn approve', '批准');
    ok.onclick = async () => { ok.disabled = true; await decideApproval(a.approvalId, 'approve'); renderApprovals(); };
    const no = el('button', 'approval-btn reject', '拒绝');
    no.onclick = async () => { no.disabled = true; await decideApproval(a.approvalId, 'reject'); renderApprovals(); };
    acts.appendChild(ok); acts.appendChild(no); card.appendChild(acts);
    list.appendChild(card);
  }
}
async function decideApproval(approvalId, decision) {
  try {
    const r = await fetch('/api/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvalId, decision, actor: (localStorage.getItem('agent-link-actor') || 'owner') }) }).then((x) => x.json());
    if (r && r.ok) showNotice('已' + (decision === 'approve' ? '批准' : '拒绝') + '：' + approvalId, 'ok', 6000);
    else showNotice('操作失败：' + ((r && r.error && r.error.message) || '未知'), 'err');
  } catch (e) { showNotice('操作失败：' + String((e && e.message) || e), 'err'); }
}

// 会话抽屉
$('#agg-session-btn').onclick = openSessionOverlay;
$('#session-close').onclick = closeSessionOverlay;
$('#session-backdrop').onclick = closeSessionOverlay;
$('#session-refresh').onclick = () => { if (sessionTarget) loadSessions(sessionTarget, true); };
$('#session-archived').onchange = () => { if (sessionTarget) loadSessions(sessionTarget, false); };
$('#session-search').oninput = () => renderSessionOverlay();
$('#session-unbind').onclick = () => { if (sessionTarget) selectSession(sessionTarget, null); };
$('#session-mgmt').onclick = markManagement;
$('#session-create').onclick = createManagementSession;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#session-overlay').hidden) closeSessionOverlay();
});

// 返回主页
$('#back-btn').onclick = () => switchView('instances');

// 项目 tab
$('#project-target').onchange = (e) => setProjectFrame(e.target.value);
$('#project-reload').onclick = () => {
  if (!projectInstance) return renderProjectBar();
  if (window.NativeProject) NativeProject.reload();
};

const q = new URLSearchParams(window.location.search);
if (q.get('notice')) showNotice(q.get('notice'), 'err');

const hashView = String(location.hash || '').replace(/^#/, '');
const initial = ['chat', 'project'].includes(hashView) ? hashView : 'instances';
switchView(initial);
refresh();