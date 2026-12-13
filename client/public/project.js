// project.js —— 客户端原生项目页：默认全宽工作列表 + 按需科技树 + 非模态详情浮层（含节点控制台）。
// 数据走客户端同源代理 /api/tree（内部转到所选实例的联络站），不再用 iframe。
'use strict';

const $ = (s) => document.querySelector(s);
const TYPE_ZH = { root: '全部', group: '分组', project: '项目', iteration: '轮次', task: '任务', artifact: '产物', skill: '技能', milestone: '技术节点', decision: '决策', deliverable: '交付件', stump: '剪枝灰桩', fold: '折计' };
const STATUS_ZH = { pending: '待办', running: '进行中', blocked: '卡住了', done: '已交付/完成' };

function taskStatusLabel(node) {
  if (node && node.completed) return '已验收';
  if (node && (node.legacyArchived || (node.acceptance && node.acceptance.status === 'archived'))) return '历史账·已归档';
  if (node && node.delivery && node.status === 'done') return '已交付待验收';
  if (node && node.legacyDone) return '历史账·缺验收';
  return STATUS_ZH[node && node.status] || (node && node.status) || '—';
}
function reportedStatus(value) {
  const raw = value && (value.statusLabel || STATUS_ZH[value.status] || value.state);
  return raw == null ? '' : String(raw).trim();
}
const VIEW_KEY = 'agent-link-tree-view-v2';

function loadViewMode() {
  // 默认工作列表（全宽高密度）；科技树/原始树按需切换。旧键的 tech 默认不再继承。
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === 'tech' || v === 'raw' ? v : 'list';
  } catch { return 'list'; }
}

const LOCAL_NODE_KEY = 'agent-link-tree-local-nodes-v1';
const LOCAL_NODE_TYPES = new Set(['project', 'milestone', 'deliverable']);

function loadLocalNodes() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_NODE_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((v) => v && typeof v.id === 'string' && v.id.startsWith('growth:local:') && LOCAL_NODE_TYPES.has(v.type)
      && typeof v.parentId === 'string' && typeof v.title === 'string'
      && typeof v.content === 'string' && typeof v.materialHash === 'string'
      && (/^[a-f0-9]{64}$/.test(v.materialHash) || /^[a-f0-9]{8}$/.test(v.materialHash))).slice(-500).map((v) => ({
      schema: 1, id: v.id, type: v.type, parentId: v.parentId,
      parentTitle: typeof v.parentTitle === 'string' ? v.parentTitle : '',
      title: v.title.slice(0, 200), content: v.content.slice(0, 20000),
      owner: typeof v.owner === 'string' ? v.owner.slice(0, 100) : '',
      acceptance: typeof v.acceptance === 'string' ? v.acceptance.slice(0, 4000) : '',
      materialHash: v.materialHash, materialSource: v.materialSource === 'fnv-fallback' ? 'fnv-fallback' : 'sha256',
      createdAt: typeof v.createdAt === 'string' ? v.createdAt : new Date().toISOString(),
    }));
  } catch { return []; }
}

function saveLocalNodes() {
  try { localStorage.setItem(LOCAL_NODE_KEY, JSON.stringify(state.localNodes)); return true; }
  catch { return false; }
}

async function localNodeMaterial(input) {
  const material = JSON.stringify({
    schema: 1, parentId: input.parentId, parentTitle: input.parentTitle,
    type: input.type, title: input.title, content: input.content,
    owner: input.owner, acceptance: input.acceptance,
  });
  if (globalThis.crypto && globalThis.crypto.subtle && typeof globalThis.crypto.subtle.digest === 'function') {
    try {
      const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
      return { materialHash: Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join(''), materialSource: 'sha256' };
    } catch { /* 浏览器拒绝 Web Crypto 时显式回退并标注 */ }
  }
  return { materialHash: fnv1a(material), materialSource: 'fnv-fallback' };
}

const state = {
  instance: null,
  tree: null,
  human: null,
  aggregate: null,
  overview: null,
  focusGraph: false,
  causalFocus: null,
  fullExpand: false,
  causalReturn: null,
  expanded: new Set(),
  techExpanded: new Set(),
  localNodes: loadLocalNodes(),
  viewMode: loadViewMode(),
  selectedId: null,
  growthProjectLayer: true,
  loading: false,
  error: null,
  console: { nodeId: null, loading: false, data: null, error: null, draft: '', note: '' },
  detailReturnFocus: null,
  detailReturnFocusSig: null,
};

// 「全部实例」聚合只读视图：instance==='__all__'。单实例路径完全不变。
function isAgg() { return state.instance === '__all__'; }
function aggEntries() { return (state.aggregate && state.aggregate.instances) || []; }
function defaultAggExpand() {
  return new Set(['agg:root', ...aggEntries().map((entry) => 'agg:' + entry.name)]);
}

// 口径契约：真实树项目、人工补建、会话索引与树内溯源分开；缺失会话索引保持 null。
function countObjects(nodes, declaredSessions = null) {
  const counts = {
    projects: 0, treeProjects: 0, humanProjects: 0, derivedProjects: 0,
    milestones: 0, done: 0, sessions: null, sessionRefs: 0,
  };
  for (const node of nodes || []) {
    if (node.type === 'project' || node.derivedProject) counts.projects += 1;
    if (node.type === 'project' && node.treeProject) counts.treeProjects += 1;
    if (node.type === 'project' && node.humanProject) counts.humanProjects += 1;
    if (node.derivedProject) counts.derivedProjects += 1;
    if (node.type === 'milestone') {
      counts.milestones += 1;
      if (node.status === 'done') counts.done += 1;
    }
    if (node.sessionId) counts.sessionRefs += 1;
  }
  if (declaredSessions != null) counts.sessions = Math.max(0, Number(declaredSessions) || 0);
  return counts;
}

function activeExpanded() { return state.viewMode === 'tech' ? state.techExpanded : state.expanded; }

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
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function defaultExpand(tree) {
  const nodes = (tree && tree.nodes) || [];
  const set = new Set(['root']);
  const groups = nodes.filter((n) => n.type === 'group');
  if (groups.length) {
    const main = groups.find((g) => g.groupKind === 'main') || groups[0];
    set.add(main.id);
  } else {
    for (const n of nodes) if (n.type === 'project') set.add(n.id);
  }
  return set;
}

// 单实例列表视图的展开种子：节点来自聚合（id 带 <实例>:: 前缀），展开到本实例的主分组/项目层。
function listExpandSeed(instance, nodes) {
  const set = new Set(['agg:root', 'agg:' + instance]);
  const own = (nodes || []).filter((n) => n.instance === instance && n.role !== 'instance');
  const groups = own.filter((n) => n.type === 'group');
  if (groups.length) set.add((groups.find((g) => g.groupKind === 'main') || groups[0]).id);
  else for (const n of own) if (n.type === 'project') set.add(n.id);
  return set;
}

async function open(instance) {
  if (!instance) return;
  if (state.instance && state.instance !== instance) {
    state.expanded = new Set();
    state.techExpanded = new Set();
    state.causalFocus = null;
    state.fullExpand = false;
    state.causalReturn = null;
    state.selectedId = null;
    state.growthProjectLayer = true;
    state.tree = null;
    state.human = null;
    state.aggregate = null;
    state.overview = null;
    const host = $('#native-tree');
    if (host) host.replaceChildren();
    const tools = $('#native-tree-tools');
    if (tools) tools.replaceChildren();
  }
  state.instance = instance;
  if (!state.expanded.size) state.expanded = defaultExpand(state.tree);
  await load();
}

async function load() {
  if (!state.instance) return;
  state.loading = true;
  state.error = null;
  renderStats();
  renderTreeSub();
  renderDetail(null);
  try {
    if (isAgg()) {
      const source = identitySourceApi();
      const [r] = await Promise.all([
        fetch('/api/tree-all', { cache: 'no-store' }).then((x) => x.json()),
        source ? source.loadIdentitySource() : Promise.resolve(),
      ]);
      if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '聚合树接口返回异常');
      state.aggregate = r;
      state.overview = null;
      state.focusGraph = false;
      state.tree = null;
      state.human = null;
      const def = defaultAggExpand();
      state.expanded = new Set([...def, ...state.expanded]);
      state.techExpanded = new Set([...def, ...state.techExpanded]);
      if (state.selectedId && !activeNode(state.selectedId)) state.selectedId = null;
      renderAll();
      return;
    }
    const source = identitySourceApi();
    const [r, ov] = await Promise.all([
      fetch('/api/tree-all', { cache: 'no-store' }).then((x) => x.json()),
      fetch('/api/overview?instance=' + encodeURIComponent(state.instance), { cache: 'no-store' }).then((x) => x.json()).catch(() => null),
      source ? source.loadIdentitySource() : Promise.resolve(),
    ]);
    if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '聚合树接口返回异常');
    state.aggregate = r;
    state.overview = ov && ov.ok ? ov : null;
    state.focusGraph = true;
    const entry = (r.instances || []).find((x) => x.name === state.instance) || null;
    state.tree = entry && entry.ok ? entry.tree : null;
    state.human = entry && entry.tree && entry.tree.human && Array.isArray(entry.tree.human.projects) ? entry.tree.human : null;
    const ft = buildFocusTree();
    // 聚焦+上下文：只展开本实例，关联实例保持收起的头部（计数+徽标），避免整屏重排与长线。
    const exp = state.viewMode === 'list'
      ? [...listExpandSeed(state.instance, ft.nodes)]
      : ft.nodes.filter((n) => n.type === 'group' && (n.id === 'agg:root' || n.instance === state.instance)).map((n) => n.id);
    state.expanded = new Set(exp);
    state.techExpanded = new Set(exp);
    if (state.selectedId && !activeNode(state.selectedId)) state.selectedId = null;
    renderAll();
  } catch (e) {
    state.error = String((e && e.message) || e);
    state.tree = null;
    renderAll();
  } finally {
    state.loading = false;
    renderTreeSub();
  }
}

function renderNativeAttention() {
  const host = $('#native-attention');
  if (!host) return;
  const list = state.overview && Array.isArray(state.overview.attention) ? state.overview.attention : [];
  if (!list.length) { host.hidden = true; host.replaceChildren(); return; }
  host.hidden = false;
  host.replaceChildren();
  const head = el('div', 'native-attention-head', '待我处理 ' + list.length);
  host.appendChild(head);
  for (const a of list.slice(0, 3)) {
    const row = el('div', 'native-attention-item' + (a.severity === 'error' ? ' error' : ''));
    row.appendChild(el('span', 'native-attention-title', a.title || a.kind || '待处理'));
    if (a.count) row.appendChild(el('span', 'native-attention-count', String(a.count)));
    if (a.action) row.appendChild(el('span', 'native-attention-action', a.action));
    host.appendChild(row);
  }
  if (list.length > 3) host.appendChild(el('div', 'native-attention-more', '还有 ' + (list.length - 3) + ' 条，见联络站'));
}

function renderAll() {
  renderNativeAttention();
  renderStats();
  renderTreeSub();
  renderQuarantine();
  renderTree();
  const node = state.selectedId ? activeNode(state.selectedId) : null;
  renderDetail(node);
  if (isAgg() || state.causalFocus || state.fullExpand) { disconnectConsoleSSE(); renderConsole(null); return; }
  openConsoleFor(node);
  connectConsoleSSE(state.instance);
}

function nodeById(id) {
  return ((state.tree && state.tree.nodes) || []).find((n) => n.id === id) || null;
}

function activeNode(id) {
  if (!id) return null;
  if (state.causalFocus || state.fullExpand || isAgg() || state.focusGraph) {
    const t = currentTreeData();
    return t.nodes.find((n) => n.id === id) || null;
  }
  if (state.viewMode === 'tech') {
    const hit = buildGrowthTree().nodes.find((n) => n.id === id);
    if (hit) return hit;
    const raw = nodeById(id);
    if (raw) return { ...raw, human: true, fallback: true };
    return null;
  }
  return nodeById(id);
}

// 全局图（单实例入口）里的节点 id 带实例前缀（local::p:…），联络站只认树里的原始 id（origId）；
// 别的实例的节点不归本面板控制台管，返回 null 由调用方给说明，避免误打到本实例的同名节点。
// 合成节点（聚合根 agg:…、技术树分段 h:…）不在联络站的树里，也不拿它们去查控制台。
function consoleNodeId(node) {
  if (!node) return null;
  if (node.consoleAllowed === false) return null;
  if (node.instance && node.instance !== state.instance) return null;
  if (node.type === 'milestone') return node.projectId || null;
  const id = node.origId || node.id || null;
  if (!id || /^(agg:|h:|growth:)/.test(id)) return null;
  return id;
}

function renderAggStats(box) {
  if (!state.aggregate) {
    box.appendChild(el('div', 'native-meta', state.loading ? '正在读取各实例项目树…' : '还没有数据'));
    return;
  }
  const t = buildAggregateTree();
  const entries = aggEntries();
  const panels = entries.filter((e) => e.transport !== 'registry');
  const registry = entries.filter((e) => e.transport === 'registry');
  const deliverable = registry.filter((e) => e.deliverable).length;
  const grid = el('div', 'wb-chips');
  const stat = (n, label) => { const b = el('span', 'wb-chip'); b.appendChild(el('b', null, String(n == null ? '—' : n))); b.appendChild(el('span', null, label)); grid.appendChild(b); };
  stat(t.meta.reachable + '/' + panels.length, '联络站在线');
  stat(t.meta.treeProjects, '真实树项目');
  stat(t.meta.projects, '聚合/派生项目');
  if (state.viewMode !== 'list') { stat(t.meta.milestones, '聚合技术节点'); stat(t.meta.done, '已完成'); }
  if (registry.length) stat(deliverable + '/' + registry.length, '注册成员可投递');
  box.appendChild(grid);
  appendTreeSource(box, localAggregateTree(), '__all__');
  // 每个实例的在线/离线由下面的离线原因行与树上的实例卡片表达，这里不再逐实例罗列。
  const offline = panels.filter((e) => !e.ok && e.status !== 'unknown');
  if (offline.length) {
    box.appendChild(el('div', 'native-meta native-meta-warn', '离线：' + offline.map((e) => (e.label || e.name) + '（' + ((e.error && (e.error.code || e.error.message)) || e.statusLabel || '未知') + '）').join(' · ')));
  }
  const unknown = panels.filter((e) => !e.ok && e.status === 'unknown');
  if (unknown.length) {
    box.appendChild(el('div', 'native-meta', '待证实：' + unknown.map((e) => (e.label || e.name) + ' — ' + ((e.error && e.error.message) || e.statusLabel || '未知')).join('；')));
  }
  // 口径与「聚合只读」的说明归入「来源与说明」折叠，不在头部占用常驻行。
}

function renderStatsBody() {
  const box = $('#native-stats');
  if (!box) return;
  box.replaceChildren();
  if (state.error) {
    const b = el('div', 'native-meta native-meta-warn');
    b.textContent = '树读不出来：' + state.error;
    box.appendChild(b);
    return;
  }
  if (state.causalFocus || state.fullExpand) {
    const t = currentTreeData();
    const cs = t.causalStats || {};
    const grid = el('div', 'wb-chips');
    const stat = (n, label) => { const b = el('span', 'wb-chip'); b.appendChild(el('b', null, String(n == null ? '—' : n))); b.appendChild(el('span', null, label)); grid.appendChild(b); };
    stat(t.meta.causalNodes || 0, '链上节点'); stat(t.meta.causalEdges || 0, '因果边');
    stat(cs.upstream || 0, '上游'); stat(cs.downstream || 0, '下游');
    box.appendChild(grid);
    box.appendChild(el('div', 'native-meta', state.causalFocus
      ? '因果链：左侧是上游前置（因），右侧是下游后继（果）；箭头方向即因果方向。点任意链上节点可换链。'
      : '因果全景：全部项目/派生项目/素材按因果深度重排；正交边逐条绘制，箭头即方向。'));
    return;
  }
  if (isAgg()) { renderAggStats(box); return; }
  if (state.focusGraph) {
    const t = buildFocusTree();
    const grid = el('div', 'wb-chips');
    const stat = (n, label) => { const b = el('span', 'wb-chip'); b.appendChild(el('b', null, String(n == null ? '—' : n))); b.appendChild(el('span', null, label)); grid.appendChild(b); };
    stat(t.meta.treeProjects == null ? t.meta.projects : t.meta.treeProjects, '真实树项目'); stat(t.meta.projects, '聚合/派生项目'); stat(t.meta.milestones, '技术节点'); stat(t.meta.done, '已完成');
    box.appendChild(grid);
    box.appendChild(el('div', 'native-meta', '全局图（单实例入口只控制默认展开哪个实例）；不再做实例过滤，点项目进入因果链。'));
    return;
  }
  if (!state.tree) {
    box.appendChild(el('div', 'native-meta', state.loading ? '正在读取项目树…' : '还没有数据'));
    return;
  }
  const statGrid = () => {
    const grid = el('div', 'wb-chips');
    const stat = (n, label) => {
      const b = el('span', 'wb-chip');
      b.appendChild(el('b', null, String(n == null ? '—' : n)));
      b.appendChild(el('span', null, label));
      grid.appendChild(b);
    };
    return { grid, stat };
  };
  if (state.viewMode === 'tech') {
    const ht = buildHumanTree();
    const { grid, stat } = statGrid();
    stat(ht.meta.treeProjects, '真实树项目'); stat(ht.meta.projects, '人工/补建口径项目'); stat(ht.meta.milestones, '技术节点'); stat(ht.meta.done, '已完成');
    box.appendChild(grid);
    box.appendChild(el('div', 'native-meta', '技术视图只显示项目、技术节点和当前完成情况；任务单号、房间号与流水记录留在后台 Git，可切到「原始视图」查看。'));
    appendTreeSource(box, state.tree, state.instance);
    box.appendChild(el('div', 'native-meta', '关系图例：依赖=左→右分层 · 并入/退役=卡片徽标并置灰 · 外援=独立道与独立色。'));
    if (!ht.meta.available) box.appendChild(el('div', 'native-meta', '这个实例还没有人工整理的技术节点（human-tree.json 缺失），先显示项目清单。'));
    return;
  }
  const t = state.tree;
  const c = t.counts || {};
  const { grid, stat } = statGrid();
  stat(c.projects, '项目'); stat(c.iterations, '轮次'); stat(c.tasks, '任务');
  stat(c.done, '已交付/完成'); stat((t.nodes || []).filter((n) => n.type === 'task' && n.acceptance && n.acceptance.status === 'accepted').length, '已验收'); stat(c.artifacts, '产物'); stat(c.skills, '技能');
  box.appendChild(grid);
  const archived = (t.nodes || []).filter((n) => n.type === 'task' && n.acceptance && n.acceptance.status === 'archived').length;
  if (archived) box.appendChild(el('div', 'native-meta', '账务：' + archived + ' 条旧账已归档，不占待处理，也不冒充验收；需要时按项目补验收'));
  const groups = (t.nodes || []).filter((n) => n.type === 'group');
  if (groups.length) box.appendChild(el('div', 'native-meta', '分类：' + groups.map((g) => g.title).join(' · ')));
  const head = t.repo && t.repo.git;
  appendTreeSource(box, t, state.instance);
  box.appendChild(el('div', 'native-meta', '真源：' + ((t.registry && t.registry.available) ? t.registry.path : 'registry.md 不可读')));
  box.appendChild(el('div', 'native-meta', '代码仓库：' + (t.repo ? t.repo.path : '?') + (head ? ' · ' + (head.branch || 'detached') + ' @' + String(head.head || '').slice(0, 7) : ' · git 不可用')));
  const ent = t.entries;
  box.appendChild(el('div', 'native-meta', ent && ent.available ? '活实录：' + (ent.lines || 0) + ' 行 / 折叠 ' + (ent.folded || 0) + ' 条' : '活实录：还没有写入'));
}

// 概览压缩：chips 一行可见；来源/说明类 meta 折进 details（警告与首行实例状态保持可见）。
function renderStats() {
  renderStatsBody();
  const box = $('#native-stats');
  if (!box) return;
  const metas = Array.from(box.querySelectorAll(':scope > .native-meta'));
  const keep = metas.filter((m, i) => i === 0 || m.classList.contains('native-meta-warn'));
  const fold = metas.filter((m) => !keep.includes(m));
  if (fold.length) {
    const d = el('details', 'wb-meta');
    d.appendChild(el('summary', null, '来源与说明'));
    for (const m of fold) d.appendChild(m);
    box.appendChild(d);
  }
}

function renderTreeSub() {
  const sub = $('#native-tree-sub');
  if (!sub) return;
  if (state.loading) { sub.textContent = '读取中…'; return; }
  if (state.error) { sub.textContent = '读取失败'; return; }
  if (state.causalFocus) {
    const t = currentTreeData();
    const cs = t.causalStats || {};
    sub.textContent = '因果链 · 上游 ' + (cs.upstream || 0) + ' / 下游 ' + (cs.downstream || 0) + ' · ' + (t.meta.causalNodes || 0) + ' 节点 / ' + (t.meta.causalEdges || 0) + ' 边';
    return;
  }
  if (state.fullExpand) {
    const t = currentTreeData();
    sub.textContent = '因果全景 · ' + (t.meta.causalNodes || 0) + ' 节点 / ' + (t.meta.causalEdges || 0) + ' 边';
    return;
  }
  if (isAgg()) {
    if (!state.aggregate) { sub.textContent = ''; return; }
    // 聚合模式下这一行与下方胶囊指标完全重复，留空；异常由「离线原因」单独一行表达。
    const t = buildAggregateTree();
    sub.textContent = '';
    return;
  }
  if (state.focusGraph) {
    const t = buildFocusTree();
    sub.textContent = (state.instance || '') + ' · 全局图 · 真实树 ' + (t.meta.treeProjects == null ? t.meta.projects : t.meta.treeProjects) + ' 项目 / 聚合 ' + t.meta.projects + ' 项目 / ' + t.meta.milestones + ' 技术节点';
    return;
  }
  if (!state.tree) { sub.textContent = ''; return; }
  if (state.viewMode === 'tech') {
    const tree = buildHumanTree();
    sub.textContent = (state.instance || '') + ' · ' + tree.meta.treeProjects + '/' + tree.meta.projects + ' 项目（真实树/项目口径） / ' + tree.meta.milestones + ' 技术节点';
    return;
  }
  sub.textContent = (state.instance || '') + ' · ' + ((state.tree.nodes || []).length) + ' 节点';
}

function humanStatus(ms) {
  if (!ms.length) return null;
  if (ms.some((m) => m.status === 'blocked')) return 'blocked';
  if (ms.some((m) => m.status === 'running')) return 'running';
  if (ms.every((m) => m.status === 'done')) return 'done';
  return 'pending';
}

const SHORT_PROJECT = {
  'agent-link（Agent 的微信）': 'agent-link',
  '三实例工作流（WF）': '三实例工作流',
  '磁盘卫生（DISK / wsindex）': '磁盘卫生',
  '日报（DAILY）': '日报',
  '读书（READING）': '读书',
  '管理面板（PANEL）': '管理面板',
  '三实例通信（COMM）': '三实例通信',
  '跨端桥（W4）': '跨端桥',
  '对话技能（DIALOGUE-CRAFT / FIX1）': '对话技能',
  '路由器（ROUTER / FIX1）': '路由器',
  'Humanism 人文适配（+FIX1）': 'Humanism 人文适配',
  '其他记录（registry 未归类）': '其他记录',
  'Aider repo-map（外援参考）': 'Aider repo-map',
};

function depsOf(p) {
  if (Array.isArray(p.dependsOn) && p.dependsOn.length) return p.dependsOn;
  return Array.isArray(p.prereq) ? p.prereq : [];
}

function humanProjectNode(p, raw) {
  const id = p.id || (raw && raw.id) || 'hp:' + p.title;
  const ms = p.milestones || [];
  return {
    id,
    type: 'project',
    title: SHORT_PROJECT[p.title] || p.title,
    fullTitle: p.title,
    status: p.status || humanStatus(ms) || (raw && raw.status) || null,
    summary: p.summary,
    children: ms.map((m) => `hm:${id}/${m.id}`),
    counts: { milestones: ms.length, done: ms.filter((m) => m.status === 'done').length },
    human: true,
    treeProject: Boolean(raw),
    humanProject: true,
    kind: p.kind || null,
    dependsOn: depsOf(p),
    prereq: depsOf(p),
    inheritedInto: Array.isArray(p.inheritedInto) ? p.inheritedInto : [],
    supersededBy: Array.isArray(p.supersededBy) ? p.supersededBy : [],
    retired: p.retired === true,
    retiredReason: p.retiredReason || null,
    orderAt: p.orderAt || null,
    external: Boolean(p.origin && p.origin.kind === 'external'),
    origin: p.origin || null,
    rawProject: raw || null,
  };
}

function humanMilestoneNode(p, m, pid) {
  const projectId = pid || p.id || 'hp:' + p.title;
  return {
    id: `hm:${projectId}/${m.id}`,
    parentId: projectId,
    type: 'milestone',
    title: m.title,
    status: m.status,
    summary: m.summary,
    points: m.points || [],
    metrics: m.metrics || [],
    evidence: m.evidence || [],
    at: m.at,
    human: true,
    projectId,
    projectTitle: p.title,
    retired: m.retired === true,
    retiredReason: m.retiredReason || null,
    counts: { points: (m.points || []).length },
  };
}

function buildHumanTree() { return buildHumanTreeFor(state.tree, state.human); }

function buildHumanTreeFor(treePayload, humanPayload) {
  const list = (humanPayload && humanPayload.projects) || [];
  const rawProjects = ((treePayload && treePayload.nodes) || []).filter((n) => n.type === 'project');
  const rawById = new Map(rawProjects.map((n) => [n.id, n]));
  const rawByTitle = new Map(rawProjects.map((n) => [n.title, n]));
  const nodes = [];
  const root = { id: 'h:root', parentId: null, type: 'root', title: '技术树', children: [] };
  // 关系感知布局：不再按 kind 平铺分道，而是分「主干 / 独立 / 外援」三段；
  // 具体层级（前置→后继）由 tree-tech 的 buildLayeredLayout 按 dependsOn/inheritedInto 计算。
  const trunk = { id: 'h:g:trunk', parentId: 'h:root', type: 'group', groupKind: 'main', role: 'band', band: 'trunk', title: '主干与依赖（下→上：前置→后继）', children: [] };
  const free = { id: 'h:g:free', parentId: 'h:root', type: 'group', groupKind: 'archive', role: 'band', band: 'free', title: '独立项目（未证实前置）', children: [] };
  const ext = { id: 'h:g:ext', parentId: 'h:root', type: 'group', groupKind: 'ext', role: 'band', band: 'ext', title: '外援技术（外来源头）', children: [] };
  const used = new Set();
  const entries = [];
  for (const p of list) {
    const raw = rawById.get(p.id) || rawByTitle.get(p.title) || null;
    if (raw) used.add(raw.id);
    entries.push({ p, node: humanProjectNode(p, raw) });
  }
  entries.sort((a, b) => (a.p.order == null ? 999 : a.p.order) - (b.p.order == null ? 999 : b.p.order));
  const referenced = new Set();
  for (const { p } of entries) {
    for (const t of depsOf(p)) referenced.add(t);
    for (const t of (p.inheritedInto || [])) referenced.add(t);
    for (const t of (p.supersededBy || [])) referenced.add(t);
  }
  const place = (group, x) => {
    x.node.parentId = group.id;
    x.node.relationLayout = true;
    group.children.push(x.node.id);
    nodes.push(x.node);
    // 里程碑仍留在数据里给右侧详情用；关系图默认只画项目层，避免撑破层级。
    for (const m of (x.p.milestones || [])) nodes.push(humanMilestoneNode(x.p, m, x.node.id));
  };
  for (const x of entries) {
    const external = Boolean(x.p.origin && x.p.origin.kind === 'external');
    if (external) { place(ext, x); continue; }
    const connected = depsOf(x.p).length || (x.p.inheritedInto || []).length || (x.p.supersededBy || []).length || referenced.has(x.p.title);
    place(connected ? trunk : free, x);
  }
  for (const raw of rawProjects) {
    if (used.has(raw.id)) continue;
    const pn = {
      id: raw.id, parentId: free.id, type: 'project', title: raw.title,
      status: raw.status, children: [], human: true, fallback: true, relationLayout: true, rawProject: raw,
      treeProject: true, humanProject: false,
      counts: { milestones: 0, tasks: (raw.counts && raw.counts.tasks) || 0 },
    };
    free.children.push(pn.id);
    nodes.push(pn);
  }
  for (const group of [trunk, free, ext]) {
    if (!group.children.length) continue;
    root.children.push(group.id);
    nodes.push(group);
  }
  const projects = nodes.filter((n) => n.type === 'project');
  return {
    roots: ['h:root'],
    layoutMode: 'relations',
    nodes: [root, ...nodes],
    meta: {
      projects: projects.length,
      treeProjects: rawProjects.length,
      humanProjects: list.length,
      supplementalProjects: projects.length - rawProjects.length,
      milestones: nodes.filter((n) => n.type === 'milestone').length,
      done: nodes.filter((n) => n.type === 'milestone' && n.status === 'done').length,
      available: Boolean(humanPayload && humanPayload.available),
    },
  };
}

// 聚合树：合成根 → 每实例一个分组 → 该实例自己的子树（技术视图用人工树，原始视图用 raw）。
// 所有 id 加 `<实例>::` 前缀避免跨实例撞 id；每个节点带 instance/origId，供徽标与「进入实例」跳转。
function ownerKindOf(entry) {
  if (!entry) return '未知';
  if (entry.name === 'local') return '本机树源';
  if (entry.name === 'linux') return '远端';
  const source = globalThis.AgentLinkSource;
  const identity = source && source.machineIdentityFor(entry.name);
  if (identity && identity.instance === entry.name) return '本机实例身份';
  return entry.ok ? '已接入' : '未上报';
}

function identitySourceApi() {
  return globalThis.AgentLinkSource || null;
}

function localAggregateTree() {
  const entry = aggEntries().find((item) => item.name === 'local');
  return entry && entry.ok ? entry.tree : null;
}

function appendTreeSource(box, tree, instance) {
  const source = identitySourceApi();
  if (!source) return;
  const view = source.treeSourceView(tree, instance);
  box.appendChild(el('div', view.ok ? 'native-meta' : 'native-meta native-meta-warn', view.text));
  if (view.warning) box.appendChild(el('div', 'native-meta native-meta-warn', view.warning));
}

function buildAggregateTree() {
  const root = { id: 'agg:root', parentId: null, type: 'root', title: state.viewMode === 'tech' ? '全部项目' : '全部数据', children: [] };
  const nodes = [root];
  // 全局项目索引：跨全部实例解析关系，不再按实例画地为牢。
  const globalByTitle = new Map();
  const globalByNs = new Map();
  const prepared = [];
  const prepByEntry = new Map();
  for (const entry of aggEntries()) {
    if (!entry.ok || !entry.tree) continue;
    const human = entry.tree.human && Array.isArray(entry.tree.human.projects) ? entry.tree.human : null;
    const sub = state.viewMode === 'tech' ? buildHumanTreeFor(entry.tree, human) : entry.tree;
    const NS = entry.name + '::';
    const projects = (sub.nodes || []).filter((n) => n.type === 'project');
    const recs = [];
    for (const n of projects) {
      const title = String(n.title == null ? '' : n.title).trim();
      const fullTitle = String(n.fullTitle == null ? n.title : n.fullTitle).trim();
      const summary = String(n.summary == null ? '' : n.summary).trim();
      const rec = { id: NS + n.id, instance: entry.name, node: n, title, fullTitle, summary };
      recs.push(rec);
      globalByNs.set(rec.id, rec);
      for (const key of new Set([title, fullTitle].filter(Boolean))) {
        if (!globalByTitle.has(key)) globalByTitle.set(key, []);
        globalByTitle.get(key).push(rec);
      }
    }
    const item = { entry, sub, NS, recs, rawById: new Map(((entry.tree && entry.tree.nodes) || []).map((node) => [node.id, node])) };
    prepared.push(item);
    prepByEntry.set(entry, item);
  }
  const recBrief = (r) => ({ instance: r.instance, title: r.fullTitle || r.title, id: r.id });
  const resolveRef = (ref, ownInstance) => {
    const s = String(ref == null ? '' : ref).trim();
    if (!s) return { unresolved: true };
    const m = s.match(/^([^:]+)::(.+)$/);
    if (m) {
      const exact = globalByNs.get(m[1] + '::' + m[2].trim());
      if (exact) return { id: exact.id, rec: exact, explicit: true };
      const hits = (globalByTitle.get(m[2].trim()) || []).filter((r) => r.instance === m[1]);
      if (hits.length === 1) return { id: hits[0].id, rec: hits[0], explicit: true };
      return hits.length > 1 ? { ambiguous: hits.map(recBrief) } : { unresolved: true, explicit: true };
    }
    // 本实例优先：避免同一标题在多实例出现时把本地边误判为歧义。
    const ownHits = (globalByTitle.get(s) || []).filter((r) => r.instance === ownInstance);
    if (ownHits.length === 1) return { id: ownHits[0].id, rec: ownHits[0], own: true };
    if (ownHits.length > 1) return { ambiguous: ownHits.map(recBrief) };
    const hits = globalByTitle.get(s) || [];
    const uniq = [...new Map(hits.map((r) => [r.id, r])).values()];
    if (uniq.length === 1) return { id: uniq[0].id, rec: uniq[0] };
    if (uniq.length > 1) return { ambiguous: uniq.map(recBrief) };
    return { unresolved: true };
  };

  let derivedSessionProjects = 0;
  let sessionTechNodes = 0;
  let indexedSessions = 0;
  const sessionIndexMissing = [];
  const treeProjectsByInstance = {};
  const humanProjectsByInstance = {};
  const supplementalProjectsByInstance = {};
  const treeSessionRefsByInstance = {};
  const normT = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9一-鿿]+/g, ' ');
  const DATE_WS = /20\d\d-\d\d-\d\d/;
  const PROJECT_TITLE = /视频|介绍片|工程|项目|研究|方案|设计/;
  const isKeyProject = (s) => {
    const arts = Array.isArray(s.artifacts) ? s.artifacts : [];
    const total = Number(s.artifactTotal || arts.length || 0);
    if (!total) return false;
    if (DATE_WS.test(s.space || '') && PROJECT_TITLE.test(s.title || '')) return true;
    return total >= 50 && PROJECT_TITLE.test(s.title || '');
  };
  for (const entry of aggEntries()) {
    const sess = entry.sessions;
    const sessionIndexed = Boolean(sess && sess.ok);
    const sessList = [...((sess && sess.samples) || [])];
    for (const x of ((sess && sess.linked) || [])) { if (x && x.id && !sessList.some((y) => y.id === x.id)) sessList.push(x); }
    const declaredSessions = sessionIndexed ? Number(sess.total == null ? sessList.length : sess.total) || 0 : null;
    if (!sessionIndexed) sessionIndexMissing.push(entry.name);
    else indexedSessions += declaredSessions;
    const sessionSamples = sessList.map((s) => ({
      id: s.id, sessionId: s.id, title: s.title || '(无标题会话)',
      status: s.state === 'working' ? 'running' : (s.state === 'terminated' ? 'done' : null),
      state: s.state || null, time: s.updatedAt || s.at || s.createdAt || null,
      space: s.space || null, archived: Boolean(s.archived),
      artifactTotal: Number(s.artifactTotal || (Array.isArray(s.artifacts) ? s.artifacts.length : 0)) || 0,
    }));
    if (!entry.ok || !entry.tree) {
      const gId = 'agg:' + entry.name;
      const code = (entry.error && entry.error.code) || entry.statusLabel || 'NO_PANEL';
      const source = identitySourceApi();
      const contributions = source ? source.contributionView(entry.name) : null;
      const machineIdentity = source ? source.machineIdentityFor(entry.name) : null;
      const treeSource = source && (entry.name === 'local' || (machineIdentity && machineIdentity.instance === entry.name))
        ? source.treeSourceView(localAggregateTree(), '__all__') : null;
      const hasContribution = Boolean(contributions && contributions.nodes > 0);
      const summary = code !== 'NO_PANEL'
        ? '项目树读取失败 · ' + code
        : hasContribution
          ? '无独立联络站 · 树贡献 ' + contributions.nodes + ' 节点/' + contributions.projects + ' 项目'
          : contributions
            ? '无独立联络站 · 零树贡献（仅可投递）'
            : '无独立联络站 · 树贡献待证实（仅可投递）';
      const g = {
        id: gId, parentId: 'agg:root', type: 'group', role: 'instance', human: true,
        groupKind: 'archive', title: entry.label || entry.name, instance: entry.name,
        ownerKind: ownerKindOf(entry), origId: null, children: [],
        counts: countObjects([], declaredSessions), sessionSamples,
        treeUnavailable: true, noPanel: code === 'NO_PANEL' && Boolean(contributions && contributions.nodes === 0),
        contributions, machineIdentity, treeSourceText: treeSource && treeSource.text,
        sourceWarning: treeSource && treeSource.warning,
        summary,
        status: entry.status || null, statusLabel: entry.statusLabel || null,
        note: (entry.detail && entry.detail.message) || (entry.error && entry.error.message) || entry.note || null,
      };
      root.children.push(gId);
      nodes.push(g);
      const links = (entry.sessionLinks && Array.isArray(entry.sessionLinks.edges)) ? entry.sessionLinks.edges : [];
      const linkedSessionIds = new Set();
      for (const e of links) { if (e && e.from) linkedSessionIds.add(e.from); if (e && e.to) linkedSessionIds.add(e.to); }
      const projIdx = nodes.filter((n) => n.type === 'project').map((p) => ({ al: /agent\s*link/.test(normT(p.title)), tokens: normT(p.title).split(' ').filter((x) => x.length >= 3) }));
      const matchProj = (t) => { const st = normT(t); return projIdx.some(({ al, tokens }) => (al && /agent\s*link/.test(st)) || tokens.some((tok) => st.includes(tok))); };
      for (const s of sessionSamples) {
        if (isKeyProject(s)) derivedSessionProjects += 1;
        const keySession = !isKeyProject(s) && (linkedSessionIds.has(s.id) || (s.artifactTotal === 0 && matchProj(s.title)));
        if (isKeyProject(s) || keySession) sessionTechNodes += 1;
      }
      continue;
    }
    const item = prepByEntry.get(entry);
    const gId = 'agg:' + entry.name;
    const source = identitySourceApi();
    const contributions = source ? source.contributionView(entry.name) : null;
    const machineIdentity = source ? source.machineIdentityFor(entry.name) : null;
    const treeSource = source && (entry.name === 'local' || (machineIdentity && machineIdentity.instance === entry.name))
      ? source.treeSourceView(entry.tree, '__all__') : null;
    const g = {
      id: gId, parentId: 'agg:root', type: 'group', role: 'instance', human: true,
      groupKind: 'main', title: entry.label || entry.name, instance: entry.name,
      ownerKind: ownerKindOf(entry), origId: null, children: [], counts: {},
      contributions, machineIdentity, treeSourceText: treeSource && treeSource.text,
      sourceWarning: treeSource && treeSource.warning,
      status: entry.status || null, statusLabel: entry.statusLabel || null,
      note: (entry.detail && entry.detail.message) || (entry.error && entry.error.message) || entry.note || null,
      sessionSamples,
    };
    root.children.push(gId);
    nodes.push(g);
    const { sub, NS } = item;
    const treeProjects = ((entry.tree && entry.tree.nodes) || []).filter((n) => n.type === 'project').length;
    treeProjectsByInstance[entry.name] = treeProjects;
    treeSessionRefsByInstance[entry.name] = countObjects(entry.tree.nodes).sessionRefs;
    humanProjectsByInstance[entry.name] = state.viewMode === 'tech' ? item.recs.filter((rec) => rec.node.humanProject).length : 0;
    supplementalProjectsByInstance[entry.name] = Math.max(0, item.recs.length - treeProjects);
    // 聚合保留实例自己的分组，只跳过该子树自己的 root。
    const skip = new Set(sub.roots || []);
    const instChildren = [];
    for (const n of sub.nodes || []) {
      if (skip.has(n.id)) continue;
      const parentIsRoot = skip.has(n.parentId);
      const parentId = parentIsRoot ? gId : (n.parentId != null ? NS + n.parentId : gId);
      const id = NS + n.id;
      if (parentId === gId) instChildren.push(id);
      const copy = {
        ...n,
        id,
        parentId,
        instance: entry.name,
        origId: n.id,
        children: (n.children || []).map((c) => NS + c),
      };
      if (n.type === 'project' && state.viewMode === 'tech') {
        const ownId = NS + n.id;
        const collect = (field) => {
          const ids = [];
          const ambiguous = [];
          const unresolved = [];
          for (const ref of (Array.isArray(n[field]) ? n[field] : [])) {
            const r = resolveRef(ref, entry.name);
            if (r.id && r.id !== ownId) ids.push(r.id);
            else if (r.ambiguous) ambiguous.push({ field, ref, candidates: r.ambiguous });
            else if (r.unresolved) unresolved.push({ field, ref });
          }
          return { ids: [...new Set(ids)], ambiguous, unresolved };
        };
        const dep = collect('dependsOn');
        const inh = collect('inheritedInto');
        const sup = collect('supersededBy');
        copy.dependsOnIds = dep.ids;
        copy.inheritedIntoIds = inh.ids;
        copy.supersededByIds = sup.ids;
        copy.ambiguousRefs = [...dep.ambiguous, ...inh.ambiguous, ...sup.ambiguous];
        copy.unresolvedRefs = [...dep.unresolved, ...inh.unresolved, ...sup.unresolved];
      } else {
        copy.dependsOnIds = [];
        copy.inheritedIntoIds = [];
        copy.supersededByIds = [];
      }
      nodes.push(copy);
    }
    g.children = instChildren;
    g.counts = { projects: item.recs.length, sessions: 0 };
  }

  // owner 路由：项目整棵子树改挂到精确匹配的实例组；id/命名空间与子树内部父子关系保持不变。
  // 技术视图的人工项目节点通过 rawProject 保留真实树上的 owner，不新增或改写业务字段。
  const copiedById = new Map(nodes.map((node) => [node.id, node]));
  const instanceGroups = new Map(nodes
    .filter((node) => node.type === 'group' && node.role === 'instance')
    .map((node) => [node.instance, node]));
  const ambiguousOwners = new Set(['unknown', 'shared', 'local-win']);
  for (const item of prepared) {
    const sourceInstance = item.entry.name;
    for (const rec of item.recs) {
      const project = copiedById.get(rec.id);
      if (!project) continue;
      const rawOwner = project.rawProject && project.rawProject.owner;
      const ownerValue = Object.prototype.hasOwnProperty.call(project, 'owner') ? project.owner : rawOwner;
      const owner = typeof ownerValue === 'string' ? ownerValue.trim() : '';
      const target = instanceGroups.get(owner);
      if (!owner || ambiguousOwners.has(owner.toLowerCase()) || !target || target.id === project.parentId) continue;

      const sourceParent = copiedById.get(project.parentId);
      if (sourceParent && Array.isArray(sourceParent.children)) {
        sourceParent.children = sourceParent.children.filter((id) => id !== project.id);
      }
      if (sourceParent && sourceParent.type === 'group' && sourceParent.counts) {
        sourceParent.counts = { ...sourceParent.counts };
        if (Number.isFinite(Number(sourceParent.counts.projects))) {
          sourceParent.counts.projects = Math.max(0, Number(sourceParent.counts.projects) - 1);
        }
        if (Number.isFinite(Number(sourceParent.counts.tasks))) {
          sourceParent.counts.tasks = Math.max(0, Number(sourceParent.counts.tasks) - (Number(project.counts && project.counts.tasks) || 0));
        }
      }
      if (!Array.isArray(target.children)) target.children = [];
      if (!target.children.includes(project.id)) target.children.push(project.id);
      project.parentId = target.id;

      const pending = [project.id];
      const seen = new Set();
      while (pending.length) {
        const id = pending.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        const node = copiedById.get(id);
        if (!node) continue;
        node.instance = owner;
        node.sourceInstance = sourceInstance;
        for (const childId of node.children || []) pending.push(childId);
      }
      rec.instance = owner;
      rec.sourceInstance = sourceInstance;

      const rawRootId = rec.node.rawProject ? rec.node.rawProject.id : (state.viewMode !== 'tech' || rec.node.treeProject ? rec.node.id : null);
      let movedSessionRefs = 0;
      if (rawRootId) {
        const rawPending = [rawRootId];
        const rawSeen = new Set();
        while (rawPending.length) {
          const id = rawPending.pop();
          if (rawSeen.has(id)) continue;
          rawSeen.add(id);
          const node = item.rawById.get(id);
          if (!node) continue;
          if (node.sessionId) movedSessionRefs += 1;
          for (const childId of node.children || []) rawPending.push(childId);
        }
      }
      treeSessionRefsByInstance[sourceInstance] = (treeSessionRefsByInstance[sourceInstance] || 0) - movedSessionRefs;
      treeSessionRefsByInstance[owner] = (treeSessionRefsByInstance[owner] || 0) + movedSessionRefs;

      const treeProject = state.viewMode !== 'tech' || rec.node.treeProject === true;
      const deltas = [
        [treeProjectsByInstance, treeProject ? 1 : 0],
        [humanProjectsByInstance, state.viewMode === 'tech' && rec.node.humanProject ? 1 : 0],
        [supplementalProjectsByInstance, treeProject ? 0 : 1],
      ];
      for (const [countsByInstance, delta] of deltas) {
        countsByInstance[sourceInstance] = (countsByInstance[sourceInstance] || 0) - delta;
        countsByInstance[owner] = (countsByInstance[owner] || 0) + delta;
      }
    }
  }
  // rec 是全局索引共享的对象；重建索引显式同步路由后的 instance/sourceInstance，键仍用原命名空间。
  globalByNs.clear();
  globalByTitle.clear();
  for (const item of prepared) {
    for (const rec of item.recs) {
      globalByNs.set(rec.id, rec);
      for (const key of new Set([rec.title, rec.fullTitle].filter(Boolean))) {
        if (!globalByTitle.has(key)) globalByTitle.set(key, []);
        globalByTitle.get(key).push(rec);
      }
    }
  }

  // 跨实例边：同名同项目（身份）+ 题名唯一解析出的跨实例引用。
  const nodeByNs = new Map(nodes.filter((n) => n.type === 'project').map((n) => [n.id, n]));
  const crossEdges = [];
  const seenCross = new Set();
  const markCross = (n, peer, basis, sameSummary, causal) => {
    n.crossInstance = true;
    if (!Array.isArray(n.crossPeers)) n.crossPeers = [];
    if (!n.crossPeers.some((p) => p.id === peer.id)) {
      n.crossPeers.push({ id: peer.id, instance: peer.instance, title: peer.fullTitle || peer.title, basis, sameSummary: Boolean(sameSummary), causal: causal === undefined ? true : causal });
    }
  };
  const addCross = (ra, rb, basis, sameSummary, extra) => {
    const a = nodeByNs.get(ra.id);
    const b = nodeByNs.get(rb.id);
    if (!a || !b || a.id === b.id) return;
    const key = [a.id, b.id].sort().join('|');
    if (seenCross.has(key)) return;
    seenCross.add(key);
    const edge = { from: a.id, to: b.id, kind: 'cross', basis, sameSummary: Boolean(sameSummary), fromInstance: a.instance, toInstance: b.instance, ...(extra || {}) };
    crossEdges.push(edge);
    const causal = (!extra || extra.causal === undefined) ? true : extra.causal;
    markCross(a, b, basis, sameSummary, causal);
    markCross(b, a, basis, sameSummary, causal);
    return edge;
  };
  if (state.viewMode === 'tech') {
    const identity = new Map();
    for (const rec of globalByNs.values()) {
      const key = rec.fullTitle || rec.title;
      if (!identity.has(key)) identity.set(key, []);
      identity.get(key).push(rec);
    }
    for (const recs of identity.values()) {
      for (let i = 0; i < recs.length; i += 1) {
        for (let j = i + 1; j < recs.length; j += 1) {
          if (recs[i].instance === recs[j].instance) continue;
          const same = Boolean(recs[i].summary && recs[j].summary && recs[i].summary === recs[j].summary);
          addCross(recs[i], recs[j], same ? '同名同摘要' : '同名（对方实例无人工摘要/摘要不同）', same, { causal: 'peer', identity: true, bidirectional: true });
        }
      }
    }
    for (const n of nodes) {
      if (n.type !== 'project') continue;
      for (const field of ['dependsOnIds', 'inheritedIntoIds', 'supersededByIds']) {
        for (const id of (n[field] || [])) {
          const t = nodeByNs.get(id);
          if (t && t.instance !== n.instance) addCross(n, t, '题名唯一引用解析', false, { causal: true });
        }
      }
    }
  }
  // 归属兜底：humanProjectNode（registry.md 解析）与 fallback rawProject 两支构造的
  // 项目节点都没写 instance 字段。它们都源自本机 registry，补成 'local'；
  // 不补的话下面按实例聚合时 n.instance === g.instance 恒为假，所有实例的项目数恒为 0。
  for (const n of nodes) {
    if (n.type === 'project' && n.instance == null) n.instance = 'local';
  }
  for (const g of nodes) {
    if (g.type === 'group' && g.role === 'instance') {
      const entry = aggEntries().find((item) => item.name === g.instance);
      const own = nodes.filter((node) => node.instance === g.instance && node.id !== g.id);
      const declared = entry && entry.sessions && entry.sessions.ok
        ? Number(entry.sessions.total == null ? ((entry.sessions.samples || []).length + (entry.sessions.linked || []).length) : entry.sessions.total) || 0
        : null;
      g.counts = countObjects(own, declared);
      g.counts.sessionRefs = treeSessionRefsByInstance[g.instance] || 0;
      g.crossCount = crossEdges.filter((e) => e.causal !== false && (e.fromInstance === g.instance || e.toInstance === g.instance)).length;
    }
  }

  const counts = countObjects(nodes);
  return {
    roots: ['agg:root'],
    layoutMode: state.viewMode === 'tech' ? 'relations' : null,
    nodes,
    crossEdges,
    meta: {
      projects: counts.projects + derivedSessionProjects,
      treeProjects: counts.treeProjects,
      humanProjects: counts.humanProjects,
      supplementalProjects: counts.projects - counts.treeProjects - counts.derivedProjects,
      derivedProjects: counts.derivedProjects + derivedSessionProjects,
      milestones: counts.milestones + sessionTechNodes,
      treeMilestones: counts.milestones,
      sessionTechNodes,
      done: counts.done,
      sessions: aggEntries().length > sessionIndexMissing.length ? indexedSessions : null,
      sessionIndexedInstances: aggEntries().length - sessionIndexMissing.length,
      sessionIndexMissing,
      treeProjectsByInstance,
      humanProjectsByInstance,
      supplementalProjectsByInstance,
      sources: {
        treeProjects: '各实例 entry.tree.nodes 中 type=project；local 19 + linux 1',
        projects: '真实树项目 + 人工补建项目 + 会话推导项目（仅统计，不进主图）',
        milestones: '人工技术节点 + 会话推导技术记录（仅统计，不进主图）',
        sessions: '仅汇总会话接口明确提供的 total；未提供为 null，不以 0 代替',
      },
      instances: aggEntries().length,
      reachable: aggEntries().filter((e) => e.ok).length,
      crossEdges: crossEdges.length,
    },
  };
}

// 单实例入口不再做「实例聚焦」过滤：同一张全局图，默认只展开所选实例；
// 点击项目后由因果链聚焦接管（REVISE-3）。
function buildFocusTree() {
  return buildAggregateTree();
}

function fnv1a(value) {
  let hash = 0x811c9dc5;
  for (const ch of String(value || '')) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function growthTimestamp(node) {
  if (!node) return null;
  const raw = node.rawProject || {};
  return node.orderAt || node.at || node.updatedAt || node.createdAt
    || raw.updatedAt || raw.createdAt || (raw.git && raw.git.commit && raw.git.commit.time)
    || (raw.provenance && raw.provenance.at) || null;
}

function growthMaterial(node, raw, salt) {
  if (raw && raw.git && raw.git.head) return { materialHash: raw.git.head, materialSource: 'git' };
  const artifact = ((raw && raw.artifacts) || []).find((a) => a && a.sha256);
  if (artifact) return { materialHash: artifact.sha256, materialSource: 'sha256' };
  const text = String((node && (node.fullTitle || node.title)) || node.id || '') + '\n' + String(salt || '');
  return { materialHash: fnv1a(text), materialSource: 'fnv-fallback' };
}

function rawWorkMeta(rawProject, rawNodes) {
  if (!rawProject || !Array.isArray(rawNodes)) return { assignee: rawProject && rawProject.assignee || null, blocker: null };
  const byId = new Map(rawNodes.map((n) => [n.id, n]));
  const kids = new Map();
  for (const n of rawNodes) {
    if (n.parentId == null) continue;
    if (!kids.has(n.parentId)) kids.set(n.parentId, []);
    kids.get(n.parentId).push(n.id);
  }
  const queue = [rawProject.id];
  const tasks = [];
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const n = byId.get(id);
    if (n && n.type === 'task') tasks.push(n);
    queue.push(...(kids.get(id) || []));
  }
  const owners = [...new Set(tasks.map((t) => t.assignee).filter(Boolean))];
  const blocked = tasks.find((t) => t.status === 'blocked');
  return {
    assignee: rawProject.assignee || owners[0] || null,
    blocker: blocked ? (blocked.title || blocked.id) : null,
  };
}

// 科技树只把项目、里程碑、决策和交付件画成节点；会话与被折项目只进详情溯源。
function buildGrowthTree() {
  const source = buildAggregateTree();
  const sourceNodes = source.nodes || [];
  const sourceById = new Map(sourceNodes.map((n) => [n.id, n]));
  const groups = sourceNodes.filter((n) => n.type === 'group' && n.role === 'instance');
  const instanceRank = { local: 0, linux: 1 };
  const projects = sourceNodes.filter((n) => n.type === 'project').slice().sort((a, b) => {
    const rank = (instanceRank[a.instance] == null ? 2 : instanceRank[a.instance]) - (instanceRank[b.instance] == null ? 2 : instanceRank[b.instance]);
    return rank || String(a.fullTitle || a.title || a.id).localeCompare(String(b.fullTitle || b.title || b.id), 'zh');
  });
  const canonical = projects.map((p) => ({
    source: p, id: 'growth:' + p.id, instance: p.instance, title: p.fullTitle || p.title || p.id,
  }));
  const sourceToProject = new Map(canonical.map((rec) => [rec.source.id, rec]));
  const refs = (p, field) => (Array.isArray(p[field]) ? p[field] : []).map((id) => sourceToProject.get(id)).filter(Boolean);
  for (const rec of canonical) {
    rec.deps = refs(rec.source, 'dependsOnIds');
    rec.successors = [...refs(rec.source, 'inheritedIntoIds'), ...refs(rec.source, 'supersededByIds')];
  }
  const visible = new Set();
  for (const rec of canonical) {
    const p = rec.source;
    if (p.treeProject || p.retired || p.status === 'running' || (p.orderAt && !p.external)) visible.add(rec);
  }
  const queue = canonical.filter((rec) => rec.source.status === 'running' && !rec.source.external);
  while (queue.length) {
    const rec = queue.shift();
    for (const dep of rec.deps) {
      if (visible.has(dep)) continue;
      visible.add(dep);
      queue.push(dep);
    }
  }
  for (const rec of canonical) if (rec.source.retired) for (const target of rec.successors) visible.add(target);

  const nodes = [];
  const add = (node) => { nodes.push(node); return node; };
  const attach = (parent, child) => {
    if (!parent || !child) return;
    if (!Array.isArray(parent.children)) parent.children = [];
    parent.children.push(child.id);
  };
  const dates = sourceNodes.map(growthTimestamp).filter(Boolean).sort();
  const root = add({
    id: 'growth:root', parentId: null, type: 'root', title: '项目创始愿景',
    summary: '工作从愿景向上生长；项目、里程碑、决策与交付件都可继续。',
    children: [], at: dates[0] || null, materialHash: fnv1a('项目创始愿景'), materialSource: 'fnv-fallback',
    consoleAllowed: false,
  });
  const groupById = new Map();
  for (const g of groups) {
    const group = add({
      ...g, id: 'growth:g:' + g.instance, parentId: root.id, children: [],
      sourceId: g.id,
      materialHash: fnv1a(g.instance + ':' + (g.title || '')), materialSource: 'fnv-fallback',
      consoleAllowed: false,
    });
    groupById.set(g.instance, group);
    attach(root, group);
  }

  const placed = new Set();
  const nodeForSource = new Map();
  const successorParent = new Map();
  for (const rec of canonical) {
    if (!rec.source.retired || !rec.successors.length) continue;
    const decisionId = 'growth:d:' + rec.source.id;
    for (const target of rec.successors) if (!target.source.retired && !successorParent.has(target.id)) successorParent.set(target.id, decisionId);
  }

  const createProject = (rec, parent) => {
    const p = rec.source;
    const raw = p.rawProject || null;
    const entry = aggEntries().find((e) => e.name === (p.sourceInstance || p.instance));
    const rawNodes = entry && entry.tree ? entry.tree.nodes : [];
    const work = rawWorkMeta(raw, rawNodes);
    const material = growthMaterial(p, raw, rec.id);
    const node = add({
      id: rec.id, parentId: parent.id, type: 'project', title: p.title,
      fullTitle: p.fullTitle || p.title, status: p.status, summary: p.summary,
      children: [], counts: p.counts || {}, instance: p.instance, sourceInstance: p.sourceInstance || null, origId: p.origId || null,
      sourceId: p.id, human: true, treeProject: p.treeProject === true, humanProject: p.humanProject === true,
      assignee: work.assignee, blocker: work.blocker,
      at: growthTimestamp(p), createdAt: p.createdAt || (raw && raw.createdAt) || null,
      updatedAt: p.updatedAt || (raw && raw.updatedAt) || null,
      dependsOn: p.dependsOn || [], dependsOnIds: p.dependsOnIds || [],
      inheritedInto: p.inheritedInto || [], inheritedIntoIds: p.inheritedIntoIds || [],
      supersededBy: p.supersededBy || [], supersededByIds: p.supersededByIds || [],
      external: Boolean(p.external), origin: p.origin || null,
      ...material, consoleAllowed: true,
    });
    attach(parent, node);
    placed.add(rec);
    nodeForSource.set(p.id, node.id);

    const evidence = [];
    for (const childId of p.children || []) {
      const m = sourceById.get(childId);
      if (!m || m.type !== 'milestone') continue;
      const retired = m.retired === true;
      const milestoneMaterial = growthMaterial(m, raw, m.id + ':' + (m.evidence || []).join('|'));
      const milestone = add({
        ...m, id: 'growth:' + m.id, parentId: node.id, type: retired ? 'stump' : 'milestone',
        title: m.title, children: [], sourceId: m.id, counts: m.counts || {},
        assignee: work.assignee, blocker: retired ? null : work.blocker,
        at: growthTimestamp(m) || node.at, retired, retiredReason: m.retiredReason || null,
        ...milestoneMaterial, consoleAllowed: false,
      });
      attach(node, milestone);
      for (const path of m.evidence || []) evidence.push({ path, milestone: m });
    }
    const rawArtifacts = (raw && raw.artifacts) || [];
    for (const item of evidence.slice(0, 1)) {
      const artifact = rawArtifacts.find((a) => a && a.path === item.path);
      const materialHash = artifact && artifact.sha256 ? artifact.sha256 : fnv1a(item.path);
      const deliverable = add({
        id: 'growth:a:' + item.milestone.id + ':0', parentId: node.id, type: 'deliverable',
        title: baseName(item.path), fullTitle: baseName(item.path), summary: item.path, path: item.path,
        status: 'done', children: [], counts: { bytes: artifact && artifact.bytes || 0 },
        instance: p.instance, sourceInstance: p.sourceInstance || null, at: growthTimestamp(item.milestone) || node.at,
        materialHash, materialSource: artifact && artifact.sha256 ? 'sha256' : 'fnv-fallback',
        sourceMilestoneId: item.milestone.id, consoleAllowed: false,
      });
      attach(node, deliverable);
    }
    if (evidence.length > 1) node.provenanceItems = evidence.slice(1).map((item) => ({ title: baseName(item.path), path: item.path, time: growthTimestamp(item.milestone) || node.at }));
    return node;
  };

  const createDecision = (rec, group) => {
    const p = rec.source;
    const raw = p.rawProject || null;
    const decision = add({
      id: 'growth:d:' + p.id, parentId: group.id, type: 'decision',
      title: '退役决策 · ' + (p.title || p.fullTitle), fullTitle: '退役决策 · ' + (p.fullTitle || p.title),
      summary: p.retiredReason || '项目退役', abandoned: ['原项目形态：' + (p.title || p.fullTitle)],
      children: [], status: 'done', instance: p.instance, sourceInstance: p.sourceInstance || null, sourceId: p.id,
      at: p.retiredAt || p.updatedAt || p.orderAt || (raw && raw.provenance && raw.provenance.at) || '日期未知',
      ...growthMaterial(p, raw, 'decision:' + p.id), consoleAllowed: false,
    });
    attach(group, decision);
    const stump = add({
      id: 'growth:s:' + p.id, parentId: decision.id, type: 'stump', title: p.title,
      fullTitle: p.fullTitle || p.title, summary: p.retiredReason || '已剪枝，保留灰桩',
      children: [], status: 'done', retired: true, retiredReason: p.retiredReason || '不再维护',
      instance: p.instance, sourceInstance: p.sourceInstance || null, sourceId: p.id, origId: p.origId || null,
      at: decision.at, ...growthMaterial(p, raw, 'stump:' + p.id), consoleAllowed: false,
    });
    attach(decision, stump);
    placed.add(rec);
    nodeForSource.set(p.id, stump.id);
    return decision;
  };

  for (const rec of canonical) {
    if (!visible.has(rec)) continue;
    const group = groupById.get(rec.instance);
    if (!group || placed.has(rec)) continue;
    if (rec.source.retired && rec.successors.length) {
      const decision = createDecision(rec, group);
      for (const target of rec.successors) {
        if (target.source.retired || placed.has(target)) continue;
        createProject(target, decision);
      }
    } else if (rec.source.retired) {
      const p = rec.source;
      const raw = p.rawProject || null;
      const stump = add({
        id: 'growth:s:' + p.id, parentId: group.id, type: 'stump', title: p.title,
        fullTitle: p.fullTitle || p.title, summary: p.retiredReason || '已剪枝，保留灰桩',
        children: [], status: 'done', retired: true, retiredReason: p.retiredReason || '不再维护',
        instance: p.instance, sourceInstance: p.sourceInstance || null, sourceId: p.id, origId: p.origId || null,
        at: growthTimestamp(p), ...growthMaterial(p, raw, 'stump:' + p.id), consoleAllowed: false,
      });
      attach(group, stump);
      placed.add(rec);
      nodeForSource.set(p.id, stump.id);
    } else {
      const parentId = successorParent.get(rec.id);
      const parent = parentId ? nodes.find((n) => n.id === parentId) : group;
      createProject(rec, parent || group);
    }
  }

  for (const group of groups) {
    const growthGroup = groupById.get(group.instance);
    const folded = canonical.filter((rec) => rec.instance === group.instance && !placed.has(rec)).map((rec) => ({
      id: rec.source.id, type: 'project', title: rec.source.fullTitle || rec.source.title,
      status: rec.source.status, time: growthTimestamp(rec.source), summary: rec.source.summary || null,
      instance: rec.instance, sourceInstance: rec.source.sourceInstance || null,
    }));
    if (folded.length) {
      const fold = add({
        id: 'growth:f:' + group.instance + ':projects', parentId: growthGroup.id, type: 'fold',
        title: '其他项目 ' + folded.length, children: [], foldedItems: folded,
        counts: countObjects(folded), instance: group.instance, at: growthTimestamp(group),
        summary: '非重点项目只进溯源；不画成生长节点。',
        materialHash: fnv1a(group.instance + ':projects:' + folded.map((x) => x.id).join('|')),
        materialSource: 'fnv-fallback', consoleAllowed: false,
      });
      attach(growthGroup, fold);
    }
  }

  const projectLayerProjects = canonical.filter((rec) => rec.source.treeProject === true).map((rec) => {
    const representative = rec.source.retired
      ? nodes.find((n) => n.type === (rec.successors.length ? 'decision' : 'stump') && n.sourceId === rec.source.id)
      : nodes.find((n) => n.type === 'project' && n.sourceId === rec.source.id);
    return {
      id: representative ? representative.id : null,
      sourceId: rec.source.id,
      instance: rec.instance,
      title: rec.source.title || rec.source.fullTitle,
      fullTitle: rec.source.fullTitle || rec.source.title,
      retired: Boolean(rec.source.retired),
    };
  });
  const projectLayer = state.growthProjectLayer !== false;

  const growthRelations = [];
  const seenRelations = new Set();
  const addRelation = (from, to, kind, basis) => {
    if (!from || !to || from === to) return;
    const key = from + '>' + to + '>' + kind;
    if (seenRelations.has(key)) return;
    seenRelations.add(key);
    growthRelations.push({ from, to, kind, basis });
  };
  for (const rec of canonical) {
    for (const dep of rec.deps) addRelation(nodeForSource.get(dep.source.id), nodeForSource.get(rec.source.id), 'dep', '项目声明依赖');
    for (const target of rec.successors) {
      const kind = (rec.source.supersededByIds || []).includes(target.source.id) ? 'sup' : 'inh';
      addRelation(nodeForSource.get(rec.source.id), nodeForSource.get(target.source.id), kind, rec.source.retiredReason || '项目退役承接');
    }
  }

  const localById = new Map(nodes.map((n) => [n.id, n]));
  const pendingLocal = state.localNodes.slice();
  while (pendingLocal.length) {
    let attached = 0;
    for (let i = 0; i < pendingLocal.length;) {
      const rec = pendingLocal[i];
      if (localById.has(rec.id)) { pendingLocal.splice(i, 1); continue; }
      const parent = localById.get(rec.parentId);
      if (!parent) { i += 1; continue; }
      const local = add({
        id: rec.id, parentId: parent.id, type: rec.type, title: rec.title, fullTitle: rec.title,
        summary: rec.content, content: rec.content, children: [], status: 'pending',
        instance: parent.instance || null, assignee: rec.owner || null,
        acceptance: rec.acceptance || null, localNode: true,
        at: rec.createdAt, createdAt: rec.createdAt, updatedAt: rec.createdAt,
        materialHash: rec.materialHash, materialSource: rec.materialSource, consoleAllowed: false,
      });
      attach(parent, local);
      localById.set(local.id, local);
      pendingLocal.splice(i, 1);
      attached += 1;
    }
    if (!attached) break;
  }

  for (const node of nodes) node.growthNode = true;
  return {
    roots: [root.id], layoutMode: 'growth', nodes, growthRelations,
    projectLayer, projectLayerProjects, mapNavigation: projectLayer,
    projectLayerIds: projectLayerProjects.map((p) => p.id).filter(Boolean),
    growthViewId: 'tech-growth:' + (isAgg() ? 'all' : state.instance) + ':' + (projectLayer ? 'projects' : 'branch'),
    meta: {
      ...source.meta,
      growthNodes: nodes.length,
      projectLayerNodes: projectLayerProjects.length,
      visibleProjects: canonical.filter((rec) => placed.has(rec) && !rec.source.retired).length,
      foldedProjects: canonical.filter((rec) => !placed.has(rec)).length,
      sessionsAsNodes: nodes.filter((n) => n.sessionId).length,
      localNodes: nodes.filter((n) => n.localNode).length,
    },
  };
}

function baseName(p) {
  const parts = String(p == null ? '' : p).split(/[\\/]/);
  return parts[parts.length - 1] || String(p || '');
}
const ARTIFACT_INPUT = /分镜|文案|脚本|名册|名单|score|音乐|portrait|封面|poster|sheet|资料|研究|报告|文稿/i;

// 因果图：项目 dependsOn/inh/sup + 有据跨实例边 + 派生项目的会话产物（素材/脚本）。
// 只有 causal!==false 的跨实例边进入因果图；会话主题匹配类推断边仅保留在详情，不参与因果。
function buildCausalGraph(fullTree) {
  const all = fullTree.nodes || [];
  const causalEdges = (fullTree.crossEdges || []).filter((e) => e.causal === true);
  const nodes = new Map();
  const addNode = (n) => {
    if (!n || !n.id) return null;
    if (!nodes.has(n.id)) nodes.set(n.id, n);
    return nodes.get(n.id);
  };
  for (const n of all) {
    if (n.type === 'project' || n.derivedProject) addNode(n);
    else if (n.sessionId && causalEdges.some((e) => e.from === n.id || e.to === n.id)) addNode(n);
  }
  const edges = [];
  const seen = new Set();
  const addEdge = (from, to, kind, basis, bidirectional) => {
    if (!from || !to || from === to) return;
    if (!nodes.has(from) || !nodes.has(to)) return;
    const key = from + '|' + to + '|' + kind;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind, basis: basis || '', bidirectional: Boolean(bidirectional) });
  };
  for (const n of all) {
    if (!n.derivedProject) continue;
    const arts = (n.artifacts || []).filter((a) => ARTIFACT_INPUT.test(String(a.path || ''))).slice(0, 4);
    arts.forEach((a, i) => {
      const id = n.id + '::art:' + i;
      addNode({
        id, type: 'artifact', title: baseName(a.path), fullTitle: baseName(a.path),
        instance: n.instance, parentId: n.id, artifactOf: n.id,
        summary: a.path, status: null, counts: { bytes: a.bytes || 0 },
        causalLayout: true, compact: true, children: [],
      });
      addEdge(id, n.id, 'artifact', '项目会话产物：' + a.path, false);
    });
  }
  for (const n of all) {
    for (const id of (n.dependsOnIds || [])) addEdge(id, n.id, 'dep', '依赖（前置→后继）', false);
    for (const id of (n.inheritedIntoIds || [])) addEdge(n.id, id, 'inh', '并入/继承', false);
    for (const id of (n.supersededByIds || [])) addEdge(n.id, id, 'sup', '退役/取代', false);
  }
  for (const e of causalEdges) addEdge(e.from, e.to, 'cross', e.basis || '', Boolean(e.bidirectional));
  return { nodes: [...nodes.values()], edges };
}

function causalAnchorOf(id, full) {
  const n = full.nodes.find((x) => x.id === id) || null;
  if (!n) return null;
  if (n.type === 'milestone' && !n.derivedProject && n.projectId) return n.projectId;
  return n.id;
}

function buildCausalFocusTree(anchorRaw) {
  const full = buildAggregateTree();
  const graph = buildCausalGraph(full);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const anchorId = causalAnchorOf(anchorRaw, full);
  if (!anchorId || !byId.has(anchorId)) {
    const n = full.nodes.find((x) => x.id === anchorRaw) || null;
    const nodes = n ? [{ ...n, causalLayout: true }] : [];
    return {
      ...full, layoutMode: 'causal', nodes, causalNodes: nodes, causalEdges: [], causalAnchor: anchorRaw,
      causalStats: { upstream: 0, downstream: 0, edges: 0 },
      meta: { ...full.meta, projects: nodes.length, causalNodes: nodes.length, causalEdges: 0 },
    };
  }
  const incoming = new Map();
  const outgoing = new Map();
  for (const e of graph.edges) {
    if (!incoming.has(e.to)) incoming.set(e.to, []);
    incoming.get(e.to).push(e.from);
    if (!outgoing.has(e.from)) outgoing.set(e.from, []);
    outgoing.get(e.from).push(e.to);
    if (e.bidirectional) {
      if (!incoming.has(e.from)) incoming.set(e.from, []);
      incoming.get(e.from).push(e.to);
      if (!outgoing.has(e.to)) outgoing.set(e.to, []);
      outgoing.get(e.to).push(e.from);
    }
  }
  const upstream = new Set();
  const downstream = new Set();
  const walk = (adj, acc) => {
    const queue = [anchorId];
    const seen = new Set([anchorId]);
    while (queue.length) {
      const cur = queue.shift();
      for (const nxt of (adj.get(cur) || [])) {
        if (seen.has(nxt)) continue;
        seen.add(nxt);
        acc.add(nxt);
        queue.push(nxt);
      }
    }
  };
  walk(incoming, upstream);
  walk(outgoing, downstream);
  const chain = new Set([anchorId, ...upstream, ...downstream]);
  const nodes = graph.nodes.filter((n) => chain.has(n.id)).map((n) => ({ ...n, causalLayout: true }));
  const edges = graph.edges.filter((e) => chain.has(e.from) && chain.has(e.to));
  return {
    ...full, layoutMode: 'causal', nodes, causalNodes: nodes, causalEdges: edges, causalAnchor: anchorId,
    causalStats: { upstream: upstream.size, downstream: downstream.size, edges: edges.length },
    meta: { ...full.meta, projects: nodes.filter((n) => n.type === 'project' || n.derivedProject).length, causalNodes: nodes.length, causalEdges: edges.length },
  };
}

function buildCausalFullTree() {
  const full = buildAggregateTree();
  const graph = buildCausalGraph(full);
  // 全展开是项目/派生项目/跨实例协作的因果全景；素材/脚本只在单条因果链里展开，避免全景噪声。
  const nodes = graph.nodes.filter((n) => n.type !== 'artifact');
  const ids = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return {
    ...full, layoutMode: 'causal-full', nodes, causalNodes: nodes, causalEdges: edges,
    causalStats: { upstream: 0, downstream: 0, edges: edges.length },
    meta: { ...full.meta, projects: nodes.filter((n) => n.type === 'project' || n.derivedProject).length, causalNodes: nodes.length, causalEdges: edges.length },
  };
}

// ---------------- 工作列表（默认主视图，全宽高密度） ----------------
// 与联络站工作台同一框架：语义表头 + sticky + 容器查询降级；聚合语义保留（实例分组/状态/会话派生）。

function quarantineOfCurrent() {
  // 聚合/全局图：逐实例合并隔离区；单实例：直接用联络站树里的 quarantine。缺字段一律「未知」。
  if (isAgg() || state.focusGraph || state.causalFocus || state.fullExpand) {
    const items = [];
    let count = 0;
    let partial = false;
    for (const e of aggEntries()) {
      if (!e.ok || !e.tree) { partial = true; continue; }
      const q = e.tree.quarantine;
      if (!q) continue;
      count += (q.count == null ? (q.items || []).length : q.count);
      for (const it of (q.items || [])) items.push({ ...it, instance: e.name, id: it.id && /^(agg:|h:)/.test(it.id) ? it.id : e.name + '::' + it.id });
    }
    return { count, items, partial };
  }
  const q = (state.tree && state.tree.quarantine) || null;
  if (!q) return { count: null, items: [], partial: false };
  return { count: q.count == null ? null : q.count, items: q.items || [], partial: false, truncated: q.truncated, cap: q.cap };
}

function renderQuarantine() {
  const host = $('#tree-quarantine-host');
  if (!host) return;
  host.replaceChildren();
  if (!state.aggregate && !state.tree) return;
  const q = quarantineOfCurrent();
  // 0 项时整块不渲染：隔离区是异常面板，不是常驻区块。部分实例离线不在里说，
  // 由「离线」那一行统一交代，避免同一件事说两遍。
  if (q.count === 0) return;
  const section = el('div', 'tree-quarantine');
  section.appendChild(el('span', 'tree-quarantine-title', '隔离区（orphan）· ' + (q.count == null ? '未知' : q.count)));
  section.appendChild(el('span', 'tree-quarantine-note', '仅派生视图隔离；不移动/删除用户文件，不改写历史 entries 或 parentId。'));
  if (q.partial) section.appendChild(el('span', 'tree-quarantine-note', '部分实例离线：只统计在线实例的隔离项。'));
  for (const item of q.items.slice(0, 12)) {
    const row = el('button', 'tree-quarantine-item');
    row.type = 'button';
    row.dataset.treeId = item.id;
    row.appendChild(el('span', 'tree-quarantine-reason', item.reason || '未知'));
    row.appendChild(el('span', 'tree-quarantine-name', item.title || item.id || '未命名节点'));
    row.appendChild(el('span', 'tree-quarantine-parent', '原 parentId：' + (item.originalParentId || item.parentId || '未知') + ' · 先核归属再续'));
    row.title = 'entryId=' + (item.entryId || '未知') + '；line=' + (item.line == null ? '未知' : item.line) + (item.instance ? '；实例=' + item.instance : '');
    row.onclick = () => { ensureVisible(item.id); state.selectedId = item.id; renderTree(); renderDetail(activeNode(item.id), row); };
    section.appendChild(row);
  }
  if (q.items.length > 12) section.appendChild(el('span', 'tree-quarantine-note', '仅显示前 12 项；完整数量 ' + (q.count == null ? '未知' : q.count) + '。'));
  host.appendChild(section);
}

function triggerSignature(node) {
  if (!node || !node.dataset || node.dataset.treeId == null) return null;
  const attr = (name) => typeof node.getAttribute === 'function' ? node.getAttribute(name) : '';
  return {
    treeId: String(node.dataset.treeId),
    className: attr('class') || node.className || '',
    role: attr('role') || node.role || '',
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

function detailDrawer() { return $('#tree-detail'); }
function detailIsOpen(drawer) { return Boolean(drawer && (drawer.open || drawer.matches(':popover-open'))); }
function hideDetail(drawer) {
  if (!drawer) return;
  const wasOpen = drawer.matches(':popover-open') || drawer.open;
  if (drawer.matches(':popover-open')) drawer.hidePopover();
  else if (drawer.open) drawer.close();
  if (wasOpen) floatOnClose(drawer);
}
function openDetailPopover(trigger) {
  const drawer = detailDrawer();
  if (!drawer || state.selectedId == null) return;
  state.detailReturnFocus = trigger || findTreeTrigger(state.selectedId);
  state.detailReturnFocusSig = triggerSignature(trigger) || triggerSignature(state.detailReturnFocus);
  if (!detailIsOpen(drawer)) {
    floatMarkTop(drawer);
    drawer.showPopover();
    floatOnOpen(drawer);
    const close = $('#tree-detail-close');
    if (close) close.focus({ preventScroll: true });
  }
  else { floatRaise(drawer); }
}
function closeDetail(restoreFocus = true) {
  const drawer = detailDrawer();
  if (!drawer) return;
  const originalTrigger = state.detailReturnFocus;
  const returnTo = state.detailReturnFocusSig || originalTrigger;
  state.selectedId = null;
  state.growthProjectLayer = true;
  state.detailReturnFocus = null;
  state.detailReturnFocusSig = null;
  hideDetail(drawer);
  renderTree();
  renderDetail(null);
  renderConsole(null);
  if (restoreFocus) {
    const target = findTreeTrigger(returnTo) || (originalTrigger && typeof originalTrigger.focus === 'function' && originalTrigger.getClientRects().length ? originalTrigger : null);
    if (target) target.focus({ preventScroll: true });
  }
}

function instanceStatusChip(entry) {
  const chip = el('span', 'wb-inst-status');
  if (!entry) { chip.textContent = '未知'; chip.classList.add('off'); return chip; }
  if (entry.ok) { chip.textContent = '在线'; chip.classList.add('on'); return chip; }
  chip.textContent = entry.statusLabel || (entry.error && entry.error.code) || '离线';
  chip.classList.add(entry.deliverable || entry.attemptable || entry.status === 'unknown' ? 'route' : 'off');
  chip.title = (entry.detail && entry.detail.message) || (entry.error && entry.error.message) || entry.note || '';
  return chip;
}

// 视图切换的唯一入口。之前下拉和「全量数据」按钮各写一套重置，按钮那套漏了展开集，
// 于是切回来时用上一个视图的展开状态渲染 —— 这就是「要反复点几次才正常」的根因。
function applyViewSwitch(v) {
  state.viewMode = v;
  try { localStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ }
  state.selectedId = null;
  state.growthProjectLayer = true;
  state.detailReturnFocus = null;
  state.detailReturnFocusSig = null;
  hideDetail(detailDrawer());
  // 三套展开集各自重置，互不继承。
  if (isAgg()) {
    const def = defaultAggExpand();
    state.expanded = new Set(def);
    state.techExpanded = new Set(def);
  } else if (v === 'list' || v === 'raw') {
    state.expanded = listExpandSeed(state.instance, buildFocusTree().nodes);
  } else if (v === 'tech') {
    state.techExpanded = new Set(['h:root', 'h:g:active']);
  }
  renderAll();
}

function renderTreeList(host, flat = false) {
  const treeData = currentTreeData();
  const nodes = (treeData && treeData.nodes) || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map();
  for (const n of nodes) {
    const pid = n.parentId || '__none__';
    if (!kids.has(pid)) kids.set(pid, []);
    kids.get(pid).push(n);
  }
  const quarantined = new Set(((treeData && treeData.quarantine && treeData.quarantine.items) || []).map((n) => n.id));
  const expanded = state.expanded;
  const wrapper = el('div', 'tree-wrapper');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', '项目工作列表');
  const table = el('table', 'tree-table');
  table.dataset.view = 'list';
  table.appendChild(el('caption', 'sr-only', '项目工作列表：展开节点或按 Enter 查看详情'));
  const colgroup = el('colgroup');
  for (const cls of ['tree-col-toggle', 'tree-col-name', 'tree-col-type tree-col-optional', 'tree-col-status', 'tree-col-who tree-col-optional', 'tree-col-time tree-col-optional', 'tree-col-git tree-col-optional']) {
    const col = el('col');
    col.className = cls;
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);
  const thead = el('thead');
  const hr = el('tr');
  for (const [label, cls] of [['', 'tree-col-toggle'], ['名称', 'tree-col-name'], ['类型', 'tree-col-type tree-col-optional'], ['状态', 'tree-col-status'], ['负责人', 'tree-col-who tree-col-optional'], ['更新时间', 'tree-col-time tree-col-optional'], ['git / 产物', 'tree-col-git tree-col-optional']]) {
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
    // 全量数据是扁平表格：树是为了理解结构，全量是为了查证细节，两者不该用同一种呈现。
    const hasKids = !flat && children.length > 0;
    const isOpen = expanded.has(node.id);
    const row = el('tr', 'tree-data-row' + (state.selectedId === node.id ? ' selected' : '') + (node.role === 'instance' ? ' tree-instance-row' : ''));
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
        renderTree();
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
    const title = node.id === 'agg:root' ? '全部实例（聚合）' : (node.title || node.id);
    const open = el('button', 'tree-open', title);
    open.type = 'button';
    open.dataset.treeId = node.id;
    open.setAttribute('aria-controls', 'tree-detail');
    open.setAttribute('aria-haspopup', 'dialog');
    if (state.selectedId === node.id) open.setAttribute('aria-current', 'true');
    open.title = node.id;
    open.onclick = (event) => { event.stopPropagation(); selectListNode(node.id, open); };
    nameCell.appendChild(open);
    if (node.live) nameCell.appendChild(el('span', 'tree-live', '活'));
    if (node.quarantine) nameCell.appendChild(el('span', 'tree-quarantine-badge', '隔离'));
    row.appendChild(nameCell);
    const typeCell = el('td', 'tree-type-cell tree-col-type tree-col-optional');
    typeCell.appendChild(el('span', 'tree-type ' + node.type, node.role === 'instance' ? '实例' : (TYPE_ZH[node.type] || node.type)));
    row.appendChild(typeCell);
    const statusCell = el('td', 'tree-status-cell');
    if (node.role === 'instance') {
      statusCell.appendChild(instanceStatusChip(aggEntries().find((e) => e.name === node.instance)));
    } else {
      statusCell.appendChild(el('span', 'tree-dot ' + (node.status || '')));
      statusCell.appendChild(el('span', null, taskStatusLabel(node)));
    }
    row.appendChild(statusCell);
    row.appendChild(el('td', 'tree-who tree-col-who tree-col-optional', node.assignee || '—'));
    const timeCell = el('td', 'tree-time tree-col-time tree-col-optional', humanTime(node.updatedAt));
    timeCell.title = node.updatedAt || '时间未知';
    row.appendChild(timeCell);
    const evidenceCell = el('td', 'tree-evidence tree-col-git tree-col-optional');
    if (node.git && (node.git.branch || node.git.head || node.git.commit)) {
      const g = el('span', 'tree-git', (node.git.branch || 'detached') + (node.git.commit && node.git.commit.short ? '@' + node.git.commit.short : ''));
      g.title = (node.git.repo || '') + (node.git.commit && node.git.commit.subject ? ' · ' + node.git.commit.subject : '');
      evidenceCell.appendChild(g);
    } else if (node.counts && node.counts.tasks != null) {
      evidenceCell.appendChild(el('span', 'tree-count', node.counts.tasks + ' 任务'));
    } else if (node.counts && node.counts.sessions != null) {
      evidenceCell.appendChild(el('span', 'tree-count', node.counts.sessions + ' 会话'));
    } else if (Array.isArray(node.artifacts) && node.artifacts.length) {
      const artifact = node.artifacts[0];
      evidenceCell.appendChild(el('span', 'tree-count', artifact && artifact.exists ? humanBytes(artifact.bytes) : '产物缺失'));
    } else {
      evidenceCell.appendChild(el('span', 'tree-count', '—'));
    }
    row.appendChild(evidenceCell);
    row.onclick = () => selectListNode(node.id, open);
    tbody.appendChild(row);
    if (hasKids && isOpen) for (const child of children) appendNode(child, depth + 1);
  };
  if (flat) {
    for (const n of nodes) appendNode(n, 0);
  } else {
    for (const rootId of (treeData && treeData.roots) || []) appendNode(byId.get(rootId), 0);
  }
  if (!tbody.children.length) {
    const row = el('tr');
    const cell = el('td', 'tree-empty', '没有可显示的项目树节点');
    cell.colSpan = 7;
    row.appendChild(cell);
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  wrapper.appendChild(table);
  host.appendChild(wrapper);
}

function selectListNode(id, trigger) {
  ensureVisible(id);
  state.selectedId = id;
  state.causalMiss = null;
  const n = activeNode(id);
  renderTree();
  renderDetail(n, trigger);
  if (isAgg() || state.causalFocus || state.fullExpand) { renderConsole(null); return; }
  openConsoleFor(n);
}

function currentTreeData() {
  if (state.causalFocus) return buildCausalFocusTree(state.causalFocus);
  if (state.fullExpand) return buildCausalFullTree();
  if (state.viewMode === 'tech') return buildGrowthTree();
  if (isAgg()) return buildAggregateTree();
  if (state.focusGraph) return buildFocusTree();
  return state.tree;
}

function renderTree() {
  const host = $('#native-tree');
  if (!host) return;
  const global = isAgg() || state.focusGraph || state.causalFocus || state.fullExpand;
  const hasData = global ? Boolean(state.aggregate) : Boolean(state.tree);
  if (!hasData) {
    host.replaceChildren();
    host.classList.remove('wb-graph');
    const tools = $('#native-tree-tools');
    if (tools) tools.replaceChildren();
    host.appendChild(el('div', 'native-detail-empty', state.loading ? '正在读取…' : (state.error || '没有树')));
    return;
  }
  const tools = $('#native-tree-tools');
  // 默认主视图＝全宽工作列表；科技树/因果链按需打开（图容器保留缩放/搜索状态）。
  if ((state.viewMode === 'list' || state.viewMode === 'raw') && !state.causalFocus && !state.fullExpand) {
    if (tools) { tools.hidden = true; tools.replaceChildren(); }
    host.classList.remove('wb-graph');
    host.replaceChildren();
    renderTreeList(host, state.viewMode === 'raw');
    return;
  }
  if (tools) tools.hidden = false;
  if (!window.TreeTech) {
    host.replaceChildren();
    if (tools) tools.replaceChildren();
    host.appendChild(el('div', 'native-detail-empty', '树渲染器没加载（/shared/tree-tech.js）'));
    return;
  }
  const treeData = currentTreeData();
  renderCausalTools(treeData);
  // 图模式先给容器定高，再让 TreeTech 量尺寸：否则首帧按列表高度算居中/缩放，图会偏出画布。
  host.classList.add('wb-graph');
  return window.TreeTech.render(host, treeData, {
    controlsHost: document.querySelector('#native-tree-tools'),
    expanded: activeExpanded(),
    selectedId: state.selectedId,
    countObjects,
    levelH: state.viewMode === 'tech' ? 170 : undefined,
    onNavigate: (id) => { state.selectedId = id || null; },
    onSelect: (id, trigger, renderedNode) => {
      if (!id) {
        state.selectedId = null;
        state.growthProjectLayer = true;
        renderTree();
        renderDetail(null);
        return;
      }
      const n = (renderedNode && renderedNode.meta) || activeNode(id);
      const growthNode = Boolean(n && n.growthNode);
      // 科技树的项目/里程碑/交付件都是可选中的工作对象；因果链只从详情按钮显式进入。
      const causalNode = !growthNode && n && (n.derivedProject || n.sessionId || n.type === 'artifact');
      if (causalNode) {
        const anchor = (n.type === 'milestone' && !n.derivedProject && n.projectId) ? n.projectId : n.id;
        enterCausalFocus(anchor, id, n);
        return;
      }
      if (!growthNode && n && n.type === 'milestone' && n.projectId) {
        enterCausalFocus(n.projectId, id, n);
        return;
      }
      state.selectedId = id;
      state.causalMiss = null;
      if (growthNode && !treeData.mapNavigation && state.growthProjectLayer && ['project', 'decision', 'milestone', 'deliverable'].includes(n && n.type)) {
        state.growthProjectLayer = false;
        renderTree();
      }
      const exp = activeExpanded();
      const relationLayout = treeData && treeData.layoutMode === 'relations';
      const expandable = !growthNode && n && !Array.isArray(n.foldedItems) && (n.children || []).length && !exp.has(id) && (
        relationLayout
          ? ((isAgg() || state.focusGraph) && n.type === 'group')
          : ((state.viewMode === 'tech' && n.type === 'project') || (isAgg() && (n.type === 'project' || n.type === 'group')))
      );
      if (expandable) {
        exp.add(id);
        renderTree();
      }
      renderDetail(n, trigger);
      if (isAgg() || state.causalFocus || state.fullExpand) { renderConsole(null); return; }
      openConsoleFor(n);
    },
  });
}

// 没有上下游数据时不再进「因果链」，只落回普通选中，并在详情里说明缺的是哪一层。
function causalMissReason(n) {
  const inst = aggEntries().find((e) => e.name === n.instance);
  if (n.instance && inst && !inst.ok) return '这个实例的联络站不在线，树里没有它的产物与前置/并入声明，画不出边。';
  if (n.derivedProject) return '这个派生项目有产物，但文件名没落在因果输入（分镜/文案/脚本等），也没有前置/并入声明。';
  if (n.sessionId) return '这是会话节点，实例没有上报产物索引，也没有前置/并入声明。';
  if (n.type === 'project') return '这个项目没有声明前置/并入/被取代，也没有标为因果的跨实例边。';
  return '树里没有这个节点的前置、产物或跨实例关系数据。';
}

function enterCausalFocus(anchorId, selectedId, detailNode) {
  const anchor = anchorId || selectedId;
  const probe = anchor ? buildCausalFocusTree(anchor) : null;
  const st = probe && probe.causalStats;
  if (!st || (st.edges === 0 && st.upstream === 0 && st.downstream === 0)) {
    const n = detailNode || (selectedId ? activeNode(selectedId) : null) || (anchor ? activeNode(anchor) : null);
    state.causalFocus = null;
    state.fullExpand = false;
    state.selectedId = selectedId || anchor || null;
    state.causalMiss = n ? { id: n.id, reason: causalMissReason(n) } : null;
    renderAll();
    if (n) renderDetail(n);
    return;
  }
  state.causalMiss = null;
  if (!state.causalFocus && !state.fullExpand) {
    state.causalReturn = { expanded: new Set(state.techExpanded), selectedId: state.selectedId, fullExpand: false };
  }
  state.causalFocus = anchorId || selectedId;
  state.fullExpand = false;
  state.selectedId = selectedId || anchorId;
  renderAll();
  if (detailNode) renderDetail(detailNode);
}

function enterFullCausal() {
  if (!state.causalFocus && !state.fullExpand) {
    state.causalReturn = { expanded: new Set(state.techExpanded), selectedId: state.selectedId, fullExpand: false };
  }
  state.causalFocus = null;
  state.fullExpand = true;
  state.selectedId = null;
  renderAll();
}

function exitCausal() {
  const ret = state.causalReturn;
  state.causalFocus = null;
  state.fullExpand = false;
  state.causalReturn = null;
  state.causalMiss = null;
  if (ret) {
    state.techExpanded = new Set(ret.expanded || []);
    state.selectedId = ret.selectedId || null;
  } else {
    state.selectedId = null;
  }
  renderAll();
}

function renderCausalTools(treeData) {
  const host = document.querySelector('#native-tree-tools');
  if (!host) return;
  let bar = host.querySelector('.causal-tools');
  if (!bar) {
    bar = el('div', 'causal-tools');
    host.insertBefore(bar, host.firstChild);
  }
  bar.replaceChildren();
  const focused = Boolean(state.causalFocus);
  const full = Boolean(state.fullExpand);
  if (!focused && !full && treeData && treeData.layoutMode === 'growth') {
    bar.appendChild(el('span', 'causal-label', '视图：科技树'));
    bar.appendChild(el('span', 'causal-dir', '根在底、活工作在上；点支线独立查看，点节点看材质与溯源'));
    const create = el('button', 'ghost-btn', '新建工作');
    create.type = 'button';
    create.onclick = () => openGrowthCreateDialog(state.selectedId || 'growth:root');
    bar.appendChild(create);
    return;
  }
  if (focused || full) {
    const anchor = focused && treeData && treeData.causalNodes
      ? treeData.causalNodes.find((n) => n.id === treeData.causalAnchor)
      : null;
    bar.appendChild(el('span', 'causal-label', focused ? ('因果链：' + ((anchor && (anchor.fullTitle || anchor.title)) || state.causalFocus)) : '因果全景（全部展开）'));
    if (focused && treeData && treeData.causalStats) {
      bar.appendChild(el('span', 'causal-dir', '上游 ' + treeData.causalStats.upstream + ' · 下游 ' + treeData.causalStats.downstream + ' · 边 ' + treeData.causalStats.edges + '（← 因 · 果 →）'));
    }
    const back = el('button', 'ghost-btn', '返回全景');
    back.onclick = exitCausal;
    bar.appendChild(back);
    if (focused) {
      const all = el('button', 'ghost-btn', '全部展开');
      all.onclick = enterFullCausal;
      bar.appendChild(all);
    }
  } else {
    const all = el('button', 'ghost-btn', '全部展开');
    all.onclick = enterFullCausal;
    bar.appendChild(all);
    bar.appendChild(el('span', 'causal-dir', '点有因果记录的项目/技术节点 → 看它的因果链；没有记录的只开详情和控制台'));
  }
}

function ensureVisible(id) {
  const nodes = isAgg() ? buildAggregateTree().nodes : ((state.tree && state.tree.nodes) || []);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const exp = activeExpanded();
  let cur = byId.get(id);
  for (let i = 0; cur && cur.parentId != null && i < 64; i += 1) {
    exp.add(cur.parentId);
    cur = byId.get(cur.parentId);
  }
}

function detailRow(box, label, value, cls) {
  const row = el('div', 'nd-row');
  row.appendChild(el('span', 'nd-label', label));
  row.appendChild(el('span', 'nd-value' + (cls ? ' ' + cls : ''), value == null || value === '' ? '—' : String(value)));
  box.appendChild(row);
}

function humanDetailHead(pane, node) {
  const head = el('div', 'detail-head');
  head.appendChild(el('span', 'tree-type ' + node.type, TYPE_ZH[node.type] || node.type));
  head.appendChild(el('span', 'detail-title', node.fullTitle || node.title));
  pane.appendChild(head);
}

function humanStatusChip(status) {
  return el('span', 'tree-status ' + (status || 'pending'), STATUS_ZH[status] || status || '—');
}

function appendCrossPeers(pane, node) {
  const peers = Array.isArray(node.crossPeers) ? node.crossPeers : [];
  if (!peers.length) return;
  const causal = peers.filter((p) => p.causal === true);
  const identity = peers.filter((p) => p.causal === 'peer' || p.identity);
  const work = peers.filter((p) => p.causal === false);
  for (const peer of causal) {
    pane.appendChild(el('div', 'detail-muted', '跨实例同项目/协作：' + peer.instance + ' / ' + peer.title));
    pane.appendChild(el('div', 'detail-muted', '依据：' + peer.basis + '，跨实例推断；非用户逐条确认。'));
  }
  for (const peer of identity) {
    pane.appendChild(el('div', 'detail-muted', '跨实例同项目（身份，非因果）：' + peer.instance + ' / ' + peer.title));
    pane.appendChild(el('div', 'detail-muted', '依据：' + peer.basis + '；只画在全景，不进入因果链。'));
  }
  if (work.length) {
    pane.appendChild(el('div', 'detail-h', '工作记录关联（非因果，未进链）'));
    const list = el('div', 'human-milestones');
    for (const peer of work.slice(0, 12)) {
      const row = el('div', 'human-milestone');
      const main = el('div', 'human-milestone-main');
      main.appendChild(el('div', 'human-milestone-title', peer.instance + ' / ' + peer.title));
      row.appendChild(main);
      list.appendChild(row);
    }
    pane.appendChild(list);
  }
}

// 技术视图里点详情列表的任一行，和点树上节点走同一条路：换选中、换详情、动控制台。
function selectTechNode(n, trigger) {
  if (!n) return;
  if (['project', 'decision', 'milestone', 'deliverable'].includes(n.type)) state.growthProjectLayer = false;
  state.selectedId = n.id;
  state.causalMiss = null;
  renderTree();
  renderDetail(n, trigger);
  if (isAgg() || state.causalFocus || state.fullExpand) { renderConsole(null); return; }
  openConsoleFor(n);
}

function appendGrowthFacts(pane, node) {
  if (node.materialHash) {
    const label = node.materialSource === 'fnv-fallback' ? '材质哈希（fnv 回退，非 SHA-256）' : (node.materialSource === 'git' ? '材质 Git' : '材质 SHA-256');
    detailRow(pane, label, node.materialHash);
  }
  if (node.assignee) detailRow(pane, '负责人', node.assignee);
  if (node.blocker) detailRow(pane, '停点/阻塞', node.blocker, 'detail-warn');
  if (node.at) detailRow(pane, '时间', humanTime(node.at));
  if ((node.abandoned || []).length) detailRow(pane, '放弃项', node.abandoned.join('、'));
  if (Array.isArray(node.provenanceItems) && node.provenanceItems.length) {
    pane.appendChild(el('div', 'detail-h', '更多溯源（' + node.provenanceItems.length + '）'));
    const list = el('div', 'human-evidence');
    for (const item of node.provenanceItems) {
      const row = el('div', 'human-evidence-row');
      row.appendChild(el('span', 'human-evidence-name', item.title || baseName(item.path || '')));
      row.appendChild(el('span', 'human-evidence-path', item.path || ''));
      list.appendChild(row);
    }
    pane.appendChild(list);
  }
  if (node.localNode) {
    detailRow(pane, '保存位置', '当前浏览器内存与命名空间 localStorage；未写 TREE_HOME');
    if (node.content) {
      pane.appendChild(el('div', 'detail-h', '内容'));
      pane.appendChild(el('div', 'human-summary', node.content));
    }
    if (node.acceptance) detailRow(pane, '验收要求', node.acceptance);
  }
}

function renderHumanDetail(node) {
  const box = $('#native-detail');
  if (!box) return;
  box.replaceChildren();
  const pane = el('div', 'detail-pane human-detail');
  humanDetailHead(pane, node);
  if (node.type === 'artifact' || node.type === 'deliverable') {
    if (node.instance) {
      const inst = aggEntries().find((e) => e.name === node.instance);
      pane.appendChild(el('div', 'detail-muted', '所属实例：' + ((inst && (inst.label || inst.name)) || node.instance) + '（' + ownerKindOf(inst) + '）'));
    }
    pane.appendChild(el('div', 'detail-muted', '交付件：' + (node.path || node.summary || node.title)));
    if (node.counts && node.counts.bytes) pane.appendChild(el('div', 'detail-muted', '大小：' + humanBytes(node.counts.bytes)));
    appendGrowthFacts(pane, node);
    if (node.artifactOf) {
      const back = el('button', 'ghost-btn human-back', '回到所属项目');
      back.onclick = () => enterCausalFocus(node.artifactOf, node.artifactOf, activeNode(node.artifactOf));
      pane.appendChild(back);
    }
    appendContinuation(pane, node);
    box.appendChild(pane);
    return;
  }

  if (Array.isArray(node.foldedItems)) {
    if (node.summary) pane.appendChild(el('div', 'human-summary', node.summary));
    pane.appendChild(el('div', 'detail-h', node.foldTitle || '被折对象（' + node.foldedItems.length + '）'));
    const list = el('div', 'human-milestones');
    for (const item of node.foldedItems) {
      const row = el('div', 'human-milestone');
      const main = el('div', 'human-milestone-main');
      main.appendChild(el('div', 'human-milestone-title', item.title || item.id || '未命名对象'));
      const meta = ['时间：' + humanTime(item.time)];
      if (item.statusLabel || STATUS_ZH[item.status]) meta.unshift('状态：' + (item.statusLabel || STATUS_ZH[item.status]));
      if (item.artifactTotal) meta.push(item.artifactTotal + ' 件产物');
      main.appendChild(el('div', 'human-milestone-summary', meta.join(' · ')));
      row.appendChild(main);
      list.appendChild(row);
    }
    pane.appendChild(list);
    if (node.unloadedCount) pane.appendChild(el('div', 'detail-muted', '另有 ' + node.unloadedCount + ' 条更早记录未加载，不伪造标题、状态或时间。'));
    appendContinuation(pane, node);
    box.appendChild(pane);
    return;
  }

  if (node.type === 'milestone') {
    const st = el('div', 'human-status-line');
    st.appendChild(humanStatusChip(node.status));
    if (node.at) st.appendChild(el('span', 'detail-muted', humanTime(node.at)));
    pane.appendChild(st);
    if (node.archived) pane.appendChild(el('div', 'detail-muted', '已归档：这是在用清单之外的会话，只作为关系链上的历史端点出现。'));
    if (node.retired) pane.appendChild(el('div', 'detail-muted human-retired-note', '已停用：' + (node.retiredReason || '不再维护')));
    if (node.summary) pane.appendChild(el('div', 'human-summary', node.summary));
    if (node.derivedProject && (node.artifacts || []).length) {
      pane.appendChild(el('div', 'detail-h', '关键素材/脚本（因果链上游）'));
      const list = el('div', 'human-evidence');
      for (const a of node.artifacts) {
        const row = el('div', 'human-evidence-row');
        row.appendChild(el('span', 'human-evidence-name', baseName(a.path)));
        row.appendChild(el('span', 'human-evidence-path', a.path));
        list.appendChild(row);
      }
      pane.appendChild(list);
    }
    appendCrossPeers(pane, node);
    if ((node.points || []).length) {
      pane.appendChild(el('div', 'detail-h', '做了什么'));
      const ul = el('ul', 'human-points');
      for (const p of node.points) ul.appendChild(el('li', null, p));
      pane.appendChild(ul);
    }
    if ((node.metrics || []).length) {
      pane.appendChild(el('div', 'detail-h', '当前状态'));
      const grid = el('div', 'human-metrics');
      for (const m of node.metrics) {
        const b = el('div', 'human-metric');
        b.appendChild(el('b', null, m.value));
        b.appendChild(el('span', null, m.label));
        grid.appendChild(b);
      }
      pane.appendChild(grid);
    }
    if ((node.evidence || []).length) {
      pane.appendChild(el('div', 'detail-h', '证据'));
      const ev = el('div', 'human-evidence');
      for (const path of node.evidence) {
        const row = el('div', 'human-evidence-row');
        const base = String(path).split(/[\\/]/).pop() || path;
        row.appendChild(el('span', 'human-evidence-name', base));
        row.appendChild(el('span', 'human-evidence-path', path));
        ev.appendChild(row);
      }
      pane.appendChild(ev);
    }
    if (node.derivedProject) {
      pane.appendChild(el('div', 'detail-muted', '由会话+产物索引派生；不是人工项目树。'));
      const arts = Array.isArray(node.artifacts) ? node.artifacts : [];
      const total = Number(node.counts && node.counts.artifacts) || arts.length;
      if (arts.length) {
        pane.appendChild(el('div', 'detail-h', '关键技术项（' + arts.length + ' / 全部 ' + total + ' 件）'));
        pane.appendChild(el('div', 'detail-muted', '只列主路径上的关键交付；过程素材、中间版本和截图不进主图。'));
        for (const a of arts) {
          const ab = el('div', 'prov-block');
          ab.appendChild(el('div', 'detail-path', a.path || '(未命名)'));
          const meta = [];
          if (a.kind) meta.push(a.kind);
          if (a.bytes) meta.push(humanBytes(a.bytes));
          if (meta.length) detailRow(ab, '类型/大小', meta.join(' · '));
          pane.appendChild(ab);
        }
      }
    }
    if (node.projectId) {
      const backId = node.growthNode ? 'growth:' + node.projectId : node.projectId;
      const back = el('button', 'ghost-btn human-back', '回到项目：' + (node.projectTitle || node.projectId));
      back.onclick = () => {
        state.selectedId = backId;
        renderTree();
        renderDetail(activeNode(backId));
        if (!isAgg() && !state.focusGraph && !state.causalFocus && !state.fullExpand) loadConsole(node.projectId);
      };
      pane.appendChild(back);
    }
    appendContinuation(pane, node);
    box.appendChild(pane);
    return;
  }

  if (node.type === 'group' && (isAgg() || state.focusGraph)) {
    const c = node.counts || {};
    const inst = aggEntries().find((e) => e.name === node.instance);
    const label = (inst && (inst.label || inst.name)) || node.instance;
    pane.appendChild(el('div', 'detail-muted', '所属实例：' + label + '（' + ownerKindOf(inst) + '）'));
    if (node.machineIdentity) {
      pane.appendChild(el('div', 'detail-muted', '同一机器：' + node.machineIdentity.name + '=本机实例身份，' + node.machineIdentity.treeSource + '=其 TREE_HOME 树源。'));
    }
    if (node.contributions) {
      pane.appendChild(el('div', 'detail-muted', '树贡献：' + node.contributions.nodes + ' 节点/' + node.contributions.projects + ' 项目（assignee、createdBy、verifier、provenance 并集）'));
    }
    if (node.treeSourceText) pane.appendChild(el('div', 'detail-muted', node.treeSourceText));
    if (node.sourceWarning) pane.appendChild(el('div', 'detail-muted human-retired-note', node.sourceWarning));
    pane.appendChild(el('div', 'detail-muted', '项目：' + (c.treeProjects || 0) + '/' + (c.projects || 0) + '（真实树/项目口径）'));
    pane.appendChild(el('div', 'detail-muted', c.sessions == null ? '会话索引未提供' : '会话索引：' + c.sessions));
    if (c.sessionRefs) pane.appendChild(el('div', 'detail-muted', '树内会话溯源 ' + c.sessionRefs + ' 条（不是会话总数）'));
    if (node.crossCount) pane.appendChild(el('div', 'detail-muted', '跨实例关系：' + node.crossCount + ' 条（项目卡带「跨实例」徽标，详见边/图例）'));
    const growthMode = Boolean(node.growthNode);
    const tree = growthMode ? buildGrowthTree() : buildAggregateTree();
    const projects = tree.nodes.filter((n) => n.type === 'project' && n.instance === node.instance);
    const derived = growthMode ? [] : tree.nodes.filter((n) => n.derivedProject && n.instance === node.instance);
    const sessions = Array.isArray(node.sessionSamples) ? node.sessionSamples.slice() : [];
    if (growthMode) appendGrowthFacts(pane, node);
    if (derived.length) {
      pane.appendChild(el('div', 'detail-muted', '派生项目由会话+产物索引生成，不是人工项目树；跨实例边为推断。'));
      pane.appendChild(el('div', 'detail-h', '派生项目（有产物，点一条看技术项）'));
      const list = el('div', 'human-milestones');
      for (const p of derived) {
        const row = el('div', 'human-milestone');
        row.appendChild(humanStatusChip(p.status));
        const main = el('div', 'human-milestone-main');
        main.appendChild(el('div', 'human-milestone-title', p.title));
        const nArt = (p.counts && p.counts.artifacts) || (p.artifacts || []).length;
        main.appendChild(el('div', 'human-milestone-summary', nArt + ' 件产物' + (p.space ? ' · ' + p.space : '')));
        row.appendChild(main);
        row.onclick = () => selectTechNode(p);
        list.appendChild(row);
      }
      pane.appendChild(list);
    }
    if (projects.length) {
      pane.appendChild(el('div', 'detail-h', '人工项目树（点一条看详情）'));
      const list = el('div', 'human-milestones');
      for (const p of projects) {
        const row = el('div', 'human-milestone');
        row.appendChild(humanStatusChip(p.status));
        const main = el('div', 'human-milestone-main');
        main.appendChild(el('div', 'human-milestone-title', p.fullTitle || p.title));
        if (p.counts && p.counts.milestones != null) main.appendChild(el('div', 'human-milestone-summary', (p.counts.done || 0) + ' / ' + p.counts.milestones + ' 技术节点'));
        row.appendChild(main);
        row.onclick = () => selectTechNode(p);
        list.appendChild(row);
      }
      pane.appendChild(list);
    }
    if (sessions.length) {
      pane.appendChild(el('div', 'detail-h', '会话溯源（会话不是图节点）'));
      if (c.sessions != null && c.sessions > sessions.length) pane.appendChild(el('div', 'detail-muted', '仅列出已加载 ' + sessions.length + ' 个会话（共 ' + c.sessions + ' 个）'));
      const listedSessions = sessions.slice(0, 40);
      if (listedSessions.some((s) => !reportedStatus(s))) pane.appendChild(el('div', 'detail-muted', '聚合只读：会话状态未上报'));
      const list = el('div', 'human-milestones');
      for (const s of listedSessions) {
        const row = el('div', 'human-milestone');
        const main = el('div', 'human-milestone-main');
        main.appendChild(el('div', 'human-milestone-title', s.title));
        const status = reportedStatus(s);
        const meta = ['时间：' + humanTime(s.time)];
        if (status) meta.unshift('状态：' + status);
        if (s.artifactTotal) meta.push(s.artifactTotal + ' 件产物');
        main.appendChild(el('div', 'human-milestone-summary', meta.join(' · ')));
        row.appendChild(main);
        list.appendChild(row);
      }
      pane.appendChild(list);
    }
    appendContinuation(pane, node);
    box.appendChild(pane);
    return;
  }

  const counts = node.counts || {};
  const st = el('div', 'human-status-line');
  st.appendChild(humanStatusChip(node.status));
  if (counts.milestones != null) st.appendChild(el('span', 'detail-muted', '已完成 ' + (counts.done || 0) + ' / ' + counts.milestones + ' 个技术节点'));
  pane.appendChild(st);
  if (node.summary) pane.appendChild(el('div', 'human-summary', node.summary));
  if (node.growthNode) appendGrowthFacts(pane, node);

  const KIND_ZH = { platform: '平台与前置', app: '应用与内容', tool: '工具与技能', process: '流程与自动化', other: '其他' };
  if (node.kind) pane.appendChild(el('div', 'detail-muted', '类别：' + (KIND_ZH[node.kind] || node.kind)));
  const deps = depsOf(node);
  if (deps.length) pane.appendChild(el('div', 'detail-muted', '依赖（因果/前置）：' + deps.join('、')));
  if ((node.inheritedInto || []).length) pane.appendChild(el('div', 'detail-muted', '并入：' + node.inheritedInto.join('、')));
  if ((node.supersededBy || []).length) pane.appendChild(el('div', 'detail-muted', '被取代：' + node.supersededBy.join('、')));
  if (node.orderAt) pane.appendChild(el('div', 'detail-muted', '时间/迭代序：' + node.orderAt));
  if (node.retired) pane.appendChild(el('div', 'detail-muted human-retired-note', '已退役：' + (node.retiredReason || '不再维护')));
  if (node.retired && !(node.inheritedInto || []).length && !(node.supersededBy || []).length) {
    pane.appendChild(el('div', 'detail-muted', node.growthNode ? '剪枝承接：灰桩保留；是否有新节点承接以父决策为准。' : '退役承接：未证实（只置灰，不画线）'));
  }
  if (node.origin) {
    const label = node.external ? '外援来源' : '来源';
    pane.appendChild(el('div', 'detail-muted', label + '：' + [node.origin.kind, node.origin.source, node.origin.author, node.origin.license].filter(Boolean).join(' · ')));
    if (node.origin.ref) pane.appendChild(el('div', 'detail-muted', '引用：' + node.origin.ref));
  }
  appendCrossPeers(pane, node);
  if ((node.ambiguousRefs || []).length) {
    const text = node.ambiguousRefs.map((a) => a.ref + '（候选：' + a.candidates.map((c) => c.instance).join(' / ') + '）').join('；');
    pane.appendChild(el('div', 'detail-muted', '歧义引用（未画边）：' + text));
  }

  if (node.fallback) {
    pane.appendChild(el('div', 'detail-explain', '这个项目还没有整理技术节点。后台有 ' + (counts.tasks || 0) + ' 条原始记录；切到「原始视图」或到 Git 里查看。'));
    appendContinuation(pane, node);
    box.appendChild(pane);
    return;
  }

  const data = node.growthNode ? buildGrowthTree() : ((isAgg() || state.focusGraph || state.causalFocus || state.fullExpand) ? buildAggregateTree() : buildHumanTree());
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const kids = (node.children || []).map((id) => byId.get(id)).filter(Boolean);
  if (kids.length) {
    pane.appendChild(el('div', 'detail-h', node.growthNode ? '生长分支（点一条继续查看）' : '技术节点（点一条看做了什么）'));
    const list = el('div', 'human-milestones');
    for (const k of kids) {
      const row = el('div', 'human-milestone');
      row.appendChild(humanStatusChip(k.status));
      const main = el('div', 'human-milestone-main');
      main.appendChild(el('div', 'human-milestone-title', k.title));
      if (k.summary) main.appendChild(el('div', 'human-milestone-summary', k.summary));
      row.appendChild(main);
      row.onclick = () => node.growthNode ? selectTechNode(k) : enterCausalFocus(k.projectId || node.id, k.id, k);
      list.appendChild(row);
    }
    pane.appendChild(list);
  } else {
    pane.appendChild(el('div', 'detail-muted', '还没有技术节点。'));
  }
  appendContinuation(pane, node);
  box.appendChild(pane);
}

function causalMissLine(node) {
  if (!node || !state.causalMiss || state.causalMiss.id !== node.id) return null;
  return el('div', 'detail-muted detail-causal-miss', '上下游记录：无 —— ' + state.causalMiss.reason);
}

function renderDetail(node, trigger) {
  const box = $('#native-detail');
  const drawer = detailDrawer();
  if (!box) return;
  box.replaceChildren();
  if (!node) {
    // 未选中＝零宽：浮层关闭，不占版面。
    state.detailReturnFocus = null;
    state.detailReturnFocusSig = null;
    if (drawer && detailIsOpen(drawer)) hideDetail(drawer);
    return;
  }
  if (state.viewMode === 'tech' && (node.human || node.growthNode)) {
    renderHumanDetail(node);
    if ((isAgg() || state.focusGraph || state.causalFocus || state.fullExpand) && node.instance) box.insertBefore(aggBanner(node), box.firstChild);
    const miss = causalMissLine(node);
    if (miss) box.appendChild(miss);
    openDetailPopover(trigger);
    return;
  }
  const byId = new Map((isAgg() ? buildAggregateTree().nodes : ((state.tree && state.tree.nodes) || [])).map((n) => [n.id, n]));
  const pane = el('div', 'detail-pane');
  const head = el('div', 'detail-head');
  head.appendChild(el('span', 'tree-type ' + node.type, TYPE_ZH[node.type] || node.type));
  head.appendChild(el('span', 'detail-title', node.type === 'iteration' && /^会话备注/.test(String(node.title || '')) ? String(node.title).replace(/^会话备注/, '会话记录') : node.title));
  if (node.type === 'project' && !isAgg() && !state.causalFocus && !state.fullExpand) {
    const causalBtn = el('button', 'ghost-btn', '看因果链');
    causalBtn.onclick = () => enterCausalFocus(node.id, node.id, node);
    head.appendChild(causalBtn);
  }
  pane.appendChild(head);
  const chain = [];
  let walk = node;
  for (let i = 0; walk && i < 32; i += 1) { chain.unshift(walk.title); walk = walk.parentId != null ? byId.get(walk.parentId) : null; }
  if (chain.length > 1) pane.appendChild(el('div', 'detail-crumb', chain.join(' / ')));

  const info = el('div', 'prov-block');
  detailRow(info, '状态', node.role === 'instance'
    ? (node.statusLabel || taskStatusLabel(node))
    : taskStatusLabel(node) + (node.statusDerived ? '（按子任务汇总）' : ''));
  if (node.role === 'instance' && node.note) detailRow(info, '说明', node.note);
  if (node.delivery) detailRow(info, '交付', (node.delivery.by || '—') + ' · ' + humanTime(node.delivery.at));
  if (node.acceptance) detailRow(info, '验收', (node.acceptance.status || '—') + ' · ' + (node.acceptance.by || '—') + ' · ' + humanTime(node.acceptance.at));
  if (node.legacyDone) detailRow(info, '账别', '历史账：旧版 done，缺 delivery/acceptance', 'bad');
  if (node.legacyArchived || (node.acceptance && node.acceptance.status === 'archived')) detailRow(info, '账别', '历史账已归档；保留原记录，不冒充验收', 'bad');
  detailRow(info, '负责人', node.assignee || '—');
  detailRow(info, '创建', (node.createdBy || '—') + ' · ' + humanTime(node.createdAt));
  detailRow(info, '最近', humanTime(node.updatedAt));
  if (node.counts) {
    const c = Object.entries(node.counts).filter(([k]) => k !== 'iterations').map(([k, v]) => (STATUS_ZH[k] || k) + ' ' + v).join(' · ');
    detailRow(info, '下级', c);
  }
  pane.appendChild(info);

  if (node.type === 'iteration' && /^会话备注/.test(String(node.title || ''))) {
    const exp = el('div', 'detail-explain');
    exp.appendChild(el('div', 'detail-explain-title', '这是什么？'));
    exp.appendChild(el('div', null, '这是 registry.md 的「会话备注」分节，记的是那个阶段的会话流水与对应事项，不是项目目标。下面 ' + ((node.counts && node.counts.tasks) || 0) + ' 条是原始记录标题，点一条看出处。'));
    pane.appendChild(exp);
  }

  const kids = (node.children || []).map((id) => byId.get(id)).filter(Boolean);
  if (kids.length) {
    pane.appendChild(el('div', 'detail-h', '下级（点一行进入）'));
    const kb = el('div', 'detail-children');
    for (const k of kids) {
      const row = el('div', 'detail-child');
      row.appendChild(el('span', 'tree-type ' + k.type, TYPE_ZH[k.type] || k.type));
      row.appendChild(el('span', 'detail-child-title', k.title));
      const c = k.counts || {};
      const bits = [];
      if (c.tasks != null) bits.push(c.tasks + ' 任务');
      if (k.status) bits.push(STATUS_ZH[k.status] || k.status);
      if (bits.length) row.appendChild(el('span', 'detail-child-meta', bits.join(' · ')));
      row.onclick = () => { ensureVisible(k.id); state.selectedId = k.id; renderTree(); renderDetail(k, row); loadConsole(k.id); };
      kb.appendChild(row);
    }
    pane.appendChild(kb);
  }

  if (node.type === 'project') {
    const tasks = [];
    for (const it of kids) for (const tid of it.children || []) {
      const t = byId.get(tid);
      if (t && t.type === 'task') tasks.push({ task: t, iteration: it });
    }
    if (tasks.length) {
      pane.appendChild(el('div', 'detail-h', '任务清单（' + tasks.length + '）'));
      const tb = el('div', 'detail-tasks');
      for (const item of tasks.slice(0, 200)) {
        const row = el('div', 'detail-task');
        row.appendChild(el('span', 'tree-dot ' + (item.task.status || '')));
        const main = el('div', 'detail-task-main');
        main.appendChild(el('div', 'detail-task-title', item.task.title));
        const raw = item.task.provenance && item.task.provenance.text ? String(item.task.provenance.text) : '';
        if (raw) main.appendChild(el('div', 'detail-task-raw', raw));
        row.appendChild(main);
        row.appendChild(el('span', 'detail-task-iter', item.iteration.title));
        if (item.task.status) row.appendChild(el('span', 'tree-status ' + item.task.status, taskStatusLabel(item.task)));
        row.onclick = () => { ensureVisible(item.task.id); state.selectedId = item.task.id; renderTree(); renderDetail(item.task, row); loadConsole(item.task.id); };
        tb.appendChild(row);
      }
      pane.appendChild(tb);
      if (tasks.length > 200) pane.appendChild(el('div', 'detail-muted', '只显示前 200 条，共 ' + tasks.length + ' 条'));
    }
  }

  pane.appendChild(el('div', 'detail-h', '溯源'));
  const prov = el('div', 'prov-block');
  detailRow(prov, '来源', node.provenance && node.provenance.source ? node.provenance.source : '—');
  if (node.provenance && node.provenance.line) detailRow(prov, '出处行', 'L' + node.provenance.line);
  detailRow(prov, '时间', humanTime(node.provenance && node.provenance.at));
  if (node.provenance && node.provenance.text) prov.appendChild(el('div', 'detail-raw', node.provenance.text));
  pane.appendChild(prov);

  const arts = Array.isArray(node.artifacts) ? node.artifacts : [];
  if (arts.length) {
    pane.appendChild(el('div', 'detail-h', '产物'));
    for (const a of arts) {
      const ab = el('div', 'prov-block');
      ab.appendChild(el('div', 'detail-path', a.path || '(无路径)'));
      if (a.exists) {
        detailRow(ab, '大小', humanBytes(a.bytes) + (a.directory ? '（目录）' : ''));
        if (a.sha256) detailRow(ab, 'sha256', a.sha256.slice(0, 16) + '…');
      } else {
        detailRow(ab, '证据', '缺失（' + (a.reason || 'missing') + '）', 'bad');
      }
      pane.appendChild(ab);
    }
  }
  if (node.git) {
    pane.appendChild(el('div', 'detail-h', 'git'));
    const gb = el('div', 'prov-block');
    detailRow(gb, '仓库', node.git.repo || '—');
    detailRow(gb, '分支', node.git.branch || (node.git.detached ? 'detached' : '—'));
    detailRow(gb, '提交', node.git.commit ? String(node.git.commit.short || '') + ' ' + String(node.git.commit.subject || '') : '—');
    pane.appendChild(gb);
  }
  appendContinuation(pane, node);
  box.appendChild(pane);
  if ((isAgg() || state.focusGraph || state.causalFocus || state.fullExpand) && node.instance) box.insertBefore(aggBanner(node), box.firstChild);
  const miss = causalMissLine(node);
  if (miss) box.appendChild(miss);
  openDetailPopover(trigger);
}

// —— 工单 #26 任意节点续接包：详情即接续入口 ——
// 只读：把视图里的派生 id 反解回该实例联络站树中的原始节点，只用现有字段组包。
// 不新增协议、不新增后端、不发写请求；会话只进详情与溯源，永不进图。
const CONT_REAL_TYPES = new Set(['project', 'iteration', 'task', 'artifact', 'skill']);
const CONT_SYNTH = /^(agg:|h:|growth:|hm:|hp:)/;
const CONT_VIEW_REASON = {
  root: '这是视图根，只作导航，不是联络站树里的节点，不作为续接根。',
  group: '这是分组（cluster），只作导航，不作为续接根；下面列出真实节点，点一条再续。',
  fold: '这是折计（fold），只汇总不展开的对象，不作为续接根；下面列出被折的真实对象。',
  stump: '这是剪枝灰桩，保留的是已退役记录，不作为续接根；续接请选父决策的后继节点。',
  decision: '这是视图派生的决策节点，不作为续接根；续接请选它下面的后继项目。',
  deliverable: '这是视图派生的交付件，不作为续接根；产物证据照列，续接根用所属项目或任务。',
};

function treePayloadFor(instance) {
  const name = instance || state.instance;
  if (!name || name === '__all__') return state.tree;
  const entry = aggEntries().find((e) => e.name === name);
  if (entry && entry.ok && entry.tree) return entry.tree;
  return name === state.instance ? state.tree : null;
}

function stripNs(id) {
  const s = String(id == null ? '' : id);
  const m = /^(.+?)::(.+)$/.exec(s);
  return m ? m[2] : s;
}

function continuationSourceFacts(payload, raw) {
  const git = (payload && payload.repo && payload.repo.git) || (raw && raw.git) || null;
  const num = (v) => (v == null ? null : v);
  return {
    treeHome: (payload && payload.treeHome) || null,
    version: num(payload && payload.version),
    seq: num(payload && payload.seq),
    rev: num(payload && payload.rev),
    generatedAt: (payload && payload.generatedAt) || null,
    repo: git ? (git.repo || git.path || null) : null,
    branch: git ? (git.branch || (git.detached ? 'detached' : null)) : null,
    head: git ? (git.head || null) : null,
    commitShort: git && git.commit ? (git.commit.short || null) : null,
    commitSubject: git && git.commit ? (git.commit.subject || null) : null,
    entryId: (raw && raw.entryId) || null,
  };
}

function continuationViewId(rawId, instance) {
  if (!rawId) return null;
  const data = currentTreeData();
  const ns = instance ? instance + '::' + rawId : rawId;
  const candidates = [rawId, ns, 'growth:' + ns, 'growth:' + rawId];
  for (const cand of candidates) {
    const hit = data.nodes.find((n) => n.id === cand || n.origId === rawId);
    if (hit) return hit.id;
  }
  const agg = buildAggregateTree().nodes.find((n) => n.id === ns || n.origId === rawId);
  return agg ? agg.id : null;
}

function continuationResolve(node) {
  const out = {
    kind: 'view', reason: null, node, instance: null, rawId: null, raw: null,
    payload: null, source: null, milestoneId: null, anchorId: null,
  };
  if (!node) { out.kind = 'none'; out.reason = '未选中节点。'; return out; }
  const instance = node.instance || (isAgg() ? null : state.instance) || null;
  out.instance = instance;
  const payload = treePayloadFor(node.sourceInstance || instance);
  out.payload = payload;
  if (node.localNode) {
    out.kind = 'local';
    out.reason = '本机浏览器节点：只存当前浏览器内存与命名空间 localStorage，未写 TREE_HOME。';
    out.anchorId = node.parentId || null;
    return out;
  }
  const list = ((payload && payload.nodes) || []);
  const byId = new Map(list.map((n) => [n.id, n]));
  const realOf = (id) => { const n = byId.get(id); return n && CONT_REAL_TYPES.has(n.type) ? n : null; };
  const q = node.quarantine || null;
  if (q) {
    const raw = byId.get(stripNsInstance(node));
    out.kind = 'orphan';
    out.raw = raw || null;
    out.rawId = raw ? raw.id : stripNsInstance(node);
    out.reason = 'orphan：先核归属再续。父归属未定（reason：' + (q.reason || '未知') + '，原 parentId：' + (q.originalParentId || '未知') + '）。';
    out.source = continuationSourceFacts(payload, out.raw);
    out.anchorId = out.rawId;
    return out;
  }
  const wanted = [];
  if (node.origId) wanted.push(node.origId);
  wanted.push(stripNsInstance(node));
  if (node.sourceId) wanted.push(stripNs(node.sourceId));
  for (const cand of wanted) {
    if (!cand || CONT_SYNTH.test(cand)) continue;
    const hit = realOf(cand);
    if (hit) {
      out.kind = 'real'; out.raw = hit; out.rawId = hit.id;
      out.source = continuationSourceFacts(payload, hit);
      out.anchorId = hit.id;
      return out;
    }
  }
  if (node.type === 'milestone') {
    const pid = node.projectId ? stripNs(node.projectId) : null;
    const hit = pid ? realOf(pid) : null;
    if (hit) {
      out.kind = 'milestone';
      out.raw = hit; out.rawId = hit.id;
      out.milestoneId = stripNs(node.id).split('/').pop() || null;
      out.reason = '人工树技术节点（来源 human-tree.json），不是 entries 树节点：续接根取所属项目，里程碑号照录。';
      out.source = continuationSourceFacts(payload, hit);
      out.anchorId = hit.id;
      return out;
    }
  }
  out.reason = CONT_VIEW_REASON[node.type] || ('这是视图派生节点（' + (TYPE_ZH[node.type] || node.type) + '），不作为续接根。');
  let walk = node.parentId != null ? { id: node.parentId } : null;
  const viewNodes = new Map(currentTreeData().nodes.map((n) => [n.id, n]));
  for (let i = 0; walk && i < 32; i += 1) {
    const cur = viewNodes.get(walk.id);
    if (!cur) break;
    const cand = cur.origId ? realOf(cur.origId) : realOf(stripNsInstance(cur));
    if (cand) { out.anchorId = cand.id; break; }
    walk = cur.parentId != null ? { id: cur.parentId } : null;
  }
  return out;
}

function stripNsInstance(node) {
  const s = String(node.id == null ? '' : node.id);
  const stripped = s.replace(/^growth:/, '');
  return stripNs(stripped);
}

function continuationArtifacts(ref, node) {
  const src = (ref.raw && Array.isArray(ref.raw.artifacts) && ref.raw.artifacts.length ? ref.raw.artifacts : null)
    || (Array.isArray(node.artifacts) ? node.artifacts : null);
  const out = [];
  for (const a of src || []) {
    if (!a) continue;
    out.push({
      path: a.path || '(无路径)',
      exists: a.exists !== false && !a.missing,
      bytes: a.bytes == null ? null : a.bytes,
      sha256: a.sha256 || null,
      mtime: a.mtime || null,
      reason: a.reason || (a.missing ? 'missing' : null),
    });
  }
  if (!out.length && node.type === 'deliverable' && node.path) {
    out.push({
      path: node.path, exists: true,
      bytes: (node.counts && node.counts.bytes) || null,
      sha256: node.materialSource === 'sha256' ? node.materialHash : null,
      mtime: null, reason: null,
    });
  }
  return out;
}

function continuationAncestors(node) {
  const nodes = currentTreeData().nodes;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const chain = [];
  let walk = node;
  for (let i = 0; walk && i < 32; i += 1) {
    chain.unshift({ id: walk.id, title: walk.fullTitle || walk.title || '(无标题)', type: walk.type, rawId: walk.origId || null, instance: walk.instance || null });
    walk = walk.parentId != null ? byId.get(walk.parentId) : null;
  }
  return chain;
}

function continuationChildren(ref, node) {
  const payload = ref.payload;
  const list = (payload && payload.nodes) || [];
  const byId = new Map(list.map((n) => [n.id, n]));
  const out = [];
  const src = ref.raw && Array.isArray(ref.raw.children) ? ref.raw.children : [];
  for (const cid of src) {
    const c = byId.get(cid);
    if (!c) { out.push({ rawId: cid, viewId: null, type: null, title: '(该 id 不在本实例树中)', status: null, missing: true }); continue; }
    out.push({
      rawId: c.id, viewId: continuationViewId(c.id, node.sourceInstance || ref.instance), type: c.type,
      title: c.title || '(无标题)', status: c.status || null,
      quarantined: Boolean(c.quarantine), missing: false,
    });
  }
  if (!out.length && Array.isArray(node.foldedItems)) {
    for (const it of node.foldedItems) {
      out.push({
        rawId: stripNs(it.id), viewId: continuationViewId(stripNs(it.id), it.sourceInstance || node.sourceInstance || node.instance), type: it.type || 'project',
        title: it.title || '(无标题)', status: it.status || null, quarantined: false, missing: false,
      });
    }
  }
  return out;
}

function continuationSuccessors(ref, node) {
  const raw = ref.raw || {};
  const links = Array.isArray(raw.links) ? raw.links : [];
  return {
    inheritedInto: (node.inheritedInto || raw.inheritedInto || []).slice(),
    supersededBy: (node.supersededBy || raw.supersededBy || []).slice(),
    dependsOn: (node.dependsOn || raw.dependsOn || []).slice(),
    links: links.map((l) => ({ type: l.type || 'link', to: l.to || null })),
    ambiguousRefs: (node.ambiguousRefs || []).slice(),
    unresolvedRefs: (node.unresolvedRefs || []).slice(),
  };
}

function continuationGaps(node, ref, info) {
  const gaps = [];
  const q = node.quarantine || null;
  if (q) gaps.push('orphan 归属未定（reason：' + (q.reason || '未知') + '，原 parentId：' + (q.originalParentId || '未知') + '，entryId：' + (q.entryId || '未知') + '）——先核归属再续');
  if (!ref.rawId && ref.kind !== 'orphan') gaps.push('无稳定树地址：' + (CONT_VIEW_REASON[node.type] ? node.type + ' 属视图派生' : '该 id 不在本实例树中'));
  if (!ref.payload) gaps.push('实例树未取到（联络站不在线或未提供项目树）：实例 ' + (ref.instance || '未知'));
  const viewNodes = new Set(currentTreeData().nodes.map((n) => n.id));
  if (node.parentId != null && !viewNodes.has(node.parentId)) gaps.push('父节点缺失：' + node.parentId);
  for (const a of info.successors.ambiguousRefs) {
    gaps.push('歧义引用（未画边）：' + (a.field ? a.field + '=' : '') + a.ref + '（候选：' + (a.candidates || []).map((c) => c.instance + '/' + c.title).join(' / ') + '）');
  }
  for (const u of info.successors.unresolvedRefs) gaps.push('未解析引用：' + (u.field ? u.field + '=' : '') + u.ref);
  for (const c of info.children) if (c.missing) gaps.push('子节点 id 不在树中：' + c.rawId);
  for (const a of info.artifacts) {
    if (!a.exists) gaps.push('产物缺失：' + a.path + '（' + (a.reason || 'missing') + '）');
    else if (!a.sha256) gaps.push('产物缺 sha256：' + a.path);
  }
  if (node.legacyDone) gaps.push('历史账：旧版 done，缺 delivery/acceptance');
  if (node.legacyArchived || (node.acceptance && node.acceptance.status === 'archived')) gaps.push('历史账已归档：保留原记录，不冒充验收');
  if (node.localNode) gaps.push('本机浏览器节点：未写 TREE_HOME，无稳定树地址；续接根用父节点');
  if (node.retired && !(info.successors.inheritedInto.length || info.successors.supersededBy.length)) gaps.push('退役承接未证实（只置灰，不画线）');
  return [...new Set(gaps)];
}

function continuationInfo(node) {
  const ref = continuationResolve(node);
  const raw = ref.raw || {};
  const info = {
    kind: ref.kind, reason: ref.reason, continuable: ['real', 'milestone', 'orphan'].includes(ref.kind),
    instance: ref.instance, ownerKind: ownerKindOf(aggEntries().find((e) => e.name === ref.instance)),
    rawId: ref.rawId, anchorId: ref.anchorId, milestoneId: ref.milestoneId,
    address: ref.rawId && (node.sourceInstance || ref.instance) ? (node.sourceInstance || ref.instance) + '::' + ref.rawId : (ref.rawId || null),
    title: node && (node.fullTitle || node.title) || '(无标题)',
    nodeType: node ? node.type : null, rawType: raw.type || null,
    status: (ref.kind === 'real' ? raw.status : null) || (node && node.status) || null,
    statusDerived: Boolean(raw.statusDerived),
    assignee: raw.assignee || (node && node.assignee) || null,
    createdBy: raw.createdBy || (node && node.createdBy) || null,
    createdAt: raw.createdAt || null, updatedAt: raw.updatedAt || null,
    delivery: raw.delivery || (node && node.delivery) || null,
    acceptance: raw.acceptance || (node && node.acceptance) || null,
    verifier: raw.verifier || null,
    evidenceRef: raw.evidenceRef || null,
    source: ref.source || continuationSourceFacts(ref.payload, raw),
    ancestors: continuationAncestors(node),
    children: continuationChildren(ref, node),
    successors: continuationSuccessors(ref, node),
    artifacts: continuationArtifacts(ref, node),
    provenance: raw.provenance || (node && node.provenance) || null,
    history: Array.isArray(raw.history) ? raw.history.slice(-5).reverse() : [],
    sessionIds: [raw.sessionId, node && node.sessionId].filter((v, i, a) => v && a.indexOf(v) === i),
    gaps: [],
  };
  if (node && node.counts && node.counts.sessionRefs != null) info.sessionRefsInTree = node.counts.sessionRefs;
  const inst = aggEntries().find((e) => e.name === ref.instance);
  if (inst) {
    info.instanceLabel = inst.label || inst.name;
    info.instanceTransport = inst.transport || null;
    info.instanceOnline = Boolean(inst.ok);
    info.instanceNote = (inst.error && (inst.error.code || inst.error.message)) || inst.statusLabel || null;
  }
  info.gaps = continuationGaps(node, ref, info);
  info.statusLabel = taskStatusLabel({
    status: info.status, delivery: info.delivery, acceptance: info.acceptance,
    legacyDone: node.legacyDone || raw.legacyDone, legacyArchived: node.legacyArchived || raw.legacyArchived,
    completed: node.completed || raw.completed,
  });
  info.markdown = info.continuable ? continuationMarkdown(info) : '';
  return info;
}

function fmtLine(label, value) { return '- ' + label + '：' + (value == null || value === '' ? '—' : value); }

function continuationMarkdown(info) {
  const L = [];
  const zh = TYPE_ZH[info.rawType || info.nodeType] || info.rawType || info.nodeType;
  L.push('# 续接包：' + info.title, '');
  L.push('> ' + (info.kind === 'orphan' ? 'orphan：先核归属再续（下面地址与证据均为现读，归属未定不当作已闭合）。'
    : info.kind === 'milestone' ? '人工树技术节点：续接根取所属项目，里程碑号照录（非 entries 树节点）。'
      : '本包由面板详情就地生成，全部字段来自该实例联络站现读。'), '');
  L.push(fmtLine('节点地址', '`' + (info.address || '无稳定树地址') + '`'));
  if (info.milestoneId) L.push(fmtLine('里程碑号', '`' + info.milestoneId + '`（human-tree.json 字段，非树节点 id）'));
  L.push(fmtLine('实例', (info.instanceLabel || info.instance || '未知') + '（' + info.ownerKind + (info.instanceTransport ? ' · ' + info.instanceTransport : '') + (info.instanceOnline ? ' · 联络站在线' : ' · 联络站不在线') + '）'));
  L.push(fmtLine('类型', zh + (info.kind === 'orphan' ? ' · 已隔离' : '')));
  L.push(fmtLine('状态', info.statusLabel + (info.statusDerived ? '（按子任务汇总）' : '')));
  L.push(fmtLine('负责人', info.assignee));
  L.push(fmtLine('创建/最近', (info.createdBy || '—') + ' · ' + humanTime(info.createdAt) + ' → ' + humanTime(info.updatedAt)));
  if (info.delivery) L.push(fmtLine('交付', (info.delivery.by || '—') + ' · ' + humanTime(info.delivery.at)));
  if (info.acceptance) L.push(fmtLine('验收', (info.acceptance.status || '—') + ' · ' + (info.acceptance.by || '—') + ' · ' + humanTime(info.acceptance.at) + (info.acceptance.note ? ' · ' + info.acceptance.note : '')));
  const s = info.source || {};
  L.push(fmtLine('TREE_HOME', s.treeHome ? '`' + s.treeHome + '`' : '未知'));
  L.push(fmtLine('来源 Git', [s.repo, s.branch, s.head].filter(Boolean).map((x) => '`' + x + '`').join(' · ') || '未知'));
  if (s.commitShort) L.push(fmtLine('树提交', '`' + s.commitShort + '` ' + (s.commitSubject || '')));
  L.push(fmtLine('树版本', 'version ' + (s.version == null ? '未知' : s.version) + ' · seq ' + (s.seq == null ? '未知' : s.seq) + ' · rev ' + (s.rev == null ? '未知' : s.rev) + ' · 生成于 ' + (s.generatedAt || '未知')));
  if (s.entryId) L.push(fmtLine('entryId', '`' + s.entryId + '`（entries.jsonl 已追加行，本包不改写）'));
  L.push('', '## 祖先链', '');
  if (info.ancestors.length > 1) {
    for (const a of info.ancestors) L.push('- ' + (TYPE_ZH[a.type] || a.type) + ' · ' + a.title + (a.rawId && a.instance ? ' · `' + a.instance + '::' + a.rawId + '`' : ' · （视图节点，无树地址）'));
  } else L.push('- 无（本节点已在视图顶层）');
  L.push('', '## 真实子节点（' + info.children.length + '）', '');
  if (info.children.length) {
    for (const c of info.children) {
      L.push('- [' + ((TYPE_ZH[c.type] || c.type || '未知')) + '] ' + c.title + (c.status ? ' · ' + (STATUS_ZH[c.status] || c.status) : '')
        + (c.quarantined ? ' · 已隔离（先核归属再续）' : '') + ' · `' + (c.rawId || '?') + '`');
    }
  } else L.push('- 无');
  const su = info.successors;
  L.push('', '## 真实后继与关系', '');
  L.push('- 并入（inheritedInto）：' + (su.inheritedInto.length ? su.inheritedInto.join('、') : '无'));
  L.push('- 被取代（supersededBy）：' + (su.supersededBy.length ? su.supersededBy.join('、') : '无'));
  L.push('- 依赖（dependsOn）：' + (su.dependsOn.length ? su.dependsOn.join('、') : '无'));
  L.push(fmtLine('links', su.links.length ? su.links.map((l) => l.type + ' → `' + (l.to || '?') + '`').join('；') : '无'));
  L.push('', '## 产物与哈希（' + info.artifacts.length + '）', '');
  if (info.artifacts.length) {
    info.artifacts.forEach((a, i) => {
      L.push((i + 1) + '. `' + a.path + '`');
      L.push('   - ' + (a.exists ? '存在 · ' + humanBytes(a.bytes) + ' · sha256 `' + (a.sha256 || '缺失（未记录）') + '`' : '缺失（' + (a.reason || 'missing') + '）'));
      if (a.mtime) L.push('   - mtime：' + humanTime(a.mtime));
    });
  } else L.push('- 无（本节点未挂产物）');
  L.push('', '## 溯源', '');
  const p = info.provenance || {};
  L.push(fmtLine('来源', p.source));
  L.push(fmtLine('出处行', p.line ? 'L' + p.line : null));
  L.push(fmtLine('时间', p.at ? humanTime(p.at) : null));
  L.push(fmtLine('原文', p.text || null));
  if (info.evidenceRef) L.push(fmtLine('证据文件', '`' + info.evidenceRef + '`'));
  if (info.history.length) {
    L.push(fmtLine('最近变更（' + info.history.length + ' 条，新在前）', ''));
    for (const h of info.history) L.push('  - ' + humanTime(h.at) + ' · ' + (h.who || '—') + ' · ' + (h.status || h.action || '—') + (h.text ? ' · ' + h.text : ''));
  }
  L.push('', '## 实例与会话溯源', '');
  L.push(fmtLine('实例', (info.instanceLabel || info.instance || '未知') + ' · ' + info.ownerKind));
  if (info.instanceNote) L.push(fmtLine('实例状态', info.instanceNote));
  L.push(fmtLine('会话', info.sessionIds.length ? info.sessionIds.map((x) => '`' + x + '`').join('、') + '（只进溯源，不作为图节点）' : '本节点无 sessionId'));
  if (info.sessionRefsInTree != null) L.push(fmtLine('树内会话溯源条数', info.sessionRefsInTree + '（不是会话总数）'));
  L.push('', '## 未闭合栏', '');
  if (info.gaps.length) for (const g of info.gaps) L.push('- ' + g);
  else L.push('- 无');
  L.push('', '## 接续通道（现有协议，不新增）', '');
  L.push('- 只读增量：`GET /api/tree/events?since=' + (s.seq == null ? '<seq>' : s.seq) + '&node=' + (info.rawId || '<节点 id>') + '`');
  L.push('- 写回活树：MCP `link_task_update`（task=`' + (info.rawId || '<节点 id>') + '`）/ `link_task_add`；一笔 = entries.jsonl 追加一行 + 重建 + TREE_HOME 提交');
  if (s.treeHome) L.push('- 历史即版本：`git -C ' + s.treeHome + ' log --oneline`');
  L.push('', '## 回执要求', '');
  L.push('1. 回传本节点地址与所用产物 sha256。');
  L.push('2. 列出实际变更的文件路径、size 与 sha12。');
  L.push('3. 给出验收结果与证据；未完成项如实列出。');
  L.push('4. 本面板未投递信箱、未提交 Git、未 push；需执行时由管理方另行派单。');
  return L.join('\n');
}

function appendContinuation(pane, node) {
  if (!node) return;
  let info;
  try { info = continuationInfo(node); } catch (e) { info = null; }
  const box = el('div', 'cont-block');
  box.appendChild(el('div', 'detail-h', '续接（任意节点续接包）'));
  if (!info) {
    box.appendChild(el('div', 'detail-muted cont-no', '续接信息未能生成：本面板只读，不伪造地址。'));
    pane.appendChild(box);
    return;
  }
  box.appendChild(el('div', 'detail-muted ' + (info.continuable ? 'cont-yes' : 'cont-no'),
    info.continuable ? (info.kind === 'orphan' ? 'orphan：先核归属再续。' : '可作为续接根：下面一键生成 Markdown 续接包。') : info.reason));
  if (info.address || info.anchorId) {
    detailRow(box, info.address ? '节点地址' : '续接根地址', '`' + (info.address || info.anchorId) + '`');
  }
  if (info.ancestors.length > 1) {
    box.appendChild(el('div', 'detail-h', '祖先链（点一级跳过去）'));
    const crumb = el('div', 'cont-crumb');
    for (const a of info.ancestors) {
      const btn = el('button', 'ghost-btn cont-crumb-btn', (TYPE_ZH[a.type] || a.type) + ' · ' + a.title);
      btn.type = 'button';
      btn.onclick = () => gotoContinuationNode(a.id);
      crumb.appendChild(btn);
    }
    box.appendChild(crumb);
  }
  if (!info.continuable && info.children.length) {
    box.appendChild(el('div', 'detail-h', '真实子节点（点一条再续）'));
    const list = el('div', 'human-milestones');
    for (const c of info.children.slice(0, 40)) {
      const target = c.viewId || c.rawId;
      if (!target) continue;
      const row = el('div', 'human-milestone');
      const main = el('div', 'human-milestone-main');
      main.appendChild(el('div', 'human-milestone-title', (TYPE_ZH[c.type] || c.type || '未知') + ' · ' + c.title));
      main.appendChild(el('div', 'human-milestone-summary', (c.status ? (STATUS_ZH[c.status] || c.status) : '状态未记录') + ' · ' + (c.rawId || '')));
      row.appendChild(main);
      row.onclick = () => gotoContinuationNode(target);
      list.appendChild(row);
    }
    box.appendChild(list);
  }
  if (info.gaps.length) {
    box.appendChild(el('div', 'detail-h', '未闭合栏（' + info.gaps.length + '）'));
    const g = el('div', 'cont-gaps');
    for (const item of info.gaps) g.appendChild(el('div', 'cont-gap', item));
    box.appendChild(g);
  } else {
    detailRow(box, '未闭合栏', '无');
  }
  if (info.continuable && info.markdown) {
    const wrap = el('div', 'cont-actions');
    let pre = null;
    const status = el('span', 'detail-muted cont-status', '');
    const build = el('button', 'primary-btn', '一键生成续接包');
    build.type = 'button';
    const copy = el('button', 'ghost-btn', '复制');
    copy.type = 'button';
    copy.hidden = true;
    const save = el('button', 'ghost-btn', '保存 .md');
    save.type = 'button';
    save.hidden = true;
    const show = () => {
      pre = el('pre', 'cont-package');
      pre.textContent = info.markdown;
      wrap.insertBefore(pre, status);
      build.hidden = true;
      copy.hidden = false;
      save.hidden = false;
      status.textContent = '已生成；只读，未投递、未提交。';
    };
    build.onclick = () => { if (!pre) show(); };
    copy.onclick = async () => {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(info.markdown);
        else throw new Error('无剪贴板接口');
        status.textContent = '续接包已复制；尚未投递。';
      } catch { status.textContent = '复制失败：本面板不代投，请选中文字手动复制或点「保存 .md」。'; }
    };
    save.onclick = () => {
      const blob = new Blob([info.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = el('a');
      link.href = url;
      link.download = 'agent-link-cont-' + String(info.rawId || node.id).replace(/[^A-Za-z0-9._-]+/g, '_') + '.md';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      status.textContent = '已在本机另存 .md；未写 TREE_HOME。';
    };
    wrap.append(build, copy, save, status);
    box.appendChild(wrap);
  }
  pane.appendChild(box);
}

function gotoContinuationNode(id) {
  if (!id) return;
  const data = currentTreeData();
  const hit = data.nodes.find((n) => n.id === id);
  if (!hit) return;
  if (['project', 'decision', 'milestone', 'deliverable'].includes(hit.type)) state.growthProjectLayer = false;
  ensureVisible(id);
  state.selectedId = id;
  state.causalMiss = null;
  renderTree();
  renderDetail(hit);
}

function aggBanner(node) {
  const bar = el('div', 'agg-jump');
  const inst = aggEntries().find((e) => e.name === node.instance);
  const label = (inst && (inst.label || inst.name)) || node.instance;
  const kind = ownerKindOf(inst);
  bar.appendChild(el('span', 'agg-jump-inst', '实例：' + label + '（' + kind + '）'));
  if (inst && inst.ok) {
    const btn = el('button', 'ghost-btn agg-jump-btn', '进入实例控制台 →');
    btn.onclick = () => { if (window.__openProjectInstance) window.__openProjectInstance(node.instance); };
    bar.appendChild(btn);
  } else if (inst && inst.transport === 'registry') {
    bar.appendChild(el('span', 'agg-jump-off', '注册成员无联络站（' + (inst.statusLabel || '可投递') + '）：投递走 harness 通道，不进控制台'));
  } else {
    bar.appendChild(el('span', 'agg-jump-off', '该实例联络站不在线，无法进入'));
  }
  return bar;
}

// ---------------- 节点控制台 ----------------

let consoleES = null;
let consoleESInstance = null;
let consoleTimer = null;

// 选中节点 → 控制台：能落到本实例的树节点就加载；跨实例节点只说明，不发请求。
// 控制台已随详情进入非模态浮层：选中即见，不再需要展开 dock 面板。
function openConsoleFor(node) {
  if (!node) { renderConsole(null); return; }
  const id = consoleNodeId(node);
  if (id) { loadConsole(id); return; }
  if (node.instance && node.instance !== state.instance) {
    state.console = { nodeId: null, loading: false, data: null, error: null, draft: '', note: '' };
    renderConsole(null, '该节点属于实例 ' + node.instance + '，控制台只连当前实例 ' + state.instance + '。');
    return;
  }
  renderConsole(null);
}

async function loadConsole(nodeId, ownerOverride = null) {
  if (isAgg()) { renderConsole(null); return; }
  if (!nodeId) { state.console = { nodeId: null, loading: false, data: null, error: null, draft: '', note: '' }; renderConsole(null); return; }
  if (state.console.nodeId !== nodeId) { state.console.draft = ''; state.console.data = null; state.console.note = ''; }
  state.console.nodeId = nodeId;
  state.console.loading = true;
  state.console.error = null;
  renderConsole(nodeById(nodeId));
  try {
    const qs = new URLSearchParams({ panel: state.instance, node: nodeId });
    if (ownerOverride) qs.set('owner', ownerOverride);
    const r = await fetch('/api/console?' + qs.toString(), { cache: 'no-store' }).then((x) => x.json());
    if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '控制台接口异常');
    if (state.console.nodeId !== nodeId) return;
    state.console.data = r;
    state.console.loading = false;
  } catch (e) {
    state.console.loading = false;
    state.console.error = String((e && e.message) || e);
  }
  renderConsole(nodeById(nodeId));
}

function consoleStatusZh(s) {
  return ({ queued: '排队', sent: '已发送', failed: '失败', ok: '成功', error: '错误' })[s] || s || '';
}

function renderConsole(node, hint) {
  const box = $('#console-content');
  const sub = $('#console-sub');
  if (!box) return;
  box.replaceChildren();
  if (isAgg()) {
    if (sub) sub.textContent = '聚合只读';
    box.appendChild(el('div', 'console-empty', '聚合视图只读：点树上的卡片看详情，再点详情里的「进入实例」跳到该实例自己的控制台下指令。'));
    return;
  }
  const c = state.console;
  if (!node) {
    if (sub) sub.textContent = hint ? '不在本实例' : '点树上的卡片';
    box.appendChild(el('div', 'console-empty', hint || '点树上的卡片，查看/绑定 Owner、下指令或运行只读动作'));
    return;
  }
  if (sub) sub.textContent = node.title + (c.loading ? ' · 读取中…' : '');
  if (c.loading && !c.data) { box.appendChild(el('div', 'console-empty', '正在读取控制台…')); return; }
  if (c.error) { const e = el('div', 'console-error', c.error); box.appendChild(e); }
  const data = c.data || {};
  const binding = data.binding || null;
  const peers = data.peers || [];
  const sessions = data.sessions || [];
  const actions = data.actions || [];

  const grid = el('div', 'console-grid');
  // Owner 绑定
  const bind = el('div', 'console-bind');
  bind.appendChild(el('span', 'console-label', 'Owner'));
  const ownerSel = el('select', 'console-select');
  const optNone = el('option', null, '未绑定'); optNone.value = '';
  ownerSel.appendChild(optNone);
  for (const p of peers) {
    const o = el('option', null, (p.label || p.name) + (p.online ? '' : '（未接入）'));
    o.value = p.name;
    ownerSel.appendChild(o);
  }
  ownerSel.value = data.instance || (binding && binding.instance) || '';
  bind.appendChild(ownerSel);
  const sessSel = el('select', 'console-select');
  const oAny = el('option', null, sessions.length ? '仅实例 · 不指定会话' : '先选实例'); oAny.value = '';
  sessSel.appendChild(oAny);
  for (const s of sessions) {
    const o = el('option', null, (s.title || s.id.slice(0, 8)) + (s.kind ? ' · ' + s.kind : ''));
    o.value = s.id;
    sessSel.appendChild(o);
  }
  sessSel.value = (binding && binding.sessionId) || '';
  bind.appendChild(sessSel);
  const bindBtn = el('button', 'ghost-btn', '绑定');
  bindBtn.onclick = () => bindOwner(node.id, ownerSel.value, sessSel.value || null);
  bind.appendChild(bindBtn);
  const unbindBtn = el('button', 'ghost-btn', '解绑');
  unbindBtn.onclick = () => bindOwner(node.id, null, null);
  bind.appendChild(unbindBtn);
  if (binding) {
    const label = (binding.instance || '?') + (binding.sessionTitle ? ' · ' + binding.sessionTitle : (binding.sessionId ? ' · ' + binding.sessionId.slice(0, 8) : ''));
    bind.appendChild(el('span', 'console-chip' + (data.stale ? ' bad' : ''), data.stale ? '失联：' + (data.reason || '') : '已绑定 ' + label));
  }
  ownerSel.onchange = () => { const v = ownerSel.value; if (v) loadConsole(node.id, v); else renderConsole(node); };
  grid.appendChild(bind);

  // 指令
  const form = el('form', 'console-send');
  const input = el('input', 'console-input');
  input.placeholder = binding ? '给 ' + (binding.instance) + ' 下指令，例如：列一下当前磁盘卫生相关索引' : '先绑定 Owner，再下指令';
  input.value = c.draft || '';
  input.disabled = !binding;
  input.oninput = () => { state.console.draft = input.value; };
  form.appendChild(input);
  const send = el('button', 'primary-btn', '发送指令');
  send.type = 'submit';
  send.disabled = !binding;
  form.appendChild(send);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    state.console.note = '发送中…';
    try {
      const r = await fetch('/api/console/instruction', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ panel: state.instance, nodeId: node.id, text }),
      }).then((x) => x.json());
      if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '发送失败');
      state.console.draft = '';
      state.console.note = '已投 Agent Link 信箱 thread=' + String(r.threadId || '').slice(0, 18) + (r.wake && r.wake.ok ? ' · 已叫醒 Owner' : ' · 等待 Owner 读取');
      await loadConsole(node.id);
    } catch (err) {
      state.console.note = '发送失败：' + String((err && err.message) || err);
    } finally {
      send.disabled = false;
      renderConsole(node);
    }
  };
  grid.appendChild(form);

  // 动作
  if (actions.length) {
    const row = el('div', 'console-actions');
    for (const a of actions) {
      const b = el('button', 'ghost-btn', '⚡ ' + (a.title || a.id));
      b.onclick = async () => {
        b.disabled = true;
        state.console.note = '执行 ' + a.title + '…';
        try {
          const r = await fetch('/api/console/action', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ panel: state.instance, nodeId: node.id, actionId: a.id }),
          }).then((x) => x.json());
          if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '动作失败');
          state.console.note = r.summary || '动作完成';
        } catch (err) {
          state.console.note = '动作失败：' + String((err && err.message) || err);
        } finally {
          b.disabled = false;
          await loadConsole(node.id);
        }
      };
      row.appendChild(b);
    }
    grid.appendChild(row);
  }
  if (c.note) grid.appendChild(el('div', 'console-note', c.note));

  // 活动流（新→旧）
  const acts = (data.activity || []).slice().reverse();
  const list = el('div', 'console-activity');
  if (!acts.length) list.appendChild(el('div', 'console-empty', '这个节点还没有活动记录'));
  for (const a of acts.slice(0, 60)) {
    const row = el('div', 'console-act');
    row.appendChild(el('span', 'console-kind ' + (a.kind || ''), a.kind === 'instruction' ? '指令' : a.kind === 'action' ? '动作' : a.kind === 'reply' ? '回执' : '状态'));
    row.appendChild(el('span', 'console-act-from', a.from || '?'));
    row.appendChild(el('span', 'console-act-status ' + (a.status || ''), consoleStatusZh(a.status)));
    const t = el('div', 'console-act-text', a.text || (a.result && a.result.summary) || '');
    row.appendChild(t);
    row.appendChild(el('span', 'console-act-at', humanTime(a.at)));
    if (a.threadId) row.title = 'thread ' + a.threadId + (a.actionId ? ' · ' + a.actionId : '');
    list.appendChild(row);
  }
  grid.appendChild(list);
  box.appendChild(grid);
}

async function bindOwner(nodeId, instance, sessionId) {
  state.console.note = '保存绑定…';
  try {
    const r = await fetch('/api/console/bind', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ panel: state.instance, nodeId, instance, sessionId, action: instance ? 'bind' : 'unbind' }),
    }).then((x) => x.json());
    if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || '绑定失败');
    state.console.note = instance ? '已绑定 ' + instance : '已解绑';
    await loadConsole(nodeId);
  } catch (e) {
    state.console.note = '绑定失败：' + String((e && e.message) || e);
    renderConsole(nodeById(nodeId));
  }
}

function disconnectConsoleSSE() {
  if (consoleES) { try { consoleES.close(); } catch { /* ignore */ } }
  consoleES = null;
  consoleESInstance = null;
  if (consoleTimer) { clearTimeout(consoleTimer); consoleTimer = null; }
}

function connectConsoleSSE(instance) {
  if (!instance || consoleESInstance === instance) return;
  if (consoleES) { try { consoleES.close(); } catch { /* ignore */ } }
  consoleES = null;
  consoleESInstance = instance;
  try {
    const es = new EventSource('/api/events?panel=' + encodeURIComponent(instance));
    es.addEventListener('console', (e) => {
      try {
        const d = JSON.parse(e.data || '{}');
        if (!state.selectedId) return;
        const targetId = consoleNodeId(activeNode(state.selectedId));
        if (!targetId) return;
        if (d.nodeId && d.nodeId !== targetId) return;
        if (consoleTimer) clearTimeout(consoleTimer);
        consoleTimer = setTimeout(() => { consoleTimer = null; loadConsole(targetId); }, 200);
      } catch { /* ignore */ }
    });
    es.onerror = () => { /* EventSource 自己重连；不新建轮询 */ };
    consoleES = es;
  } catch { /* 浏览器不支持就退回手动刷新 */ }
}

let growthCreateMenu = null;
let growthCreateMenuParent = null;
let growthCreateMenuTrigger = null;
let growthCreateDialog = null;
let growthCreateForm = null;
let growthCreateParentLine = null;
let growthCreateStatus = null;
let growthCreateResult = null;
let growthCreateInstruction = null;
let growthCreateSubmit = null;
let growthCreateParentId = null;
let growthCreateReturnFocus = null;
let growthCreateNodeId = null;

function growthCreationNode(id) {
  const tree = buildGrowthTree();
  const node = (tree.nodes || []).find((n) => n.id === id);
  if (node && node.type !== 'fold' && node.type !== 'stump') return node;
  return tree.nodes.find((n) => n.id === 'growth:root') || null;
}

function ensureGrowthCreateMenu() {
  if (growthCreateMenu) return growthCreateMenu;
  growthCreateMenu = el('div', 'tree-create-menu');
  growthCreateMenu.setAttribute('popover', 'manual');
  growthCreateMenu.setAttribute('role', 'menu');
  growthCreateMenu.setAttribute('aria-label', '科技树新建菜单');
  const item = el('button', 'tree-create-menu-item', '新建项目 / 节点');
  item.type = 'button';
  item.setAttribute('role', 'menuitem');
  item.onclick = () => {
    const parentId = growthCreateMenuParent;
    const trigger = growthCreateMenuTrigger;
    hideGrowthCreateMenu();
    openGrowthCreateDialog(parentId, trigger);
  };
  growthCreateMenu.appendChild(item);
  document.body.appendChild(growthCreateMenu);
  return growthCreateMenu;
}

function hideGrowthCreateMenu(restoreFocus = false) {
  if (!growthCreateMenu) return;
  const trigger = growthCreateMenuTrigger;
  if (growthCreateMenu.matches(':popover-open')) growthCreateMenu.hidePopover();
  growthCreateMenuParent = null;
  growthCreateMenuTrigger = null;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
}

function showGrowthCreateMenu(event, node, trigger) {
  hideGrowthCreateMenu();
  const menu = ensureGrowthCreateMenu();
  growthCreateMenuParent = node.id;
  growthCreateMenuTrigger = trigger;
  menu.style.left = Math.max(8, Math.min(event.clientX, window.innerWidth - 236)) + 'px';
  menu.style.top = Math.max(8, Math.min(event.clientY, window.innerHeight - 64)) + 'px';
  if (!menu.matches(':popover-open')) menu.showPopover();
  menu.querySelector('button').focus({ preventScroll: true });
}

function growthField(labelText, control) {
  const label = el('label', 'tree-create-field');
  label.appendChild(el('span', 'tree-create-label', labelText));
  label.appendChild(control);
  return label;
}

function ensureGrowthCreateDialog() {
  if (growthCreateDialog) return growthCreateDialog;
  growthCreateDialog = el('dialog', 'tree-create-dialog');
  growthCreateDialog.setAttribute('popover', 'manual');
  growthCreateDialog.setAttribute('aria-labelledby', 'tree-create-heading');
  const panel = el('div', 'tree-create-panel');
  const head = el('div', 'tree-create-head');
  const heading = el('h2', 'tree-create-heading', '新建工作节点');
  heading.id = 'tree-create-heading';
  head.appendChild(heading);
  const close = el('button', 'ghost-btn', '关闭');
  close.type = 'button';
  close.id = 'tree-create-close';
  close.onclick = () => closeGrowthCreateDialog();
  head.appendChild(close);
  panel.appendChild(head);
  panel.appendChild(el('p', 'tree-create-note', '只写入当前浏览器；不会改工作树文件、提交 Git 或投递信箱。'));
  growthCreateParentLine = el('div', 'tree-create-parent');
  panel.appendChild(growthCreateParentLine);

  growthCreateForm = el('form', 'tree-create-form');
  const type = el('select');
  type.id = 'tree-create-type';
  for (const value of ['project', 'milestone', 'deliverable']) {
    const option = el('option', '', TYPE_ZH[value]);
    option.value = value;
    type.appendChild(option);
  }
  const title = el('input');
  title.id = 'tree-create-title';
  title.type = 'text';
  title.required = true;
  title.maxLength = 200;
  title.placeholder = '例如：完成科技树默认视图';
  const content = el('textarea');
  content.id = 'tree-create-content';
  content.required = true;
  content.maxLength = 20000;
  content.rows = 5;
  content.placeholder = '写清要做什么、边界与当前已知事实';
  const owner = el('input');
  owner.id = 'tree-create-owner';
  owner.type = 'text';
  owner.maxLength = 100;
  owner.placeholder = '负责人或执行会话（可留空）';
  const acceptance = el('textarea');
  acceptance.id = 'tree-create-acceptance';
  acceptance.required = true;
  acceptance.maxLength = 4000;
  acceptance.rows = 3;
  acceptance.value = '按标题与内容完成；回传节点地址、材质哈希、变更证据和未闭合项。';
  growthCreateForm.append(
    growthField('节点类型', type),
    growthField('标题', title),
    growthField('内容', content),
    growthField('负责人', owner),
    growthField('验收要求', acceptance),
  );
  growthCreateStatus = el('div', 'tree-create-status');
  growthCreateStatus.setAttribute('role', 'status');
  growthCreateStatus.setAttribute('aria-live', 'polite');
  growthCreateForm.appendChild(growthCreateStatus);
  growthCreateSubmit = el('button', 'primary-btn', '生成本机节点与会话指令');
  growthCreateSubmit.type = 'submit';
  growthCreateForm.appendChild(growthCreateSubmit);
  growthCreateForm.onsubmit = submitGrowthCreate;
  panel.appendChild(growthCreateForm);

  growthCreateResult = el('div', 'tree-create-result');
  growthCreateResult.hidden = true;
  panel.appendChild(growthCreateResult);
  growthCreateDialog.appendChild(panel);
  document.body.appendChild(growthCreateDialog);
  floatRegister(growthCreateDialog, head, '新建工作');
  return growthCreateDialog;
}

function openGrowthCreateDialog(parentId, trigger) {
  const parent = growthCreationNode(parentId);
  if (!parent) return;
  const dialog = ensureGrowthCreateDialog();
  growthCreateParentId = parent.id;
  growthCreateReturnFocus = triggerSignature(trigger) || trigger || null;
  growthCreateNodeId = null;
  growthCreateForm.reset();
  growthCreateForm.hidden = false;
  growthCreateResult.hidden = true;
  growthCreateResult.replaceChildren();
  growthCreateStatus.textContent = '';
  growthCreateForm.appendChild(growthCreateStatus);
  growthCreateParentLine.textContent = '父节点：' + (parent.fullTitle || parent.title) + '（' + parent.id + '）';
  if (!dialog.matches(':popover-open')) {
    floatMarkTop(dialog);
    dialog.showPopover();
    floatOnOpen(dialog);
  }
  else { floatRaise(dialog); }
  $('#tree-create-title').focus({ preventScroll: true });
}

function closeGrowthCreateDialog() {
  if (!growthCreateDialog) return;
  const returnTo = growthCreateReturnFocus;
  const createdId = growthCreateNodeId;
  if (growthCreateDialog.matches(':popover-open')) {
    growthCreateDialog.hidePopover();
    floatOnClose(growthCreateDialog);
  }
  const target = findTreeTrigger(returnTo)
    || (returnTo && typeof returnTo.focus === 'function' && returnTo.getClientRects().length ? returnTo : null)
    || findTreeTrigger(createdId);
  if (target) target.focus({ preventScroll: true });
}

function buildLocalInstruction(rec) {
  const hashLabel = rec.materialSource === 'fnv-fallback' ? 'fnv 回退（非 SHA-256）' : 'SHA-256';
  return [
    '# 会话指令：' + rec.title,
    '',
    '- 节点地址：`' + rec.id + '`',
    '- 父节点：`' + rec.parentId + '`（' + (rec.parentTitle || '未命名父节点') + '）',
    '- 节点类型：' + (TYPE_ZH[rec.type] || rec.type),
    '- 负责人：' + (rec.owner || '待指定'),
    '- 材质哈希：`' + rec.materialHash + '`（' + hashLabel + '）',
    '- 保存位置：当前浏览器内存与命名空间 localStorage；未写 TREE_HOME。',
    '',
    '## 内容',
    rec.content,
    '',
    '## 验收要求',
    rec.acceptance,
    '',
    '## 回执要求',
    '1. 回传本节点地址与材质哈希。',
    '2. 列出实际变更的文件路径、size 与 sha12。',
    '3. 给出验收结果与证据；未完成项如实列出。',
    '4. 本面板未投递信箱、未提交 Git、未 push；需执行时由管理方另行派单。',
  ].join('\n');
}

function showGrowthCreateResult(rec, persisted) {
  growthCreateForm.hidden = true;
  growthCreateResult.hidden = false;
  growthCreateResult.replaceChildren();
  growthCreateNodeId = rec.id;
  growthCreateResult.appendChild(el('h3', '', '节点已生成，指令可复制'));
  growthCreateResult.appendChild(el('p', 'tree-create-warn', persisted
    ? '已保存到当前浏览器内存与命名空间 localStorage。未写 TREE_HOME、未提交 Git、未投递 mailbox、未 push。'
    : '已保存到当前浏览器内存；localStorage 写入失败，因此刷新后会丢失。未写 TREE_HOME、未提交 Git、未投递 mailbox、未 push。'));
  const hashLabel = rec.materialSource === 'fnv-fallback' ? 'fnv 回退（非 SHA-256）' : 'SHA-256';
  detailRow(growthCreateResult, '节点地址', rec.id);
  detailRow(growthCreateResult, '父节点', (rec.parentTitle || rec.parentId) + '（' + rec.parentId + '）');
  detailRow(growthCreateResult, '负责人', rec.owner || '待指定');
  detailRow(growthCreateResult, hashLabel, rec.materialHash);
  growthCreateResult.appendChild(el('div', 'detail-h', '内容'));
  growthCreateResult.appendChild(el('div', 'human-summary', rec.content));
  growthCreateResult.appendChild(el('div', 'detail-h', '验收要求'));
  growthCreateResult.appendChild(el('div', 'human-summary', rec.acceptance));
  growthCreateResult.appendChild(el('div', 'detail-h', '会话指令'));
  growthCreateInstruction = el('pre', 'tree-create-instruction', buildLocalInstruction(rec));
  growthCreateResult.appendChild(growthCreateInstruction);
  const actions = el('div', 'tree-create-actions');
  const copy = el('button', 'primary-btn', '复制指令');
  copy.type = 'button';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(growthCreateInstruction.textContent);
      growthCreateStatus.textContent = '指令已复制；尚未投递。';
    } catch {
      growthCreateStatus.textContent = '复制失败，请手动选择下方指令。';
    }
  };
  const download = el('button', 'ghost-btn', '保存 .md');
  download.type = 'button';
  download.onclick = () => {
    const blob = new Blob([growthCreateInstruction.textContent], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = el('a');
    link.href = url;
    link.download = 'agent-link-' + rec.materialHash + '.md';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };
  const done = el('button', 'ghost-btn', '完成');
  done.type = 'button';
  done.onclick = () => closeGrowthCreateDialog();
  actions.append(copy, download, done);
  growthCreateResult.appendChild(actions);
  growthCreateStatus.textContent = '';
  growthCreateForm.appendChild(growthCreateStatus);
  growthCreateResult.appendChild(growthCreateStatus);
  done.focus({ preventScroll: true });
}

async function submitGrowthCreate(event) {
  event.preventDefault();
  const parent = buildGrowthTree().nodes.find((n) => n.id === growthCreateParentId);
  if (!parent) {
    growthCreateStatus.textContent = '父节点已不在当前树中，请关闭后重新选择。';
    return;
  }
  const input = {
    parentId: parent.id, parentTitle: parent.fullTitle || parent.title,
    type: $('#tree-create-type').value, title: $('#tree-create-title').value.trim(),
    content: $('#tree-create-content').value.trim(), owner: $('#tree-create-owner').value.trim(),
    acceptance: $('#tree-create-acceptance').value.trim(),
  };
  if (!input.title || !input.content || !input.acceptance) {
    growthCreateStatus.textContent = '标题、内容与验收要求不能为空。';
    return;
  }
  growthCreateSubmit.disabled = true;
  growthCreateStatus.textContent = '正在计算材质哈希…';
  try {
    const material = await localNodeMaterial(input);
    const rec = {
      schema: 1, id: 'growth:local:' + material.materialHash, ...input, ...material,
      createdAt: (state.localNodes.find((n) => n.id === 'growth:local:' + material.materialHash) || {}).createdAt || new Date().toISOString(),
    };
    state.localNodes = state.localNodes.filter((n) => n.id !== rec.id).concat(rec);
    const persisted = saveLocalNodes();
    state.selectedId = rec.id;
    renderTree();
    showGrowthCreateResult(rec, persisted);
  } finally {
    growthCreateSubmit.disabled = false;
  }
}

// ---------------- 浮层窗口：拖动 / 层级 / Esc / 层叠初始位 ----------------
// 详情浮层与新建工作浮层同为 popover="manual"（顶层元素）。两个顶层元素之间 z-index
// 无效（本机 Edge 159 实测：设 z-index 后 elementFromPoint 仍命中后者），只有
// hidePopover()+showPopover() 重新提升才会改叠放次序；实测重提升不丢焦点与内部滚动位置。
const FLOAT_MEDIA = '(max-width: 700px)';
const FLOAT_CASCADE = 112;   // 层叠时上层面板向左让出的像素，保证下层标题栏不被压住
const FLOAT_EDGE = 4;        // 面板到视口边缘的最小间距
const FLOAT_KEY_STEP = 16;   // Alt+方向键单步位移
const floatState = { stack: [], media: null, live: null, drag: null, bound: false };

// 无 matchMedia 的宿主（如单元用例里最小化的 vm window）按「非窄屏」处理，不阻断启动。
function floatMedia() {
  if (!floatState.media && typeof window.matchMedia === 'function') floatState.media = window.matchMedia(FLOAT_MEDIA);
  return floatState.media;
}
function floatIsMobile() { const media = floatMedia(); return Boolean(media && media.matches); }
function floatTitle(panel) { return (panel && panel.dataset && panel.dataset.floatTitle) || '窗口'; }
function floatOpenPanel(panel) { return Boolean(panel && panel.matches(':popover-open')); }
function floatStackOpen() { return floatState.stack.filter(floatOpenPanel); }
function floatTop() { const list = floatStackOpen(); return list[list.length - 1] || null; }

function floatLiveRegion() {
  if (floatState.live) return floatState.live;
  // 最小化宿主（单元用例里的 DOM 桩没有 body）不建播报区；播报缺失不影响窗口行为。
  if (!document.body || typeof document.createElement !== 'function') return null;
  const region = el('div', 'sr-only float-live');
  if (typeof region.setAttribute !== 'function') return null;
  region.setAttribute('aria-live', 'polite');
  region.setAttribute('role', 'status');
  document.body.appendChild(region);
  floatState.live = region;
  return region;
}
function floatAnnounce(text) {
  const region = floatLiveRegion();
  if (!region) return;
  region.textContent = '';
  region.textContent = text;
}

// 首次定位：把 CSS 的 right/bottom 锚点换算成 left/top 内联值，并记住未层叠时的基准位。
function floatAnchor(panel) {
  if (panel.dataset.floatBaseRight == null) {
    const rect = panel.getBoundingClientRect();
    panel.dataset.floatBaseRight = String(Math.round(window.innerWidth - rect.right));
    panel.dataset.floatBaseTop = String(Math.round(rect.top));
    panel.style.margin = '0';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }
  return { baseRight: Number(panel.dataset.floatBaseRight), baseTop: Number(panel.dataset.floatBaseTop) };
}

function floatSetPos(panel, left, top) {
  const rect = panel.getBoundingClientRect();
  const maxLeft = Math.max(FLOAT_EDGE, Math.round(window.innerWidth - rect.width - FLOAT_EDGE));
  const maxTop = Math.max(FLOAT_EDGE, Math.round(window.innerHeight - rect.height - FLOAT_EDGE));
  panel.style.left = Math.min(Math.max(FLOAT_EDGE, Math.round(left)), maxLeft) + 'px';
  panel.style.top = Math.min(Math.max(FLOAT_EDGE, Math.round(top)), maxTop) + 'px';
}

function floatClearPlace(panel) {
  panel.style.left = '';
  panel.style.top = '';
  panel.style.right = '';
  panel.style.bottom = '';
  panel.style.margin = '';
  delete panel.dataset.floatBaseRight;
  delete panel.dataset.floatBaseTop;
}

// 按叠放次序层叠：越靠后（越上）越向左让位，下层面板的标题栏与关闭按钮因此仍可点。
function floatLayout() {
  const stack = floatStackOpen();
  if (floatIsMobile()) {
    for (const panel of stack) floatClearPlace(panel);
    return;
  }
  stack.forEach((panel, index) => {
    if (panel.dataset.floatDragged === '1') {
      floatSetPos(panel, Number.parseFloat(panel.style.left) || 0, Number.parseFloat(panel.style.top) || 0);
      return;
    }
    const anchor = floatAnchor(panel);
    const rect = panel.getBoundingClientRect();
    floatSetPos(panel, window.innerWidth - anchor.baseRight - rect.width - FLOAT_CASCADE * index, anchor.baseTop);
  });
}

function floatRaise(panel) {
  if (!floatOpenPanel(panel)) return;
  if (floatTop() === panel) return;
  const at = floatState.stack.indexOf(panel);
  if (at >= 0) floatState.stack.splice(at, 1);
  floatState.stack.push(panel);
  panel.hidePopover();
  panel.showPopover();
  floatLayout();
  floatAnnounce('「' + floatTitle(panel) + '」窗口已置于最前。');
}

// 先入栈再 showPopover：showPopover 会同步派焦，焦点冒泡触发的 floatRaise 若此时
// 面板还不在栈顶就会 hide+show，撞上「show 操作进行中」直接抛 InvalidStateError。
function floatMarkTop(panel) {
  const at = floatState.stack.indexOf(panel);
  if (at >= 0) floatState.stack.splice(at, 1);
  floatState.stack.push(panel);
}

function floatOnOpen(panel) {
  floatMarkTop(panel);
  floatLayout();
  floatAnnounce('已打开「' + floatTitle(panel) + '」窗口，位于最前。');
}

function floatOnClose(panel) {
  const at = floatState.stack.indexOf(panel);
  if (at < 0) return;
  floatState.stack.splice(at, 1);
  floatLayout();
  floatAnnounce('已关闭「' + floatTitle(panel) + '」窗口'
    + (floatTop() ? '，「' + floatTitle(floatTop()) + '」仍在最前。' : '。'));
}

function floatDragEnd(head) {
  const drag = floatState.drag;
  if (!drag || drag.head !== head) return;
  floatState.drag = null;
  drag.panel.classList.remove('float-dragging');
  try { if (head.hasPointerCapture(drag.pointerId)) head.releasePointerCapture(drag.pointerId); } catch { /* 已自动释放 */ }
  if (drag.moved) {
    drag.panel.dataset.floatDragged = '1';
    floatAnnounce('已移动「' + floatTitle(drag.panel) + '」窗口。');
  }
}

function floatDragStart(panel, head, event) {
  if (floatIsMobile()) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const target = event.target;
  const onGrip = Boolean(target.closest && target.closest('[data-float-grip]'));
  if (!onGrip && target.closest('button, input, textarea, select, a, [role="button"], [contenteditable="true"]')) return;
  floatRaise(panel);
  floatAnchor(panel);
  const rect = panel.getBoundingClientRect();
  floatState.drag = {
    panel, head, pointerId: event.pointerId, moved: false,
    dx: event.clientX - rect.left, dy: event.clientY - rect.top,
  };
  panel.classList.add('float-dragging');
  try { head.setPointerCapture(event.pointerId); } catch { /* 无捕获仍按标题栏跟随 */ }
  event.preventDefault();
}

function floatDragMove(panel, head, event) {
  const drag = floatState.drag;
  if (!drag || drag.head !== head || drag.panel !== panel || event.pointerId !== drag.pointerId) return;
  floatSetPos(panel, event.clientX - drag.dx, event.clientY - drag.dy);
  drag.moved = true;
  event.preventDefault();
}

// Alt+方向键移动：只在焦点落在本面板标题栏手柄时接管，避免与工作树方向键导航冲突。
function floatKeyMove(panel, event) {
  if (floatIsMobile() || !event.altKey) return;
  const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const dir = dirs[event.key];
  if (!dir) return;
  event.preventDefault();
  event.stopPropagation();
  floatRaise(panel);
  floatAnchor(panel);
  const rect = panel.getBoundingClientRect();
  const step = event.shiftKey ? 4 : FLOAT_KEY_STEP;
  floatSetPos(panel, rect.left + dir[0] * step, rect.top + dir[1] * step);
  panel.dataset.floatDragged = '1';
  floatAnnounce('已用方向键移动「' + floatTitle(panel) + '」窗口。');
}

function floatRegister(panel, head, title) {
  if (!panel || !head || panel.dataset.floatReady === '1') return panel;
  panel.dataset.floatReady = '1';
  panel.dataset.floatTitle = title;
  head.classList.add('float-head');
  const grip = el('span', 'float-grip');
  grip.setAttribute('data-float-grip', '');
  grip.textContent = '⠿';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'button');
  grip.setAttribute('aria-label', '移动「' + title + '」窗口：直接拖动标题栏，或用 Alt 加方向键微调');
  head.insertBefore(grip, head.firstChild);
  head.addEventListener('pointerdown', (event) => floatDragStart(panel, head, event));
  head.addEventListener('pointermove', (event) => floatDragMove(panel, head, event));
  head.addEventListener('pointerup', () => floatDragEnd(head));
  head.addEventListener('pointercancel', () => floatDragEnd(head));
  head.addEventListener('lostpointercapture', () => floatDragEnd(head));
  head.addEventListener('keydown', (event) => floatKeyMove(panel, event));
  panel.addEventListener('pointerdown', () => floatRaise(panel), true);
  panel.addEventListener('focusin', () => floatRaise(panel));
  return panel;
}

function bindFloatPanels() {
  floatRegister(detailDrawer(), detailDrawer() && detailDrawer().querySelector('.detail-topbar'), '节点详情');
  if (floatState.bound) return;
  floatState.bound = true;
  const relayout = () => floatLayout();
  const media = floatMedia();
  if (media && typeof media.addEventListener === 'function') media.addEventListener('change', relayout);
  else if (media && typeof media.addListener === 'function') media.addListener(relayout);
  if (typeof window.addEventListener === 'function') window.addEventListener('resize', relayout);
  // 统一 Esc：只关最上面那一个面板（菜单优先，由 bindGrowthCreation 拦下并中断冒泡）。
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (growthCreateMenu && growthCreateMenu.matches(':popover-open')) return;
    const top = floatTop();
    if (!top) return;
    event.preventDefault();
    // DOM 桩里的事件对象没有 stopImmediatePropagation，缺它时退回 stopPropagation。
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    else event.stopPropagation();
    if (top === growthCreateDialog) closeGrowthCreateDialog();
    else closeDetail(true);
  }, true);
}

function floatDebug() {
  return {
    mobile: floatIsMobile(),
    stack: floatStackOpen().map(floatTitle),
    top: floatTop() ? floatTitle(floatTop()) : null,
    dragging: Boolean(floatState.drag),
  };
}

function bindGrowthCreation() {
  const host = $('#native-tree');
  if (!host) return;
  host.addEventListener('contextmenu', (event) => {
    const tree = currentTreeData();
    if (!tree || tree.layoutMode !== 'growth') return;
    const trigger = event.target.closest && event.target.closest('[data-tree-id]');
    if (!trigger) return;
    const node = (tree.nodes || []).find((n) => n.id === trigger.dataset.treeId);
    if (!node || ['root', 'group', 'fold', 'stump'].includes(node.type)) return;
    event.preventDefault();
    showGrowthCreateMenu(event, node, trigger);
  });
  document.addEventListener('pointerdown', (event) => {
    if (growthCreateMenu && growthCreateMenu.matches(':popover-open') && !growthCreateMenu.contains(event.target)) hideGrowthCreateMenu();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (growthCreateMenu && growthCreateMenu.matches(':popover-open')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      hideGrowthCreateMenu(true);
    }
  }, true);
}

// ---------------- 工作台交互：刷新 / 视图切换 / 详情浮层关闭 ----------------
function bindWorkbench() {
  bindGrowthCreation();
  const reload = $('#project-reload');
  if (reload) reload.onclick = () => load();
  const viewSel = $('#project-view-mode');
  if (viewSel) {
    viewSel.value = state.viewMode;
    viewSel.onchange = () => applyViewSwitch(['tech', 'raw'].includes(viewSel.value) ? viewSel.value : 'list');
    // 全量数据走扁平表格（renderTree 里按 viewMode==='raw' 分流），不是树。
  }
  // 全量数据开关：只在需要查证「任务单号/房间号/流水」时打开；它不参与主视图的选择。
  const rawToggle = $('#project-raw-toggle');
  if (rawToggle) {
    rawToggle.classList.toggle('active', state.viewMode === 'raw');
    rawToggle.onclick = () => {
      applyViewSwitch(state.viewMode === 'raw' ? 'list' : 'raw');
      rawToggle.classList.toggle('active', state.viewMode === 'raw');
    };
  }
  const close = $('#tree-detail-close');
  if (close) close.onclick = () => closeDetail(true);
  // popover=manual 不自动 light-dismiss/Esc：统一由 bindFloatPanels 的 Esc 处理关最上层。
  bindFloatPanels();
}

const NativeProject = { open, reload: load, state, render: renderAll, humanTree: buildHumanTree, aggregateTree: buildAggregateTree, growthTree: buildGrowthTree, focusTree: buildFocusTree, causalTree: buildCausalFocusTree, fullCausalTree: buildCausalFullTree, selectTechNode, localInstruction: buildLocalInstruction, localNodeMaterial, localNodeKey: LOCAL_NODE_KEY, saveLocalNodes, continuationInfo, continuationMarkdown, floatDebug };
if (typeof window !== 'undefined') window.NativeProject = NativeProject;

bindWorkbench();
export { NativeProject };
export default NativeProject;