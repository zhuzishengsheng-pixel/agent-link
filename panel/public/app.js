// 智能体联络站前端：联系人=registry，聊天=mailbox 聚合，项目=registry.md 出来的一棵树（/api/tree），索引=单一聚合入口。
// 全程只读 + SSE 事件驱动；所有文本经 el()/textContent 进 DOM，防 XSS。零 LLM、零轮询、零 innerHTML。
import { createMentionMenu } from './mentions.js';

// 只读快照模式：数据由 snapshot.mjs 内联进来，不打网络、不连 SSE。
// 这条分支不改在线行为——__SNAPSHOT__ 不存在时一切照旧。
const SNAP = (typeof window !== 'undefined' && window.__SNAPSHOT__) || null;
async function apiGet(p) {
  if (!SNAP) return fetch(p, { cache: 'no-store' }).then((x) => x.json());
  if (p === '/api/index' && SNAP.index) return SNAP.index;
  if (p === '/api/tree' && SNAP.tree) return SNAP.tree;
  throw new Error(`只读快照不包含 ${p}`);
}

const $ = (s) => document.querySelector(s);
const STATUS_ZH = { pending: '待办', running: '进行中', blocked: '卡住了', done: '已交付/完成' };
function nodeStatusLabel(node) {
  if (node && node.completed) return '已验收';
  if (node && (node.legacyArchived || (node.acceptance && node.acceptance.status === 'archived'))) return '历史账·已归档';
  if (node && node.delivery && node.status === 'done') return '已交付待验收';
  if (node && node.legacyDone) return '历史账·缺验收';
  return (node && (STATUS_ZH[node.status] || node.status)) || '—';
}
const GROUP = '__group__';
const PALETTE = ['#7aa2f7', '#9ece6a', '#bb9af7', '#ff9e64', '#7dcfff', '#e0af68', '#f7768e', '#73daca'];
const TYPE_ZH = { root: '全部', group: '分组', project: '项目', iteration: '轮次', task: '任务', artifact: '产物', skill: '技能' };
// 来源如实区分：自注册 = 真的连上来了；已声明 = 配置就绪但还没自注册（绝不混为一谈）。
const SOURCE_ZH = { 'mcp-register': '自注册', declared: '已声明·配置就绪' };

let noticeTimer = null;
function showPanelNotice(text, kind = 'ok', autoHideMs = 0) {
  const box = $('#panel-notice');
  if (!box) return;
  box.textContent = text;
  box.className = 'notice ' + kind;
  box.hidden = false;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  if (autoHideMs > 0) noticeTimer = setTimeout(() => { box.hidden = true; noticeTimer = null; }, autoHideMs);
}
function hidePanelNotice() {
  const box = $('#panel-notice');
  if (box) box.hidden = true;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
}
function sourceZh(p) { return SOURCE_ZH[p && p.source] || '来源未知'; }

// 动作级反馈：点击后立即禁用/改文案，结束再恢复，防重复点。
function setBtnBusy(btn, text) {
  if (!btn) return;
  btn.dataset.label = btn.textContent;
  btn.textContent = text;
  btn.disabled = true;
}
function clearBtnBusy(btn) {
  if (!btn) return;
  btn.disabled = false;
  if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

// 不写死任何产品名：panel（人类观察者）固定色，其余按名字哈希取色。
function senderColor(name) {
  if (name === 'panel') return '#7dcfff';
  const s = String(name || '?');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

let index = { peers: [], projects: [], messages: [], recentMessages: [], taskTotals: {}, peerCount: 0, projectCount: 0, taskCount: 0, messageCount: 0, updatedAt: null, pointers: {}, tree: null };
let tree = null;               // /api/tree 的完整返回（含 nodes）
let treeVersion = null;        // 索引里给的一枚版本戳（tree.json 的 size:mtime），变了才重取
let treeError = null;
let currentContact = GROUP;
let currentView = 'chat';
let selectedId = null;
let treeMode = 'list';         // 列表是项目页主视图；科技树/径向树按需打开
let detailReturnFocus = null;
const expanded = new Set();    // 展开的节点 id（只对“有孩子”的节点生效）
const gitLogCache = new Map(); // nodeId -> /api/tree/git 结果

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function humanTime(iso) {
  if (!iso) return '时间未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function humanBytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KiB', 'MiB', 'GiB'];
  let v = Number(n), i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return (i === 0 ? String(v) : v.toFixed(1)) + ' ' + u[i];
}

// tier≥2 才显示徽标（L0/L1 太常见，堆在界面上只是噪音）。文本全走 textContent。
function appendTierBadge(parent, tier, label) {
  const n = Number(tier);
  if (!Number.isFinite(n) || n < 2) return null;
  const b = el('span', 'tier-badge tier-' + n, label || ('L' + n));
  b.title = '行动分级 ' + (label || ('L' + n)) + '：' + (n >= 3 ? '需要人工授权' : '放行但审计');
  parent.appendChild(b);
  return b;
}

// git 状态（projects 层只读探测）翻成人话：分支 · 短提交 标题。没有 git 就说清原因，绝不编。
const GIT_REASON_ZH = {
  'path-not-found': '目录不存在',
  'not-a-directory': '不是文件夹',
  'not-a-git-repo': '不是 git 仓库',
  'git-not-found': '没装 git',
  'git-timeout': 'git 超时',
  'git-error': 'git 读不出来',
  unreadable: '读不动',
};

function gitLine(g) {
  if (!g || typeof g !== 'object') return 'git 不可用';
  if (!g.available) {
    if (!g.reason || g.reason === 'no-git-path') return '未关联 git 目录';
    return 'git 不可用（' + (GIT_REASON_ZH[g.reason] || g.reason) + '）';
  }
  const parts = [];
  if (g.branch) parts.push('分支 ' + g.branch);
  else if (g.detached) parts.push('分离 HEAD');
  else if (g.empty) parts.push('空仓库（还没提交）');
  if (g.commit && g.commit.short) {
    const subject = String(g.commit.subject || '');
    const short = subject.length > 48 ? subject.slice(0, 48) + '…' : subject;
    parts.push(g.commit.short + (short ? ' ' + short : ''));
  }
  return parts.join(' · ') || 'git 可用（无版本信息）';
}

// 树节点里的 git 引用（tree.json 的结构比 gitStatus 更紧凑）
function nodeGitLine(g) {
  if (!g) return null;
  const parts = [];
  if (g.branch) parts.push(g.branch);
  else if (g.detached) parts.push('分离 HEAD');
  if (g.commit && g.commit.short) parts.push('@' + g.commit.short);
  else if (g.head) parts.push('@' + String(g.head).slice(0, 7));
  return parts.join('') || 'git';
}

function peerByName(name) {
  return index.peers.find((p) => p.name === name) || null;
}

function goContact(name) {
  currentContact = name;
  switchView('chat');
}

function goProject(pid) {
  // 索引里的项目卡片：跳到项目 tab 并展开/选中对应项目（id 对不上就只切 tab）。
  switchView('task');
  if (tree && tree.nodes.some((n) => n.id === pid)) {
    expanded.add(pid);
    selectedId = pid;
    renderTreeBoard();
  }
}

// --- 联系人（registry peers）---
function renderContacts() {
  const box = $('#contacts');
  box.replaceChildren();
  if (!index.updatedAt) {
    box.appendChild(el('div', 'empty-hint', '正在载入联系人…'));
    return;
  }
  // 来源图例：一眼分清「真的连上来了」和「只是配置就绪」。
  const legend = el('div', 'contacts-legend');
  legend.appendChild(el('span', 'dot ALIVE'));
  legend.appendChild(el('span', null, '自注册'));
  legend.appendChild(el('span', 'dot DECLARED'));
  legend.appendChild(el('span', null, '已声明'));
  box.appendChild(legend);
  const group = el('div', 'contact-item' + (currentContact === GROUP ? ' active' : ''));
  group.appendChild(el('span', 'dot ALIVE'));
  const gInfo = el('div');
  gInfo.appendChild(el('div', 'cname', '群聊'));
  gInfo.appendChild(el('div', 'cstate', '所有人'));
  group.appendChild(gInfo);
  group.onclick = () => goContact(GROUP);
  box.appendChild(group);
  if (!index.peers.length) {
    box.appendChild(el('div', 'empty-hint', '还没有联系人：Agent 自报家门（link_register）或等客户端声明配置里的实例'));
  }
  for (const p of index.peers) {
    const item = el('div', 'contact-item' + (currentContact === p.name ? ' active' : ''));
    item.appendChild(el('span', 'dot ' + (p.online ? 'ALIVE' : (p.source === 'declared' ? 'DECLARED' : 'UNKNOWN'))));
    const info = el('div');
    info.appendChild(el('div', 'cname', p.displayName || p.name));
    info.appendChild(el('div', 'cstate', (p.kind || '已注册') + ' · ' + sourceZh(p) + (p.roleLabel ? ' · ' + p.roleLabel : '')));
    item.appendChild(info);
    item.title = p.name + ' · ' + sourceZh(p)
      + (p.capabilities && p.capabilities.length ? ' · ' + p.capabilities.join('/') : '')
      + (p.note ? ' · ' + p.note : '');
    item.onclick = () => goContact(p.name);
    box.appendChild(item);
  }
}

// --- 聊天（mailbox 聚合）---
function renderChat() {
  const isGroup = currentContact === GROUP;
  const peer = isGroup ? null : peerByName(currentContact);
  $('#chat-header').textContent = isGroup ? '群聊 · 所有人' : ((peer && peer.displayName) || currentContact) + (peer && peer.roleLabel ? ' · ' + peer.roleLabel : '') + ' · 私聊';
  $('#chat-text').placeholder = isGroup ? '发消息给所有人，@名字 只发给那个人' : '发消息给 ' + currentContact;
  const box = $('#chat-messages');
  box.replaceChildren();
  const msgs = isGroup
    ? index.messages
    : index.messages.filter((m) => m.from === currentContact || m.to === currentContact);
  if (!msgs.length) {
    box.appendChild(el('div', 'empty-hint', isGroup ? '还没有消息。Agent 自报家门后就能在这里看到往来。' : '和 ' + currentContact + ' 还没有往来消息。'));
  }
  for (const m of msgs.slice(-120)) {
    const isMine = m.from === 'panel';
    const b = el('div', 'bubble ' + (isMine ? 'out' : 'in'));
    if (!isMine) b.style.borderLeft = '3px solid ' + senderColor(m.from);
    const meta = el('div', 'meta');
    const fromSpan = el('span', null, m.from || '?');
    fromSpan.style.color = senderColor(m.from);
    fromSpan.style.fontWeight = '600';
    meta.appendChild(fromSpan);
    meta.appendChild(document.createTextNode(' → ' + (m.to || '?') + ' · ' + humanTime(m.at)));
    b.appendChild(meta);
    b.appendChild(document.createTextNode(m.text || ''));
    box.appendChild(b);
  }
  box.scrollTop = box.scrollHeight;
}

// --- 项目：一棵树（root → 项目 → 轮次 → 任务/产物/技能）---

function treeIndex(treeData) {
  const nodes = (treeData && treeData.nodes) || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map();
  for (const n of nodes) {
    const pid = n.parentId || '__none__';
    if (!kids.has(pid)) kids.set(pid, []);
    kids.get(pid).push(n);
  }
  return { nodes, byId, kids };
}

function defaultExpand(treeData) {
  const { nodes } = treeIndex(treeData);
  const set = new Set(['root']);
  const groups = nodes.filter((n) => n.type === 'group');
  if (groups.length) {
    // 有分组时：只展开主线（和主线下的项目/轮次），其余分组先收着——主次一眼可判。
    const main = groups.find((g) => g.groupKind === 'main') || groups[0];
    set.add(main.id);
    // 主线下的项目先不展开轮次：科技树默认只到「项目卡片」这一层，点卡片看详情，
    // 想继续往下长就点卡片右上角的 +。这样第一屏不会被几十个轮次挤成一长条。
    return set;
  }
  for (const n of nodes) if (n.type === 'project') set.add(n.id);
  return set;
}

function renderTreeSummary() {
  const stats = $('#tree-stats');
  const legend = $('#tree-legend');
  const sourceHost = $('#tree-src-host');
  stats.replaceChildren();
  legend.replaceChildren();
  if (sourceHost) sourceHost.replaceChildren();
  const updated = $('#tree-updated');
  if (updated) updated.textContent = tree ? '更新于 ' + humanTime(tree.generatedAt) : '';
  if (!tree) return;
  const c = tree.counts || {};
  const stat = (n, label) => {
    const box = el('div', 'tree-stat');
    box.appendChild(el('div', 'tree-stat-num', String(n == null ? '—' : n)));
    box.appendChild(el('div', 'tree-stat-label', label));
    stats.appendChild(box);
  };
  stat(c.projects, '项目');
  stat(c.iterations, '轮次');
  stat(c.tasks, '任务');
  const tasks = (tree.nodes || []).filter((n) => n.type === 'task');
  stat(c.done, '已交付/完成');
  stat(tasks.filter((t) => t.acceptance && t.acceptance.status === 'accepted').length, '已验收');
  stat(c.artifacts, '产物');
  stat(c.skills, '技能');
  const groups = (tree.nodes || []).filter((n) => n.type === 'group');
  const head = tree.repo && tree.repo.git;
  const src = el('div', 'tree-src');
  const archived = (tree.nodes || []).filter((n) => n.type === 'task' && n.acceptance && n.acceptance.status === 'archived').length;
  if (archived) src.appendChild(el('div', 'tree-src-line', '账务：' + archived + ' 条旧账已归档，不占待处理，也不冒充验收；需要时按项目补验收'));
  if (groups.length) {
    src.appendChild(el('div', 'tree-src-line tree-groups', '分类：' + groups.map((g) => g.title).join(' · ')));
  }
  src.appendChild(el('div', 'tree-src-line', '真源：' + (tree.registry && tree.registry.available ? tree.registry.path : 'registry.md 不可读')));
  if (tree.registry && tree.registry.available) src.appendChild(el('div', 'tree-src-line', '解析：主表 ' + ((tree.registry.stats && tree.registry.stats.tableRows) || 0) + ' 行 / 分节 ' + ((tree.registry.stats && tree.registry.stats.bullets) || 0) + ' 条 / 跳过 ' + (((tree.registry.stats && tree.registry.stats.skipped) || []).length)));
  src.appendChild(el('div', 'tree-src-line', '代码仓库：' + (tree.repo ? tree.repo.path : '?') + (head ? ' · ' + (head.branch || 'detached') + ' @' + String(head.head || '').slice(0, 7) : ' · git 不可用')));
  src.appendChild(el('div', 'tree-src-line', '树仓库 TREE_HOME：' + (tree.treeHome || '?') + '（那边 git 历史即版本树）'));
  const ent = tree.entries;
  src.appendChild(el('div', 'tree-src-line', ent && ent.available
    ? '活实录：' + (ent.lines || 0) + ' 行 / 折叠 ' + (ent.folded || 0) + ' 条（' + ent.path + '，坏行 ' + ((ent.bad && ent.bad.length) || ent.badCount || 0) + '）'
    : '活实录：还没有人往树里写（Agent 调 link_task_add 后自动长出来，并 git 提交）'));
  if (sourceHost) sourceHost.appendChild(src);
  renderTreeQuarantine();

  legend.appendChild(el('span', 'legend-title', '图例'));
  for (const s of ['pending', 'running', 'blocked', 'done']) {
    const it = el('span', 'legend-item');
    it.appendChild(el('span', 'tree-dot ' + s));
    it.appendChild(el('span', null, STATUS_ZH[s]));
    legend.appendChild(it);
  }
  const t2 = el('span', 'legend-item');
  t2.appendChild(el('span', 'tree-dot'));
  t2.appendChild(el('span', null, '无状态/产物'));
  legend.appendChild(t2);
  legend.appendChild(el('span', 'legend-hint', treeMode === 'graph'
    ? '滚轮翻页 · 拖拽平移 · 按钮/双指缩放 · 点卡片看详情 / 点 + 展开'
    : '点卡片看详情 · 点右上角 + 展开下一层 · 滚轮翻页 · 按钮缩放'));
}

function renderTreeQuarantine() {
  const host = $('#tree-quarantine-host');
  if (!host || !tree) return;
  const q = tree.quarantine || { count: null, items: [] };
  host.replaceChildren();
  const section = el('div', 'tree-quarantine');
  section.appendChild(el('div', 'tree-quarantine-title', '隔离区（orphan）· ' + (q.count == null ? '未知' : q.count)));
  section.appendChild(el('div', 'tree-quarantine-note', '仅派生视图隔离；不移动/删除用户文件，不改写历史 entries 或 parentId。'));
  if (q.count === 0) section.appendChild(el('div', 'tree-quarantine-empty', '当前没有隔离项。'));
  for (const item of (q.items || [])) {
    const row = el('button', 'tree-quarantine-item');
    row.type = 'button';
    row.dataset.treeId = item.id;
    row.appendChild(el('span', 'tree-quarantine-reason', item.reason || 'unknown'));
    row.appendChild(el('span', 'tree-quarantine-name', item.title || item.id || '未命名节点'));
    row.appendChild(el('span', 'tree-quarantine-parent', '原 parentId：' + (item.originalParentId || item.parentId || 'null')));
    row.title = 'entryId=' + (item.entryId || 'unknown') + '；line=' + (item.line == null ? 'unknown' : item.line);
    row.onclick = () => selectTreeNode(item.id, row);
    section.appendChild(row);
  }
  if (q.truncated) section.appendChild(el('div', 'tree-quarantine-note', '仅显示前 ' + q.cap + ' 项；完整数量 ' + (q.count == null ? '未知' : q.count) + '。'));
  host.appendChild(section);
}

// 图形视图（径向生命之树，默认）· 列表视图（降级 / 无障碍）。两者共用 expanded / selectedId。
function graphReady() {
  if (treeMode === 'tech') return typeof window !== 'undefined' && window.TreeTech && typeof window.TreeTech.render === 'function';
  return typeof window !== 'undefined' && window.TreeOfLife && typeof window.TreeOfLife.render === 'function';
}
function syncTreeModeUI() {
  const sel = $('#tree-mode');
  if (sel) sel.value = treeMode;
}
function renderTreeList(box) {
  const { byId, kids } = treeIndex(tree);
  const quarantined = new Set(((tree.quarantine && tree.quarantine.items) || []).map((n) => n.id));
  const table = el('table', 'tree-table');
  table.dataset.view = 'list';
  const caption = el('caption', 'sr-only', '项目树列表：展开节点或按 Enter 查看详情');
  table.appendChild(caption);
  const colgroup = el('colgroup');
  for (const cls of ['tree-col-toggle', 'tree-col-name', 'tree-col-type tree-col-optional', 'tree-col-status', 'tree-col-who tree-col-optional', 'tree-col-time tree-col-optional', 'tree-col-git tree-col-optional']) {
    const col = el('col');
    col.className = cls;
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);
  const thead = el('thead');
  const hr = el('tr');
  const columns = [
    ['', 'tree-col-toggle'],
    ['名称', 'tree-col-name'],
    ['类型', 'tree-col-type tree-col-optional'],
    ['状态', 'tree-col-status'],
    ['负责人', 'tree-col-who tree-col-optional'],
    ['更新时间', 'tree-col-time tree-col-optional'],
    ['git / 产物', 'tree-col-git tree-col-optional'],
  ];
  for (const [label, cls] of columns) {
    const th = el('th', cls, label);
    th.scope = 'col';
    th.setAttribute('aria-label', label || '展开');
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = el('tbody');
  const appendNode = (node, depth) => {
    if (!node || quarantined.has(node.id)) return;
    const children = (kids.get(node.id) || []).filter((n) => !quarantined.has(n.id));
    const hasKids = children.length > 0;
    const isOpen = expanded.has(node.id);
    const row = el('tr', 'tree-data-row' + (selectedId === node.id ? ' selected' : ''));
    row.dataset.treeId = node.id;
    const toggleCell = el('td', 'tree-toggle-cell');
    if (hasKids) {
      const toggle = el('button', 'tree-toggle', isOpen ? '−' : '+');
      toggle.type = 'button';
      toggle.dataset.treeId = node.id;
      toggle.setAttribute('aria-expanded', String(isOpen));
      toggle.setAttribute('aria-label', (isOpen ? '收起 ' : '展开 ') + (node.title || node.id));
      toggle.onclick = (event) => {
        event.stopPropagation();
        if (isOpen) expanded.delete(node.id); else expanded.add(node.id);
        renderTreeBoard();
        const nextToggle = findTreeTrigger(node.id);
        if (nextToggle) nextToggle.focus({ preventScroll: true });
      };
      toggleCell.appendChild(toggle);
    } else {
      toggleCell.appendChild(el('span', 'tree-leaf-dot', '·'));
    }
    row.appendChild(toggleCell);

    const nameCell = el('th', 'tree-name-cell');
    nameCell.scope = 'row';
    nameCell.style.setProperty('--tree-depth', String(depth));
    const open = el('button', 'tree-open', node.title || node.id);
    open.type = 'button';
    open.dataset.treeId = node.id;
    open.setAttribute('aria-controls', 'tree-detail');
    open.setAttribute('aria-haspopup', 'dialog');
    if (selectedId === node.id) open.setAttribute('aria-current', 'true');
    open.title = node.id;
    open.onclick = (event) => { event.stopPropagation(); selectTreeNode(node.id, open); };
    nameCell.appendChild(open);
    if (node.live) {
      const live = el('span', 'tree-live', '活');
      live.title = 'Agent 写入活实录并随建树提交';
      nameCell.appendChild(live);
    }
    if (node.quarantine) nameCell.appendChild(el('span', 'tree-quarantine-badge', '隔离'));
    row.appendChild(nameCell);

    const typeCell = el('td', 'tree-type-cell tree-col-type tree-col-optional');
    typeCell.appendChild(el('span', 'tree-type ' + node.type, TYPE_ZH[node.type] || node.type));
    row.appendChild(typeCell);
    const statusCell = el('td', 'tree-status-cell');
    statusCell.appendChild(el('span', 'tree-dot ' + (node.status || '')));
    statusCell.appendChild(el('span', null, nodeStatusLabel(node)));
    row.appendChild(statusCell);
    const whoCell = el('td', 'tree-who tree-col-who tree-col-optional', node.assignee || '—');
    row.appendChild(whoCell);
    const timeCell = el('td', 'tree-time tree-col-time tree-col-optional', humanTime(node.updatedAt));
    timeCell.title = node.updatedAt || '时间未知';
    row.appendChild(timeCell);
    const evidenceCell = el('td', 'tree-evidence tree-col-git tree-col-optional');
    const git = nodeGitLine(node.git);
    if (git) {
      const g = el('span', 'tree-git', git);
      g.title = node.git.repo + (node.git.commit && node.git.commit.subject ? ' · ' + node.git.commit.subject : '');
      evidenceCell.appendChild(g);
    } else if (node.counts && node.counts.tasks != null) {
      evidenceCell.appendChild(el('span', 'tree-count', node.counts.tasks + ' 任务'));
    } else if (Array.isArray(node.artifacts) && node.artifacts.length) {
      const artifact = node.artifacts[0];
      evidenceCell.appendChild(el('span', 'tree-count', artifact && artifact.exists ? humanBytes(artifact.bytes) : '产物缺失'));
    } else {
      evidenceCell.appendChild(el('span', 'tree-count', '—'));
    }
    row.appendChild(evidenceCell);
    row.onclick = () => selectTreeNode(node.id, open);
    tbody.appendChild(row);
    if (hasKids && isOpen) for (const child of children) appendNode(child, depth + 1);
  };
  for (const rootId of tree.roots || []) appendNode(byId.get(rootId), 0);
  if (!tbody.children.length) {
    const row = el('tr');
    const cell = el('td', 'tree-empty', '没有可显示的项目树节点');
    cell.colSpan = 7;
    row.appendChild(cell);
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  box.appendChild(table);
}
async function setGlobalPause(paused) {
  try {
    await fetch('/api/control', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: paused ? 'pause' : 'resume', scope: 'global',
        reason: paused ? '面板人工暂停自动唤醒' : '面板人工恢复',
        actor: (localStorage.getItem('agent-link-actor') || 'owner'),
      }),
    });
    await refreshIndex();
  } catch { /* 下一次 SSE 会刷新 */ }
}

function renderAttention() {
  const host = $('#attention-strip');
  if (!host) return;
  host.replaceChildren();
  const paused = Boolean(index.control && Array.isArray(index.control.paused)
    && index.control.paused.some((p) => p.scope === 'global'));
  const bar = el('div', 'control-bar');
  bar.appendChild(el('span', 'control-note', paused ? '自动唤醒已暂停（人工）' : '自动唤醒运行中'));
  const btn = el('button', 'ghost-btn control-btn', paused ? '恢复自动唤醒' : '暂停自动唤醒');
  btn.onclick = () => setGlobalPause(!paused);
  bar.appendChild(btn);
  host.appendChild(bar);
  const list = Array.isArray(index.attention) ? index.attention : [];
  if (!list.length) {
    host.appendChild(el('div', 'attention-empty', '无待处理事项'));
    return;
  }
  for (const a of list.slice(0, 3)) {
    const card = el('button', 'attention-card ' + (a.severity === 'error' ? 'error' : a.severity === 'info' ? 'info' : 'warn'));
    card.type = 'button';
    const head = el('span', 'attention-head');
    head.appendChild(el('span', 'attention-title', a.title || a.kind || '待处理'));
    if (a.count) head.appendChild(el('span', 'attention-count', String(a.count)));
    card.appendChild(head);
    card.title = [a.why, a.action ? '下一步：' + a.action : ''].filter(Boolean).join(' · ') || (a.title || '待处理');
    card.onclick = () => {
      if (a.kind === 'approval') switchView('approvals');
      else if (a.kind === 'legacy-review') switchView('legacy-review');
      else if (a.projectId) goProject(a.projectId);
    };
    host.appendChild(card);
  }
  if (list.length > 3) host.appendChild(el('div', 'attention-more', '另有 ' + (list.length - 3) + ' 条'));
}

function renderTreeBoard() {
  renderAttention();
  const graph = $('#tree-graph');
  const listRoot = $('#tree-root');
  const controlsHost = $('#tree-graph-controls');
  syncTreeModeUI();
  if (!tree) {
    if (graph) { graph.hidden = true; graph.replaceChildren(); }
    if (controlsHost) { controlsHost.hidden = true; controlsHost.replaceChildren(); }
    if (listRoot) {
      listRoot.hidden = false;
      listRoot.replaceChildren(el('div', 'empty-hint', treeError ? '树读不出来：' + treeError : '正在读取树…'));
    }
    renderTreeDetail();
    return;
  }
  renderTreeSummary();
  if (treeMode !== 'list' && graphReady() && graph) {
    if (listRoot) { listRoot.hidden = true; listRoot.replaceChildren(); }
    graph.hidden = false;
    if (controlsHost) controlsHost.hidden = treeMode !== 'tech';
    const engine = treeMode === 'tech' ? window.TreeTech : window.TreeOfLife;
    engine.render(graph, tree, {
      expanded,
      selectedId,
      controlsHost: treeMode === 'tech' ? controlsHost : null,
      onSelect: (id, trigger) => {
        selectedId = id;
        renderTreeDetail(trigger);
      },
    });
  } else {
    // 列表是主视图；图容器 DOM 保留，切回来不丢缩放/搜索状态。
    if (graph) graph.hidden = true;
    if (controlsHost) { controlsHost.hidden = true; controlsHost.replaceChildren(); }
    if (listRoot) {
      listRoot.hidden = false;
      listRoot.replaceChildren();
      if (treeMode === 'graph') listRoot.appendChild(el('div', 'empty-hint', '图形引擎没加载，暂时用列表视图'));
      renderTreeList(listRoot);
    }
  }
  renderTreeDetail(detailReturnFocus);
}

const treeModeSel = $('#tree-mode');
if (treeModeSel) {
  treeModeSel.onchange = () => { treeMode = treeModeSel.value || 'list'; renderTreeBoard(); };
}

function detailLine(box, label, value, cls) {
  const row = el('div', 'prov-line');
  row.appendChild(el('span', 'prov-label', label));
  const v = el('span', 'prov-value' + (cls ? ' ' + cls : ''), value);
  row.appendChild(v);
  box.appendChild(row);
  return v;
}

function triggerSignature(node) {
  if (!node || !node.dataset || node.dataset.treeId == null) return null;
  return {
    treeId: String(node.dataset.treeId),
    className: node.getAttribute('class') || '',
    role: node.getAttribute('role') || '',
  };
}

function findTreeTrigger(idOrSignature) {
  if (idOrSignature == null) return null;
  const signature = typeof idOrSignature === 'object'
    ? idOrSignature
    : { treeId: String(idOrSignature), className: null, role: null };
  for (const node of document.querySelectorAll('[data-tree-id]')) {
    if (node.dataset.treeId !== signature.treeId) continue;
    if (signature.className != null && (node.getAttribute('class') || '') !== signature.className) continue;
    if (signature.role != null && (node.getAttribute('role') || '') !== signature.role) continue;
    if (node.getClientRects().length === 0) continue;
    if (node.matches('button') || node.classList.contains('tt-node')) return node;
  }
  return null;
}

function selectTreeNode(id, trigger) {
  if (!tree) return;
  const byId = new Map((tree.nodes || []).map((n) => [n.id, n]));
  let cur = byId.get(id);
  for (let i = 0; cur && cur.parentId != null && i < 64; i += 1) {
    expanded.add(cur.parentId);
    cur = byId.get(cur.parentId);
  }
  selectedId = id;
  detailReturnFocus = triggerSignature(trigger);
  renderTreeBoard();
}

function treeDetailIsOpen(drawer) {
  return Boolean(drawer && (drawer.open || drawer.matches(':popover-open')));
}

function hideTreeDetail(drawer) {
  if (!drawer) return;
  if (drawer.matches(':popover-open')) drawer.hidePopover();
  else if (drawer.open) drawer.close();
}

// 关闭详情后焦点还会被踩一次：面板自己的树重建（SSE 首帧 index → loadTree → 整表 replaceChildren）
// 会把刚归还的 trigger 从文档里摘掉，焦点随之落回 body。用 focusout 接住这一次踩落，
// 等一帧让重渲染落定后重查当前可见 trigger 再聚焦；用户自己把焦点移走时不干预。
// focusout 是在节点被摘出文档的过程中同步派发的，那一刻节点还连着文档（本机 Edge 实测），
// 所以「被重建摘掉」和「用户自己移走」只能到下一帧看节点还连不连着文档才分得开。
let focusAfterRebuild = null;

function clearFocusAfterRebuild() {
  if (!focusAfterRebuild) return;
  focusAfterRebuild = null;
  document.removeEventListener('focusout', keepFocusOnTrigger, true);
}

function keepFocusOnTrigger(event) {
  const pending = focusAfterRebuild;
  if (!pending || event.target !== pending.node) return;
  const lost = pending.node;
  requestAnimationFrame(() => {
    if (focusAfterRebuild !== pending) return;
    if (lost.isConnected) { clearFocusAfterRebuild(); return; }
    const drawer = $('#tree-detail');
    if (drawer && treeDetailIsOpen(drawer)) { clearFocusAfterRebuild(); return; }
    const active = document.activeElement;
    if (active && active !== document.body && active.tagName !== 'HTML') { clearFocusAfterRebuild(); return; }
    const target = findTreeTrigger(pending);
    if (!target) { clearFocusAfterRebuild(); return; }
    target.focus({ preventScroll: true });
    // 换锚到重建后的那个节点：SSE 会连着推好几轮，只接一次的话下一轮重建又把焦点踩回 body。
    focusAfterRebuild = { ...pending, node: target };
  });
}

function armFocusAfterRebuild(signature, node) {
  clearFocusAfterRebuild();
  if (!signature || signature.treeId == null || !node) return;
  focusAfterRebuild = { treeId: String(signature.treeId), className: signature.className, role: signature.role, node };
  document.addEventListener('focusout', keepFocusOnTrigger, true);
}

function openTreeDetail(trigger) {
  const drawer = $('#tree-detail');
  if (!drawer || selectedId == null) return;
  clearFocusAfterRebuild();
  if (!detailReturnFocus) {
    detailReturnFocus = triggerSignature(trigger)
      || (trigger && trigger.treeId != null ? trigger : null)
      || triggerSignature(findTreeTrigger(selectedId));
  }
  if (!treeDetailIsOpen(drawer)) drawer.showPopover();
  const close = $('#tree-detail-close');
  if (close) close.focus({ preventScroll: true });
}

function closeTreeDetail(restoreFocus = true) {
  const drawer = $('#tree-detail');
  if (!drawer) return;
  const returnTo = detailReturnFocus;
  const returnId = returnTo && returnTo.treeId != null ? returnTo.treeId : null;
  const wasOpen = treeDetailIsOpen(drawer);
  selectedId = null;
  detailReturnFocus = null;
  hideTreeDetail(drawer);
  if (tree && currentView === 'task') renderTreeBoard();
  if (restoreFocus) {
    const target = findTreeTrigger(returnTo);
    if (target) target.focus({ preventScroll: true });
    armFocusAfterRebuild(returnTo, target);
  }
}

function renderTreeDetail(trigger) {
  const drawer = $('#tree-detail');
  const box = $('#tree-detail-content');
  if (!drawer || !box) return;
  box.replaceChildren();
  if (!tree) { hideTreeDetail(drawer); detailReturnFocus = null; return; }
  const { byId } = treeIndex(tree);
  const node = selectedId ? byId.get(selectedId) : null;
  if (!node) {
    selectedId = null;
    detailReturnFocus = null;
    if (treeDetailIsOpen(drawer)) hideTreeDetail(drawer);
    return;
  }
  const head = el('div', 'detail-head');
  head.appendChild(el('span', 'tree-type ' + node.type, TYPE_ZH[node.type] || node.type));
  head.appendChild(el('span', 'detail-title', node.type === 'iteration' && /^会话备注/.test(String(node.title || '')) ? String(node.title).replace(/^会话备注/, '会话记录') : node.title));
  box.appendChild(head);

  // 面包屑：这条节点在树里的位置（全部工作 / 主线 / 项目 / …）
  const chain = [];
  let walk = node;
  for (let i = 0; walk && i < 32; i += 1) { chain.unshift(walk.title); walk = walk.parentId != null ? byId.get(walk.parentId) : null; }
  if (chain.length > 1) box.appendChild(el('div', 'detail-crumb', chain.join(' / ')));

  const info = el('div', 'prov-block');
  detailLine(info, '状态', nodeStatusLabel(node) + (node.statusDerived ? '（按子任务汇总）' : ''));
  detailLine(info, '负责人', node.assignee || '—');
  if (node.tier != null) detailLine(info, '行动分级', node.tierLabel || ('L' + node.tier));
  detailLine(info, '创建', (node.createdBy || '—') + ' · ' + humanTime(node.createdAt));
  detailLine(info, '最近', humanTime(node.updatedAt));
  if (node.counts) {
    const c = Object.entries(node.counts).filter(([k]) => k !== 'iterations').map(([k, v]) => (STATUS_ZH[k] || k) + ' ' + v).join(' · ');
    detailLine(info, '下级', c);
  }
  box.appendChild(info);

  if (node.quarantine) {
    const quarantine = el('div', 'detail-explain tree-quarantine-detail');
    quarantine.appendChild(el('div', 'detail-explain-title', '隔离中'));
    quarantine.appendChild(el('div', null, '原因：' + (node.quarantine.reason ?? '未知')));
    quarantine.appendChild(el('div', null, '原 parentId：' + (node.quarantine.originalParentId ?? '未知')));
    quarantine.appendChild(el('div', null, 'entryId：' + (node.quarantine.entryId || 'unknown')));
    quarantine.appendChild(el('div', null, '历史条目未改写；父节点恢复后，重建树即解除隔离。'));
    box.appendChild(quarantine);
  }

  // 「会话备注」不是项目目标，是 registry.md 里的流水记录——先把这层解释写清楚。
  if (node.type === 'iteration' && /^会话备注/.test(String(node.title || ''))) {
    const exp = el('div', 'detail-explain');
    exp.appendChild(el('div', 'detail-explain-title', '这是什么？'));
    exp.appendChild(el('div', null, '这是 registry.md 的「会话备注」分节，记的是那个阶段的会话流水与对应事项，不是项目目标。下面 ' + ((node.counts && node.counts.tasks) || 0) + ' 条就是原始记录的标题；点一条可以看它的出处原文。'));
    box.appendChild(exp);
  }

  const kids = (node.children || []).map((id) => byId.get(id)).filter(Boolean);
  if (kids.length) {
    box.appendChild(el('h3', 'detail-h', '下级（点一行进入）'));
    const kb = el('div', 'detail-children');
    for (const k of kids) {
      const row = el('button', 'detail-child');
      row.type = 'button';
      row.dataset.treeId = k.id;
      row.appendChild(el('span', 'tree-type ' + k.type, TYPE_ZH[k.type] || k.type));
      row.appendChild(el('span', 'detail-child-title', k.title));
      const c = k.counts || {};
      const bits = [];
      if (c.tasks != null) bits.push(c.tasks + ' 任务');
      if (k.status) bits.push(STATUS_ZH[k.status] || k.status);
      if (bits.length) row.appendChild(el('span', 'detail-child-meta', bits.join(' · ')));
      row.onclick = () => selectTreeNode(k.id, row);
      kb.appendChild(row);
    }
    box.appendChild(kb);
  }

  // 项目：把轮次里的任务摊平成清单，带出处原文，避免「点进去也看不明白」。
  if (node.type === 'project') {
    const tasks = [];
    for (const it of kids) {
      for (const tid of it.children || []) {
        const t = byId.get(tid);
        if (t && t.type === 'task') tasks.push({ task: t, iteration: it });
      }
    }
    if (tasks.length) {
      box.appendChild(el('h3', 'detail-h', '任务清单（' + tasks.length + '）'));
      const tb = el('div', 'detail-tasks');
      for (const item of tasks.slice(0, 200)) {
        const row = el('button', 'detail-task');
        row.type = 'button';
        row.dataset.treeId = item.task.id;
        row.appendChild(el('span', 'tree-dot ' + (item.task.status || '')));
        const main = el('div', 'detail-task-main');
        main.appendChild(el('div', 'detail-task-title', item.task.title));
        const raw = item.task.provenance && item.task.provenance.text ? String(item.task.provenance.text) : '';
        if (raw) main.appendChild(el('div', 'detail-task-raw', raw));
        row.appendChild(main);
        row.appendChild(el('span', 'detail-task-iter', item.iteration.title));
        if (item.task.status) row.appendChild(el('span', 'tree-status ' + item.task.status, STATUS_ZH[item.task.status] || item.task.status));
        row.onclick = () => selectTreeNode(item.task.id, row);
        tb.appendChild(row);
      }
      box.appendChild(tb);
      if (tasks.length > 200) box.appendChild(el('div', 'detail-muted', '只显示前 200 条，共 ' + tasks.length + ' 条'));
    }
  }

  // 溯源：谁 · 何时 · 原文出处行
  box.appendChild(el('h3', 'detail-h', '溯源'));
  const prov = el('div', 'prov-block');
  detailLine(prov, '来源', node.provenance && node.provenance.source ? node.provenance.source : '—');
  if (node.provenance && node.provenance.line) detailLine(prov, '出处行', 'L' + node.provenance.line);
  detailLine(prov, '时间', humanTime(node.provenance && node.provenance.at));
  if (node.provenance && node.provenance.text) prov.appendChild(el('div', 'detail-raw', node.provenance.text));
  box.appendChild(prov);

  // 改动历史：活实录里同一 id 的 add/update 事件序列（谁·何时·改了什么，append-only）
  const hist = Array.isArray(node.history) ? node.history : [];
  if (hist.length) {
    box.appendChild(el('h3', 'detail-h', '改动历史（append-only）'));
    const hb = el('div', 'prov-block');
    for (const h of hist.slice(-30)) {
      const row = el('div', 'prov-line');
      row.appendChild(el('span', 'prov-label', (h.action || '?') + ' · ' + (h.who || '—')));
      const bits = [humanTime(h.at)];
      if (h.status) bits.push(STATUS_ZH[h.status] || h.status);
      if (h.text) bits.push(h.text);
      row.appendChild(el('span', 'prov-value', bits.join(' · ')));
      hb.appendChild(row);
    }
    box.appendChild(hb);
  }

  // 产物：bytes/sha256 证据（缺失如实标）
  const arts = Array.isArray(node.artifacts) ? node.artifacts : [];
  if (arts.length) {
    box.appendChild(el('h3', 'detail-h', '产物'));
    for (const a of arts) {
      const ab = el('div', 'prov-block');
      ab.appendChild(el('div', 'detail-path', a.path || '(无路径)'));
      if (a.exists) {
        detailLine(ab, '大小', humanBytes(a.bytes) + (a.directory ? '（目录）' : ''));
        if (a.sha256) {
          const v = detailLine(ab, 'sha256', a.sha256.slice(0, 16) + '…');
          v.title = a.sha256;
          ab.appendChild(el('div', 'detail-hash', a.sha256));
        } else if (a.skipped === 'too-large') {
          detailLine(ab, 'sha256', '未算（超过 ' + humanBytes(a.limit) + '）');
        }
        if (a.mtime) detailLine(ab, 'mtime', humanTime(a.mtime));
      } else {
        detailLine(ab, '证据', '缺失（' + (a.reason || 'missing') + '）', 'bad');
      }
      box.appendChild(ab);
    }
  }

  // git：节点绑定的仓库版本 + 可展开 log
  if (node.git) {
    box.appendChild(el('h3', 'detail-h', 'git'));
    const gb = el('div', 'prov-block');
    detailLine(gb, '仓库', node.git.repo);
    detailLine(gb, '分支', node.git.branch || (node.git.detached ? '分离 HEAD' : '—'));
    detailLine(gb, 'HEAD', node.git.head || '—');
    if (node.git.commit) detailLine(gb, '最近提交', node.git.commit.short + ' · ' + node.git.commit.subject);
    const btn = el('button', 'prov-btn', '看提交历史');
    btn.onclick = async () => {
      let holder = gb.querySelector('.gitlog');
      if (!holder) { holder = el('div', 'gitlog'); gb.appendChild(holder); }
      holder.replaceChildren(el('div', 'detail-muted', '读取中…'));
      let r = gitLogCache.get(node.id);
      if (!r) {
        try { r = await fetch('/api/tree/git?node=' + encodeURIComponent(node.id)).then((x) => x.json()); }
        catch (e) { r = { ok: false, error: { message: String((e && e.message) || e) } }; }
        gitLogCache.set(node.id, r);
      }
      holder.replaceChildren();
      if (!r || !r.ok) {
        holder.appendChild(el('div', 'detail-muted', '读不到：' + ((r && r.error && r.error.message) || (r && r.reason) || '未知')));
        return;
      }
      for (const line of r.log || []) holder.appendChild(el('div', 'gitlog-line', line));
    };
    gb.appendChild(btn);
    box.appendChild(gb);
  }

  // links：把树串起来的那些连线
  const links = Array.isArray(node.links) ? node.links : [];
  if (links.length) {
    box.appendChild(el('h3', 'detail-h', '关联'));
    const lb = el('div', 'prov-block');
    for (const l of links) {
      const target = byId.get(l.to);
      const row = el('div', 'link-row');
      row.appendChild(el('span', 'link-type', l.type));
      const t = el('button', 'link-to', target ? (TYPE_ZH[target.type] || target.type) + ' · ' + target.title : l.to);
      if (target) {
        t.type = 'button';
        t.classList.add('clickable');
        t.onclick = () => selectTreeNode(target.id, t);
      } else {
        t.disabled = true;
      }
      row.appendChild(t);
      lb.appendChild(row);
    }
    box.appendChild(lb);
  }
  openTreeDetail(trigger);
}

const treeDetailClose = $('#tree-detail-close');
if (treeDetailClose) treeDetailClose.onclick = () => closeTreeDetail(true);
document.addEventListener('keydown', (event) => {
  const drawer = $('#tree-detail');
  if (event.key === 'Escape' && treeDetailIsOpen(drawer)) {
    event.preventDefault();
    event.stopPropagation();
    closeTreeDetail(true);
  }
}, true);

const treeRefreshBtn = $('#tree-refresh');
if (treeRefreshBtn) treeRefreshBtn.onclick = async () => {
  setBtnBusy(treeRefreshBtn, '刷新中…');
  try { await loadTree(); } finally { clearBtnBusy(treeRefreshBtn); }
};

// --- 索引视图：一眼导航到 联系人 / 工作树 / 消息 ---
function renderIndex() {
  const box = $('#index-overview');
  box.replaceChildren();

  const stats = el('div', 'idx-stats');
  const stat = (n, label) => { const c = el('div', 'idx-stat'); c.appendChild(el('div', 'idx-num', String(n))); c.appendChild(el('div', 'idx-label', label)); stats.appendChild(c); };
  const tc = (tree && tree.counts) || {};
  stat(index.peerCount || index.peers.length, '联系人');
  stat(tc.projects || index.projectCount || index.projects.length, '项目');
  stat(tc.tasks || index.taskCount || 0, '任务');
  stat(index.messageCount || index.messages.length, '消息');
  stat(index.approvalCount || 0, '待批准');
  box.appendChild(stats);
  box.appendChild(el('div', 'idx-updated',
    '索引更新于 ' + humanTime(index.updatedAt) + ' · 任何改动经 SSE 自动刷新'
    + ' · 自注册 ' + (index.registeredCount ?? index.peers.filter((p) => p.source === 'mcp-register').length)
    + ' · 已声明 ' + (index.declaredCount ?? index.peers.filter((p) => p.source === 'declared').length)));
  if (index.approvalCount) {
    const warn = el('div', 'approval-alert', '有 ' + index.approvalCount + ' 个 L≥3 动作在等人工授权 → 点这里去「授权」');
    warn.onclick = () => switchView('approvals');
    box.appendChild(warn);
  }

  // 状态条：有树就用树的真实分布（149 条任务），没有才退回手动项目的 taskTotals。
  const tt = (tree && tree.counts && tree.counts.byStatus) || index.taskTotals || {};
  const statusRow = el('div', 'idx-status-row');
  for (const s of ['pending', 'running', 'blocked', 'done']) {
    statusRow.appendChild(el('span', 'task-status ' + s, (STATUS_ZH[s] || s) + ' ' + (tt[s] || 0)));
  }
  box.appendChild(statusRow);

  box.appendChild(el('h2', 'idx-h', '联系人'));
  const peersBox = el('div', 'idx-peers');
  if (!index.peers.length) peersBox.appendChild(el('div', 'empty-hint', '还没有联系人：Agent 自报家门或客户端声明配置实例后会出现在这里'));
  for (const p of index.peers) {
    const card = el('div', 'idx-peer');
    card.appendChild(el('span', 'dot ' + (p.online ? 'ALIVE' : (p.source === 'declared' ? 'DECLARED' : 'UNKNOWN'))));
    const info = el('div', 'idx-peer-info');
    info.appendChild(el('div', 'cname', (p.displayName || p.name) + '（' + p.name + '）'));
    info.appendChild(el('div', 'cstate', (p.kind || 'agent') + (p.roleLabel ? ' · ' + p.roleLabel : '') + ' · ' + sourceZh(p) + (p.reach ? ' · 回调 ' + p.reach : '')));
    if (p.note) info.appendChild(el('div', 'cstate', p.note));
    if (p.capabilities && p.capabilities.length) {
      const caps = el('div', 'idx-caps');
      for (const c of p.capabilities) caps.appendChild(el('span', 'cap-chip', c));
      info.appendChild(caps);
    }
    card.appendChild(info);
    card.onclick = () => goContact(p.name);
    peersBox.appendChild(card);
  }
  box.appendChild(peersBox);

  box.appendChild(el('h2', 'idx-h', '工作树（项目 → 轮次 → 任务）'));
  if (tree) {
    const treeBox = el('div', 'idx-projects');
    const { nodes } = treeIndex(tree);
    for (const p of nodes.filter((n) => n.type === 'project')) {
      const card = el('div', 'idx-project');
      const h = el('div', 'idx-project-head');
      h.appendChild(el('span', 'project-name', p.title));
      const c = p.counts || {};
      h.appendChild(el('span', 'project-count', (c.tasks || 0) + ' 任务 · 已交付/完成 ' + (c.done || 0)));
      card.appendChild(h);
      card.appendChild(el('div', 'cstate', nodeGitLine(p.git) ? 'git ' + nodeGitLine(p.git) : '无 git 绑定'));
      card.onclick = () => goProject(p.id);
      treeBox.appendChild(card);
    }
    box.appendChild(treeBox);
    box.appendChild(el('div', 'idx-updated', '完整树在「项目」tab；机器可读入口 /api/tree（?node= 取子树，/api/tree/git 看提交历史）'));
  } else {
    box.appendChild(el('div', 'empty-hint', treeError ? '树读不出来：' + treeError : '树还没载入'));
  }

  box.appendChild(el('h2', 'idx-h', '手动项目（link project，平铺）'));
  const projBox = el('div', 'idx-projects');
  if (!index.projects.length) projBox.appendChild(el('div', 'empty-hint', '还没有手动项目（link project create 可建）'));
  for (const p of index.projects) {
    const card = el('div', 'idx-project');
    const head = el('div', 'idx-project-head');
    head.appendChild(el('span', 'project-name', p.name));
    const bs = p.byStatus || {};
    head.appendChild(el('span', 'project-count', ['pending', 'running', 'blocked', 'done'].map((s) => (STATUS_ZH[s] || s) + ' ' + (bs[s] || 0)).join(' · ')));
    card.appendChild(head);
    if (p.gitPath) card.appendChild(el('div', 'cstate', '代码目录：' + p.gitPath));
    card.appendChild(el('div', 'cstate', gitLine(p.gitStatus)));
    for (const t of (p.tasks || [])) {
      const tl = el('div', 'idx-task');
      tl.appendChild(el('span', 'task-status ' + t.status, STATUS_ZH[t.status] || t.status));
      tl.appendChild(el('span', 'task-title', t.title));
      const prov = el('span', 'idx-prov-ptr', '溯源');
      prov.title = t.provenance || '';
      tl.appendChild(prov);
      card.appendChild(tl);
    }
    projBox.appendChild(card);
  }
  box.appendChild(projBox);

  box.appendChild(el('h2', 'idx-h', '最近消息'));
  const msgBox = el('div', 'idx-messages');
  const recent = index.recentMessages && index.recentMessages.length ? index.recentMessages : index.messages.slice(-10);
  if (!recent.length) msgBox.appendChild(el('div', 'empty-hint', '还没有消息'));
  for (const m of recent.slice().reverse()) {
    const row = el('div', 'idx-msg');
    row.appendChild(el('span', 'idx-msg-meta', (m.from || '?') + ' → ' + (m.to || '?') + ' · ' + humanTime(m.at)));
    row.appendChild(el('span', 'idx-msg-text', (m.text || '').slice(0, 80)));
    row.onclick = () => goContact(m.from === 'panel' ? (m.to || GROUP) : (m.from || GROUP));
    msgBox.appendChild(row);
  }
  box.appendChild(msgBox);

  box.appendChild(el('h2', 'idx-h', '机器可读入口'));
  const ptr = el('div', 'idx-pointers');
  const pointers = index.pointers || {};
  for (const k of ['index', 'tree', 'treeGit', 'messages', 'provenance', 'events', 'approvals', 'approve']) {
    if (pointers[k]) ptr.appendChild(el('div', 'idx-ptr', k + '：' + pointers[k]));
  }
  box.appendChild(ptr);
}

// --- 授权（approvals）：待批准 + 最近审计；所有内容用 textContent，绝不 innerHTML ---
function renderApprovals() {
  const box = $('#approvals-list');
  box.replaceChildren();
  const list = Array.isArray(index.approvals) ? index.approvals : [];
  if (!list.length) {
    box.appendChild(el('div', 'empty-hint', '没有待批准动作。L3（打断）/ L4（装/卸）被拦下时会出现在这里。'));
  }
  for (const a of list) {
    const card = el('div', 'approval-card');
    const head = el('div', 'approval-head');
    appendTierBadge(head, a.tier, a.tierLabel);
    head.appendChild(el('span', 'approval-verb', a.verb || '?'));
    head.appendChild(el('span', 'approval-who', a.who || 'anonymous'));
    head.appendChild(el('span', 'approval-at', humanTime(a.at)));
    card.appendChild(head);
    card.appendChild(el('div', 'approval-summary', a.summary || '(无参数摘要)'));
    const meta = el('div', 'approval-meta');
    meta.appendChild(el('span', null, 'approvalId ' + (a.approvalId || '?')));
    meta.appendChild(el('span', null, '过期 ' + humanTime(a.exp)));
    card.appendChild(meta);
    const actions = el('div', 'approval-actions');
    const okBtn = el('button', 'approval-btn approve', '批准');
    okBtn.onclick = () => decideApprovalFromPanel(a.approvalId, 'approve', okBtn);
    const noBtn = el('button', 'approval-btn reject', '拒绝');
    noBtn.onclick = () => decideApprovalFromPanel(a.approvalId, 'reject', noBtn);
    actions.appendChild(okBtn);
    actions.appendChild(noBtn);
    card.appendChild(actions);
    box.appendChild(card);
  }

  const ab = $('#approvals-audit');
  ab.replaceChildren();
  const audit = index.audit || {};
  if (audit.path) ab.appendChild(el('div', 'idx-updated', '审计文件：' + audit.path + '（共 ' + (audit.total || 0) + ' 行；链校验见 GET /api/approvals）'));
  const recs = Array.isArray(audit.records) ? audit.records : [];
  if (!recs.length) ab.appendChild(el('div', 'empty-hint', '还没有审计记录（TREE_HOME 建立后，L0–L2 也会逐条记 allow）。'));
  for (const r of recs.slice().reverse()) {
    const row = el('div', 'audit-row');
    if (r.bad) {
      row.appendChild(el('span', 'audit-bad', '坏行'));
      row.appendChild(el('span', 'audit-verb', r.raw || ''));
      ab.appendChild(row);
      continue;
    }
    row.appendChild(el('span', 'audit-seq', '#' + (r.seq == null ? '?' : r.seq)));
    appendTierBadge(row, r.tier, 'L' + r.tier);
    row.appendChild(el('span', 'audit-decision d-' + String(r.decision || 'unknown'), r.decision || '?'));
    row.appendChild(el('span', 'audit-verb', r.verb || '?'));
    row.appendChild(el('span', 'audit-who', r.who || '?'));
    const res = r.result && typeof r.result === 'object' ? (r.result.code || (r.result.ok === false ? 'failed' : '')) : '';
    if (res) row.appendChild(el('span', 'audit-result', res));
    row.appendChild(el('span', 'audit-at', humanTime(r.at)));
    ab.appendChild(row);
  }
}

async function decideApprovalFromPanel(approvalId, decision, btn) {
  const errEl = $('#approvals-error');
  if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
  hidePanelNotice();
  const actions = btn && btn.parentElement ? btn.parentElement : null;
  const btns = actions ? [...actions.querySelectorAll('button')] : [];
  for (const b of btns) b.disabled = true;
  if (btn) btn.textContent = decision === 'approve' ? '批准中…' : '拒绝中…';
  let r;
  try {
    r = await fetch('/api/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId, decision, actor: (localStorage.getItem('agent-link-actor') || 'owner') }),
    }).then((x) => x.json());
  } catch (e) {
    r = { ok: false, error: { message: String((e && e.message) || e), next: '检查联络站进程/网络后重试' } };
  }
  if (r && r.ok) {
    showPanelNotice('已' + (decision === 'approve' ? '批准' : '拒绝') + '：' + approvalId, 'ok', 4000);
  } else {
    const msg = (r && r.error && r.error.message) || '未知错误';
    const next = (r && r.error && r.error.next) || '看联络站日志；待批准列表可能已变化';
    if (errEl) { errEl.textContent = '决定失败：' + msg + ' · 下一步：' + next; errEl.hidden = false; }
    showPanelNotice('决定失败：' + msg, 'err');
  }
  await refreshIndex();
  if (currentView === 'approvals') renderApprovals();
}

async function decideLegacyReview(task, decision, btn) {
  const err = $('#legacy-review-error');
  if (err) { err.hidden = true; err.textContent = ''; }
  if (btn) btn.disabled = true;
  let r;
  try {
    r = await fetch('/api/legacy-review', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        task, decision,
        evidence: { kind: 'human', note: decision === 'accept' ? '人工复核通过' : '已核对产物' },
        actor: (localStorage.getItem('agent-link-actor') || 'owner'),
      }),
    }).then((x) => x.json());
  } catch (e) {
    r = { ok: false, error: { message: String((e && e.message) || e) } };
  }
  if (!r || !r.ok) {
    const msg = (r && r.error && r.error.message) || '未知错误';
    if (err) { err.textContent = '复核失败：' + msg; err.hidden = false; }
    if (btn) btn.disabled = false;
    return;
  }
  await loadTree();
  await renderLegacyReview();
  await refreshIndex();
}

async function renderLegacyReview() {
  const host = $('#legacy-review-list');
  if (!host) return;
  host.replaceChildren(el('div', 'empty-hint', '正在读取复核候选…'));
  let r;
  try { r = await fetch('/api/legacy-review', { cache: 'no-store' }).then((x) => x.json()); }
  catch (e) { host.replaceChildren(el('div', 'empty-hint', '读取失败：' + String((e && e.message) || e))); return; }
  if (!r || !r.ok) { host.replaceChildren(el('div', 'empty-hint', '读取失败：' + ((r && r.error && r.error.message) || '未知'))); return; }
  const rows = Array.isArray(r.rows) ? r.rows : [];
  if (!rows.length) { host.replaceChildren(el('div', 'empty-hint', '没有待复核的历史账。')); return; }
  const groups = new Map();
  for (const row of rows) {
    const k = row.project || '(未归类)';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(row);
  }
  host.replaceChildren();
  for (const [project, list] of groups) {
    const sec = el('section', 'legacy-review-group');
    sec.appendChild(el('h3', 'legacy-review-project', project + ' · ' + list.length));
    for (const row of list) {
      const box = el('div', 'legacy-review-row');
      const main = el('div', 'legacy-review-main');
      main.appendChild(el('div', 'legacy-review-title', row.title));
      main.appendChild(el('div', 'legacy-review-meta', row.reason + (row.iteration ? ' · ' + row.iteration : '')));
      const art = (row.artifacts || []).find((a) => a && a.exists) || (row.artifacts || [])[0];
      if (art && art.path) main.appendChild(el('div', 'legacy-review-art', art.path));
      box.appendChild(main);
      const acts = el('div', 'legacy-review-actions');
      const reviewed = el('button', 'ghost-btn', '标为已核');
      reviewed.onclick = () => decideLegacyReview(row.id, 'reviewed', reviewed);
      const accept = el('button', 'approval-btn approve', '验收');
      accept.onclick = () => decideLegacyReview(row.id, 'accept', accept);
      acts.appendChild(reviewed); acts.appendChild(accept);
      box.appendChild(acts);
      sec.appendChild(box);
    }
    host.appendChild(sec);
  }
}

function switchView(view) {
  if (view !== 'task') {
    const drawer = $('#tree-detail');
    if (treeDetailIsOpen(drawer)) hideTreeDetail(drawer);
    selectedId = null;
    detailReturnFocus = null;
  }
  currentView = view;
  $('#chat-view').hidden = view !== 'chat';
  $('#task-view').hidden = view !== 'task';
  $('#index-view').hidden = view !== 'index';
  $('#legacy-review-view').hidden = view !== 'legacy-review';
  $('#approvals-view').hidden = view !== 'approvals';
  for (const b of document.querySelectorAll('.tab-btn')) b.classList.toggle('active', b.dataset.view === view);
  try { history.replaceState(null, '', '#' + (view === 'task' ? 'project' : view)); } catch { /* file:// 等不支持就忽略 */ }
  if (view === 'chat') { renderContacts(); renderChat(); }
  else if (view === 'task') { renderTreeBoard(); if (!tree) loadTree(); }
  else if (view === 'index') renderIndex();
  else if (view === 'legacy-review') { renderLegacyReview(); refreshIndex(); }
  else if (view === 'approvals') { renderApprovals(); refreshIndex(); }
}
for (const b of document.querySelectorAll('.tab-btn')) b.onclick = () => switchView(b.dataset.view);

async function loadTree() {
  try {
    const r = await apiGet('/api/tree');
    if (!r || !r.ok) { treeError = (r && r.error && r.error.message) || '接口返回异常'; tree = null; }
    else {
      tree = r;
      treeError = null;
      if (!expanded.size) for (const id of defaultExpand(tree)) expanded.add(id);
    }
  } catch (e) {
    treeError = String((e && e.message) || e);
    tree = null;
  }
  if (currentView === 'task') renderTreeBoard();
  if (currentView === 'index') renderIndex();
}

// @ 候选菜单：群聊/私聊都只往输入框里插真实 peer 名，不改变发送目标与 /api/send 语义。
const mentionMenu = createMentionMenu({
  input: $('#chat-text'),
  items: () => (index.peers || []).map((p) => ({ name: p.name, displayName: p.displayName || p.name, source: p })),
  optionHint: (it) => sourceZh(it.source),
});

$('#chat-input-bar').onsubmit = async (e) => {
  e.preventDefault();
  mentionMenu.close();
  const textEl = $('#chat-text');
  const btn = $('#chat-send-btn');
  const text = textEl.value.trim();
  if (!text) { showPanelNotice('消息是空的：先输入内容再发送', 'err', 4000); return; }
  const errEl = $('#send-error');
  errEl.hidden = true; errEl.textContent = '';
  hidePanelNotice();
  const to = currentContact === GROUP ? GROUP : currentContact;
  setBtnBusy(btn, '发送中…');
  textEl.disabled = true;
  let r;
  try {
    r = await fetch('/api/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, text }) }).then((x) => x.json());
  } catch (err) {
    r = { ok: false, error: { message: String((err && err.message) || err), next: '检查联络站进程/网络后重试' } };
  } finally {
    clearBtnBusy(btn);
    textEl.disabled = false;
  }
  if (r && r.ok) {
    const n = r.count != null ? r.count : (r.results ? r.results.filter((x) => x.ok).length : 1);
    showPanelNotice(
      '已发送' + (to === GROUP ? '（群聊）' : '') + ' → ' + to + '：投递 ' + n + ' 位'
      + (r.auditRef ? ' · 审计 #' + r.auditRef.seq + ' L' + r.tier : ''),
      'ok', 5000);
    textEl.value = '';
    mentionMenu.close();
  } else {
    const fails = r && r.results ? r.results.filter((x) => !x.ok) : [];
    const firstErr = fails.map((x) => x.error).find(Boolean);
    const msg = (r && r.error && r.error.message) || (firstErr && firstErr.message) || (fails.length ? fails.length + ' 个收件人投递失败' : '未知错误');
    const next = (r && r.error && r.error.next) || (firstErr && firstErr.next) || '看联络站日志；或稍后重试';
    errEl.textContent = '发送失败：' + msg + ' · 下一步：' + next;
    errEl.hidden = false;
    showPanelNotice('发送失败：' + msg, 'err');
  }
  await refreshIndex();
};

function applyIndex(d) {
  if (!d || !d.ok) return;
  index = d;
  renderContacts();
  if (currentView === 'chat') renderChat();
  else if (currentView === 'index') renderIndex();
  else if (currentView === 'approvals') renderApprovals();
  // 树变了（/api/index 里的 version = tree.json 的 size:mtime）才重取，不轮询。
  const v = d.tree && d.tree.version ? d.tree.version : null;
  if (v !== treeVersion) {
    treeVersion = v;
    if (currentView === 'task' || !tree) loadTree();
  }
}

async function refreshIndex() {
  try {
    const r = await apiGet('/api/index');
    if (!r || !r.ok) throw new Error((r && r.error && r.error.message) || '接口返回异常');
    applyIndex(r);
    const connEl = $('#conn-status');
    if (connEl && connEl.textContent === '读取失败') { connEl.textContent = '在线'; connEl.className = 'badge ok'; }
  } catch (e) {
    const connEl = $('#conn-status');
    if (connEl) { connEl.textContent = '读取失败'; connEl.className = 'badge err'; }
    showPanelNotice('索引读取失败：' + String((e && e.message) || e) + ' · 下一步：确认联络站进程在跑；SSE 连上后会自动恢复', 'err');
  }
}

function connectSSE() {
  const connEl = $('#conn-status');
  // 快照没有服务端，不连 SSE，也不假装在线：把时间写进徽章，读的人知道这是哪一刻的切片。
  if (SNAP) {
    const at = SNAP.at ? new Date(SNAP.at).toLocaleString('zh-CN', { hour12: false }) : '';
    if (connEl) { connEl.textContent = at ? `快照 ${at}` : '只读快照'; connEl.className = 'badge'; }
    return;
  }
  const es = new EventSource('/api/events');
  es.addEventListener('index', (e) => {
    try { applyIndex(JSON.parse(e.data)); } catch { return; }
    connEl.textContent = '在线'; connEl.className = 'badge ok';
  });
  es.onerror = () => {
    connEl.textContent = '已断开';
    connEl.className = 'badge err';
    showPanelNotice('实时通道断开：正在自动重连… 若持续，检查联络站进程是否在跑', 'err');
  };
  es.onopen = () => { connEl.textContent = '在线'; connEl.className = 'badge ok'; };
}

function initialView() {
  const h = String(location.hash || '').replace(/^#/, '');
  if (h === 'project' || h === 'task') return 'task';
  if (h === 'index') return 'index';
  if (h === 'legacy-review') return 'legacy-review';
  if (h === 'approvals') return 'approvals';
  return 'chat';
}

// 被客户端内嵌（?embed=1）：隐藏自己的大标题，避免和外壳的 Agent Link 标题重复。
try { if (new URLSearchParams(location.search).get('embed') === '1') document.body.classList.add('embed'); } catch { /* 老浏览器忽略 */ }

refreshIndex();
// 对话/索引/授权不需要等树；只有「项目」tab 要等树载入后再切，避免空白。
const initial = initialView();
if (initial === 'task') loadTree().then(() => switchView('task'));
else { loadTree(); switchView(initial); }
connectSSE();