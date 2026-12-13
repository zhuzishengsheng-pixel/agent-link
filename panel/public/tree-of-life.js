// tree-of-life.js —— 项目树的径向「生命之树」图形视图（纯 vanilla / SVG / 零依赖）。
// 页面 CSP 只允许 'self' 脚本与样式，所以这里不引任何 CDN、框架、外部字体或图片。
// 对外只暴露 window.TreeOfLife = { render, buildLayout }：
//   - buildLayout 是纯函数（不碰 DOM、不改入参），便于 node:test 单测；
//   - render 负责挂 SVG、动画、缩放/平移、搜索与 tooltip。
// 所有节点文字来自树文件（不可信），一律 textContent / setAttribute，绝不 innerHTML。
'use strict';

// 视觉层单独成文件（tree.css），挂载时补一个 <link>；页面 CSP style-src 'self' 允许。
function ensureStyles() {
  if (typeof document === 'undefined') return;
  if (document.querySelector('link[data-tol-styles]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/tree.css';
  link.setAttribute('data-tol-styles', '1');
  (document.head || document.documentElement).appendChild(link);
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensureStyles, { once: true });
  else ensureStyles();
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const TAU = Math.PI * 2;
const ANGLE_START = -Math.PI / 2; // 第一根枝从正上方开始长
const RING_STEP = 130;            // 每深一层，半径增加多少（布局坐标；屏幕缩放由视图负责）
const ANIM_MS = 250;              // 展开/收起动画时长，与要求一致
const MIN_K = 0.35;               // 滚轮缩放下限
const MAX_K = 4;                  // 滚轮缩放上限
const LABEL_MAX = 18;             // 标题截断长度（按码点算）

// 类型色相（与 style.css 的暗色令牌一致；没有的色用现有扩展色）
const TYPE_FILL = {
  root: 'var(--text)',
  project: 'var(--blue)',
  iteration: '#bb9af7',
  task: '#7dcfff',
  artifact: 'var(--yellow)',
  skill: 'var(--green)',
};
// 状态：pending 灰 / running 蓝 / blocked 红 / done 绿（描边，填充保留类型色相）
const STATUS_STROKE = {
  pending: 'var(--muted)',
  running: 'var(--blue)',
  blocked: 'var(--red)',
  done: 'var(--green)',
};
const TYPE_LABEL = { root: '全部', group: '分组', project: '项目', iteration: '轮次', task: '任务', artifact: '产物', skill: '技能' };
const STATUS_LABEL = { pending: '待办', running: '进行中', blocked: '卡住了', done: '已完成' };
// 枝干颜色按深度渐变：靠近根是青玉，越往外越偏冷，拉伸空间纵深。
const DEPTH_STROKE = ['#35c98e', '#3ec9a6', '#46c2bd', '#54b6d4', '#68a6e0', '#8d9ce6', '#b39ddb'];
const BASE_R = { root: 9, group: 8.2, project: 6.5, iteration: 5, task: 3.8, artifact: 3, skill: 3 };

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function round3(v) { return Math.round(v * 1000) / 1000; }
function easeOutCubic(t) { const u = 1 - t; return 1 - u * u * u; }
function prefersReducedMotion() {
  try { return typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

function normalizeExpanded(expandedSet) {
  if (expandedSet instanceof Set) return expandedSet;
  if (Array.isArray(expandedSet)) return new Set(expandedSet);
  return new Set();
}

// 父 → 子的三次贝塞尔：控制点沿枝干两侧外扩，形成「向外弯」的生长感。
function branchPath(a, b) {
  const ax = a.x, ay = a.y, bx = b.x, by = b.y;
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const bend = len * 0.18;
  const c1x = ax + dx * 0.35 + nx * bend;
  const c1y = ay + dy * 0.35 + ny * bend;
  const c2x = ax + dx * 0.70 + nx * bend;
  const c2y = ay + dy * 0.70 + ny * bend;
  return 'M ' + ax.toFixed(2) + ' ' + ay.toFixed(2)
    + ' C ' + c1x.toFixed(2) + ' ' + c1y.toFixed(2)
    + ' ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2)
    + ' ' + bx.toFixed(2) + ' ' + by.toFixed(2);
}

function truncateTitle(text, max) {
  const chars = Array.from(String(text == null ? '' : text));
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, max).join('') + '…';
}

// 根的名字常常很长（"全部工作 (registry.md + …)"），标签只留主干，避免压住第一圈节点。
function displayTitle(meta, id, depth) {
  const raw = String(meta && meta.title != null ? meta.title : id);
  if (meta && meta.type === 'root') {
    const stem = raw.split(/[（(]/)[0].trim();
    return truncateTitle(stem || raw, 12);
  }
  const cap = (meta && meta.type === 'group') ? 18 : ((depth != null && depth <= 2) ? 10 : LABEL_MAX);
  return truncateTitle(raw, cap);
}

const GROUP_FILL = { main: '#35c98e', done: '#6aa9ff', archive: '#b39ddb' };
function nodeFill(meta) {
  if (meta && meta.type === 'group') return GROUP_FILL[meta.groupKind] || '#8b98ab';
  return TYPE_FILL[meta && meta.type] || 'var(--blue)';
}

function nodeRadius(node, childCount) {
  const base = BASE_R[node && node.type] || 4;
  const grow = Math.min(4.5, Math.sqrt(Math.max(0, childCount)) * 1.2);
  return round3(base + grow);
}

// ---------------------------------------------------------------------------
// buildLayout：纯函数。返回 { nodes, links, extent }，不碰 DOM、不改入参。
// ---------------------------------------------------------------------------
export function buildLayout(treeData, expandedSet, opts) {
  const options = opts || {};
  const tree = treeData || {};
  const input = Array.isArray(tree.nodes) ? tree.nodes : [];
  const ringStep = Number(options.ringStep) > 0 ? Number(options.ringStep) : RING_STEP;
  const open = normalizeExpanded(expandedSet);

  const byId = new Map();
  for (const n of input) if (n && n.id != null) byId.set(n.id, n);

  const allKids = new Map(); // 父 id -> 全部子 id（含未展开的，用来决定圆点大小）
  for (const n of input) {
    if (!n || n.id == null || n.parentId == null) continue;
    if (!byId.has(n.parentId)) continue;
    if (!allKids.has(n.parentId)) allKids.set(n.parentId, []);
    allKids.get(n.parentId).push(n.id);
  }

  let roots = (Array.isArray(tree.roots) && tree.roots.length ? tree.roots : []).filter((id) => byId.has(id));
  if (!roots.length) {
    for (const n of input) {
      if (n && n.id != null && (n.parentId == null || !byId.has(n.parentId))) roots.push(n.id);
    }
  }

  // 可见集合：根永远可见；某个节点的孩子只有在它被展开时才可见。
  const visible = new Map(); // id -> { depth, parentId }
  const queue = roots.map((id) => ({ id, depth: 0, parentId: null }));
  const seen = new Set();
  while (queue.length) {
    const item = queue.shift();
    if (item.id == null || seen.has(item.id) || !byId.has(item.id)) continue;
    seen.add(item.id);
    visible.set(item.id, { depth: item.depth, parentId: item.parentId });
    if (!open.has(item.id)) continue;
    for (const kid of allKids.get(item.id) || []) {
      if (!seen.has(kid)) queue.push({ id: kid, depth: item.depth + 1, parentId: item.id });
    }
  }

  // 可见父子关系（保持输入顺序，兄弟顺位稳定）。
  const visKids = new Map();
  for (const id of visible.keys()) visKids.set(id, []);
  for (const [id, v] of visible.entries()) {
    if (v.parentId != null && visKids.has(v.parentId)) visKids.get(v.parentId).push(id);
  }

  // 叶子权重：同级按「整棵子树的叶子数」分角度——这样展开/收起只让子树长大，
// 不会把兄弟扇区重新洗牌（布局稳定，视觉上不整页闪）。
  const weight = new Map();
  const calcWeight = (id, guard) => {
    if (weight.has(id)) return weight.get(id);
    if (guard.has(id)) return 1;
    guard.add(id);
    const kids = allKids.get(id) || [];
    let w = 0;
    if (!kids.length) w = 1;
    else for (const k of kids) w += calcWeight(k, guard);
    guard.delete(id);
    if (!(w > 0)) w = 1;
    weight.set(id, w);
    return w;
  };

  // 角度分配：根占满圆周；更深层把父扇区按叶子数分给孩子们。
  const pos = new Map(); // id -> { angle, depth, parentId, a0, a1 }
  const rootWeight = roots.reduce((sum, id) => sum + calcWeight(id, new Set()), 0) || 1;
  let cursor = ANGLE_START;
  for (const rid of roots) {
    const share = calcWeight(rid, new Set()) / rootWeight;
    const single = roots.length === 1;
    const a0 = single ? ANGLE_START : cursor;
    const a1 = single ? ANGLE_START + TAU : cursor + TAU * share;
    pos.set(rid, { angle: single ? 0 : (a0 + a1) / 2, depth: 0, parentId: null, a0, a1 });
    cursor = a1;
  }

  const pending = roots.slice();
  while (pending.length) {
    const id = pending.shift();
    const p = pos.get(id);
    if (!p) continue;
    const kids = visKids.get(id) || [];
    if (!kids.length) continue;
    if (kids.length === 1) {
      // 独生子：沿父节点方向继续向外长；扇区最多留 90°，别让下一层绕着整圈铺开。
      const span = Math.min(Math.PI / 2, p.a1 - p.a0);
      const mid = p.angle;
      pos.set(kids[0], { angle: mid, depth: p.depth + 1, parentId: id, a0: mid - span / 2, a1: mid + span / 2 });
      pending.push(kids[0]);
      continue;
    }
    const total = kids.reduce((sum, k) => sum + calcWeight(k, new Set()), 0) || kids.length;
    let at = p.a0;
    for (const kid of kids) {
      const span = ((p.a1 - p.a0) * calcWeight(kid, new Set())) / total;
      const a0 = at;
      const a1 = at + span;
      pos.set(kid, { angle: (a0 + a1) / 2, depth: p.depth + 1, parentId: id, a0, a1 });
      at = a1;
      pending.push(kid);
    }
  }

  // 每层的节点半径先算出来：圆环半径必须让「同一层任意两个圆点」都放得下。
  const radiiById = new Map();
  for (const [id] of pos) radiiById.set(id, nodeRadius(byId.get(id), (allKids.get(id) || []).length));

  const byDepth = new Map();
  for (const [id, p] of pos) {
    if (!byDepth.has(p.depth)) byDepth.set(p.depth, []);
    byDepth.get(p.depth).push({ id, angle: p.angle, r: radiiById.get(id) });
  }

  // 按层重排角度：保留兄弟顺序与「叶子多的扇区更宽」，但强制相邻圆点留出键隙。
  // 若一圈塞不下，就把这一层的环半径外推（宁可树更大，也不让元素互相遮挡）。
  const DEPTH_PAD = 12;
  const radii = new Map([[0, 0]]);
  let prevRadius = 0;
  const maxDepth = Math.max(0, ...Array.from(byDepth.keys()));
  for (let d = 1; d <= maxDepth; d += 1) {
    const arr = (byDepth.get(d) || []).slice().sort((a, b) => a.angle - b.angle);
    let R = Math.max(prevRadius + ringStep, ringStep);
    if (arr.length > 1) {
      const gapsArc = [];
      for (let i = 0; i < arr.length; i += 1) {
        const a = arr[i];
        const b = arr[(i + 1) % arr.length];
        gapsArc.push(a.r + b.r + DEPTH_PAD);
      }
      const sumArc = gapsArc.reduce((s, x) => s + x, 0);
      R = Math.max(R, (sumArc / TAU) * 1.03);
      const orig = [];
      for (let i = 0; i < arr.length; i += 1) {
        const a = arr[i];
        const b = arr[(i + 1) % arr.length];
        const g = i === arr.length - 1 ? a.angle + TAU - b.angle : b.angle - a.angle;
        orig.push(g > 0 ? g : 1e-6);
      }
      const sumOrig = orig.reduce((s, x) => s + x, 0) || 1;
      const minAng = gapsArc.map((x) => x / R);
      const sumMin = minAng.reduce((s, x) => s + x, 0);
      const slack = Math.max(0, TAU - sumMin);
      const next = minAng.map((m, i) => m + slack * (orig[i] / sumOrig));
      const total = next.reduce((s, x) => s + x, 0) || TAU;
      const scale = TAU / total;
      let angle = arr[0].angle;
      arr[0].angle = angle;
      for (let i = 1; i < arr.length; i += 1) {
        angle += next[i - 1] * scale;
        arr[i].angle = angle;
      }
    }
    for (const item of arr) {
      const p = pos.get(item.id);
      if (p) p.angle = item.angle;
    }
    radii.set(d, R);
    prevRadius = R;
  }

  const ordered = Array.from(pos.entries()).sort((a, b) => a[1].depth - b[1].depth); // 父先子后
  const nodes = [];
  for (const [id, p] of ordered) {
    const radius = radii.get(p.depth) || 0;
    const x = radius === 0 ? 0 : Math.cos(p.angle) * radius;
    const y = radius === 0 ? 0 : Math.sin(p.angle) * radius;
    nodes.push({
      id,
      x: round3(x),
      y: round3(y),
      r: radiiById.get(id),
      depth: p.depth,
      angle: p.angle,
      parentId: p.parentId,
      ring: round3(radius),
    });
  }

  const byLayoutId = new Map(nodes.map((n) => [n.id, n]));
  const links = [];
  for (const n of nodes) {
    if (n.parentId == null || !byLayoutId.has(n.parentId)) continue;
    const parent = byLayoutId.get(n.parentId);
    links.push({ from: n.parentId, to: n.id, path: branchPath(parent, n) });
  }

  let minX = 0, minY = 0, maxX = 0, maxY = 0;
  if (nodes.length) {
    minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x - n.r);
      minY = Math.min(minY, n.y - n.r);
      maxX = Math.max(maxX, n.x + n.r);
      maxY = Math.max(maxY, n.y + n.r);
    }
  }
  return {
    nodes,
    links,
    extent: { w: round3(maxX - minX), h: round3(maxY - minY), minX: round3(minX), minY: round3(minY), maxX: round3(maxX), maxY: round3(maxY) },
    ringStep,
  };
}

// ---------------------------------------------------------------------------
// DOM 渲染（浏览器侧）
// ---------------------------------------------------------------------------
const states = new WeakMap();

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
  return node;
}

function htmlEl(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function mount(container) {
  container.replaceChildren();
  container.classList.add('tol-host');

  const svg = svgEl('svg', { class: 'tol-svg', role: 'img', 'aria-label': '项目树径向图' });
  const viewport = svgEl('g', { class: 'tol-viewport' });
  const linkLayer = svgEl('g', { class: 'tol-links' });
  const nodeLayer = svgEl('g', { class: 'tol-nodes' });
  viewport.appendChild(linkLayer);
  viewport.appendChild(nodeLayer);
  svg.appendChild(viewport);

  const search = htmlEl('div', 'tol-search');
  const input = htmlEl('input', 'tol-search-input');
  input.type = 'search';
  input.placeholder = '搜标题 / id（回车跳第一个）';
  input.setAttribute('aria-label', '搜索树节点');
  const count = htmlEl('span', 'tol-search-count', '');
  search.appendChild(input);
  search.appendChild(count);

  const controls = htmlEl('div', 'tol-controls');
  const fitBtn = htmlEl('button', 'tol-btn', '适应窗口');
  fitBtn.type = 'button';
  const zoomLabel = htmlEl('span', 'tol-zoom', '100%');
  controls.appendChild(fitBtn);
  controls.appendChild(zoomLabel);

  const tip = htmlEl('div', 'tol-tip');
  tip.hidden = true;

  container.appendChild(svg);
  container.appendChild(search);
  container.appendChild(controls);
  container.appendChild(tip);

  const st = {
    container,
    svg,
    viewport,
    linkLayer,
    nodeLayer,
    searchInput: input,
    searchCount: count,
    fitBtn,
    zoomLabel,
    tip,
    nodes: new Map(),        // id -> { g, dot, ring, label }
    links: new Map(),        // key -> { el, from, to }
    current: new Map(),      // id -> { x, y, r, opacity } 动画中的当前帧
    layout: { nodes: [], links: [], extent: { w: 0, h: 0 } },
    layoutById: new Map(),
    info: new Map(),         // id -> 原始节点（title/type/status/assignee）
    allNodes: [],
    nodeKids: new Map(),
    expanded: new Set(),
    selectedId: null,
    appSelectedId: undefined,
    hoverId: null,
    matches: new Set(),
    query: '',
    treeData: null,
    opts: {},
    view: { k: 1, tx: 0, ty: 0 },
    raf: null,
    pointer: null,
    panned: false,
    suppressClick: false,
    fitted: false,
    ro: null,
  };
  states.set(container, st);
  bindEvents(st);
  return st;
}

function bindEvents(st) {
  const svg = st.svg;

  svg.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    hideTip(st);
    st.pointers = st.pointers || new Map();
    st.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pointers.size === 1) {
      st.pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: st.view.tx, ty: st.view.ty, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), vx: 0, vy: 0 };
    } else if (st.pointers.size === 2) {
      // 双指：进入捏合缩放（Apple Watch 那种「内容跟着手指走」的手感）
      const [p1, p2] = Array.from(st.pointers.values());
      const rect = st.container.getBoundingClientRect();
      const mx = (p1.x + p2.x) / 2 - rect.left;
      const my = (p1.y + p2.y) / 2 - rect.top;
      st.pinch = {
        dist: Math.max(1, Math.hypot(p1.x - p2.x, p1.y - p2.y)),
        k: st.view.k,
        wx: (mx - st.view.tx) / st.view.k,
        wy: (my - st.view.ty) / st.view.k,
        mx, my,
      };
      st.panned = false;
    }
  });

  svg.addEventListener('pointermove', (e) => {
    if (st.pointers && st.pointers.has(e.pointerId)) st.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pinch && st.pointers && st.pointers.size === 2) {
      const [p1, p2] = Array.from(st.pointers.values());
      const dist = Math.max(1, Math.hypot(p1.x - p2.x, p1.y - p2.y));
      const k = clamp(st.pinch.k * (dist / st.pinch.dist), MIN_K, MAX_K);
      st.view.k = k;
      st.view.tx = st.pinch.mx - st.pinch.wx * k;
      st.view.ty = st.pinch.my - st.pinch.wy * k;
      applyView(st);
      return;
    }
    if (!st.pointer || e.pointerId !== st.pointer.id) return;
    const dx = e.clientX - st.pointer.x;
    const dy = e.clientY - st.pointer.y;
    if (!st.panned && Math.hypot(dx, dy) > 3) { st.panned = true; svg.classList.add('tol-dragging'); try { svg.setPointerCapture(e.pointerId); } catch { /* ignore */ } }
    if (!st.panned) return;
    const now = performance.now();
    const dt = Math.max(1, now - st.pointer.lastT);
    st.pointer.vx = (e.clientX - st.pointer.lastX) / dt;
    st.pointer.vy = (e.clientY - st.pointer.lastY) / dt;
    st.pointer.lastX = e.clientX; st.pointer.lastY = e.clientY; st.pointer.lastT = now;
    st.view.tx = st.pointer.tx + dx;
    st.view.ty = st.pointer.ty + dy;
    applyView(st); // 只改变换矩阵，不重排、不重建
  });

  const endPointer = (e) => {
    if (st.pointers && e) st.pointers.delete(e.pointerId);
    if (st.pinch && st.pointers && st.pointers.size < 2) {
      st.pinch = null;
      refreshLabels(st);
    }
    if (!st.pointer || (e && e.pointerId !== st.pointer.id)) return;
    const p = st.pointer;
    st.pointer = null;
    svg.classList.remove('tol-dragging');
    if (st.panned) {
      st.suppressClick = true;
      setTimeout(() => { st.suppressClick = false; }, 30);
      // 惯性滑动：松手后速度按 0.9 衰减，像滚轮/手表列表一样顺下去
      if (Math.hypot(p.vx, p.vy) > 0.15) glide(st, p.vx, p.vy);
    }
    st.panned = false;
  };
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);

  svg.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return; // 普通滚轮留给页面滚动
    e.preventDefault();
    zoomAt(st, e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  svg.addEventListener('dblclick', (e) => {
    const target = e.target;
    if (target && target.closest && target.closest('.tol-node')) return;
    fitView(st); // 双击空白 → 复位到适应窗口
  });

  st.nodeLayer.addEventListener('click', (e) => {
    const g = e.target && e.target.closest ? e.target.closest('.tol-node') : null;
    if (!g || st.suppressClick) return;
    activateNode(st, g.getAttribute('data-id'));
  });

  st.nodeLayer.addEventListener('pointerover', (e) => {
    const g = e.target && e.target.closest ? e.target.closest('.tol-node') : null;
    if (!g) return;
    const id = g.getAttribute('data-id');
    if (st.hoverId !== id) { st.hoverId = id; applyHover(st); refreshLabels(st); }
    showTip(st, id, e);
  });
  st.nodeLayer.addEventListener('pointermove', (e) => {
    if (!st.tip.hidden) positionTip(st, e);
  });
  st.nodeLayer.addEventListener('pointerout', (e) => {
    const g = e.target && e.target.closest ? e.target.closest('.tol-node') : null;
    if (!g) return;
    const to = e.relatedTarget;
    if (to && to.closest && to.closest('.tol-node')) return;
    hideTip(st);
    st.hoverId = null;
    applyHover(st);
    refreshLabels(st);
  });

  st.fitBtn.addEventListener('click', () => fitView(st));
  st.searchInput.addEventListener('input', () => runSearch(st, st.searchInput.value));
  st.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); jumpToFirstMatch(st); }
    else if (e.key === 'Escape') { st.searchInput.value = ''; runSearch(st, ''); }
  });

  if (typeof ResizeObserver !== 'undefined') {
    st.ro = new ResizeObserver(() => {
      if (st.container.clientWidth > 40 && st.container.clientHeight > 40) fitView(st);
    });
    st.ro.observe(st.container);
  } else if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => fitView(st));
  }
}

function createNodeEl(layoutNode, meta) {
  const g = svgEl('g', { class: 'tol-node', 'data-id': layoutNode.id });
  g.setAttribute('role', 'button');
  const ring = svgEl('circle', { class: 'tol-ring', cx: 0, cy: 0, r: layoutNode.r + 4 });
  const dot = svgEl('circle', { class: 'tol-dot', cx: 0, cy: 0, r: layoutNode.r });
  dot.style.fill = nodeFill(meta);
  dot.style.stroke = STATUS_STROKE[meta.status] || 'var(--border)';
  const label = svgEl('text', { class: 'tol-label' });
  label.textContent = displayTitle(meta, layoutNode.id, layoutNode.depth);
  g.appendChild(ring);
  g.appendChild(dot);
  g.appendChild(label);
  updateNodeStatic({ g, dot, ring, label }, layoutNode, meta);
  return { g, dot, ring, label };
}

function updateNodeStatic(el, layoutNode, meta) {
  el.g.setAttribute('aria-label', String(meta.title || layoutNode.id) + '（' + (TYPE_LABEL[meta.type] || meta.type || '节点') + '）');
  el.label.textContent = displayTitle(meta, layoutNode.id, layoutNode.depth);
  el.dot.style.fill = nodeFill(meta);
  el.dot.style.stroke = STATUS_STROKE[meta.status] || 'var(--border)';
}

function setNodeFrame(el, frame) {
  el.g.setAttribute('transform', 'translate(' + frame.x.toFixed(2) + ' ' + frame.y.toFixed(2) + ')');
  el.dot.setAttribute('r', Math.max(0, frame.r).toFixed(2));
  el.ring.setAttribute('r', Math.max(0, frame.r + 4).toFixed(2));
  el.g.style.opacity = String(clamp(frame.opacity, 0, 1));
  el.label.style.opacity = '0'; // 动画过程中先藏字，结束后按间距统一决定
}

function animate(st, layout) {
  if (st.raf) { cancelAnimationFrame(st.raf); st.raf = null; }

  const target = new Map();
  const depthById = new Map();
  for (const n of layout.nodes) { target.set(n.id, { x: n.x, y: n.y, r: n.r, opacity: 1 }); depthById.set(n.id, n.depth); }

  // 保证目标节点都有 DOM，并同步标题/颜色（树可能经 SSE 更新过）。
  for (const n of layout.nodes) {
    const meta = st.info.get(n.id) || { id: n.id, type: 'task', title: n.id };
    let el = st.nodes.get(n.id);
    if (!el) {
      el = createNodeEl(n, meta);
      st.nodeLayer.appendChild(el.g);
      st.nodes.set(n.id, el);
    } else {
      updateNodeStatic(el, n, meta);
    }
  }

  const from = new Map();
  const to = new Map();
  for (const n of layout.nodes) {
    const tgt = target.get(n.id);
    const cur = st.current.get(n.id);
    let start;
    if (cur) start = { x: cur.x, y: cur.y, r: cur.r, opacity: cur.opacity };
    else {
      // 新节点：从父节点当前方向「长出来」，没有父节点就从自身位置冒出来
      const parent = n.parentId != null ? (st.current.get(n.parentId) || target.get(n.parentId)) : null;
      start = { x: parent ? parent.x : tgt.x, y: parent ? parent.y : tgt.y, r: 0, opacity: 0 };
    }
    from.set(n.id, start);
    to.set(n.id, tgt);
  }
  // 被收起的节点：缩回父节点方向并淡出
  for (const [id, cur] of st.current) {
    if (target.has(id)) continue;
    const meta = st.info.get(id);
    const parent = meta && meta.parentId != null ? (st.current.get(meta.parentId) || target.get(meta.parentId)) : null;
    from.set(id, { x: cur.x, y: cur.y, r: cur.r, opacity: cur.opacity });
    to.set(id, { x: parent ? parent.x : cur.x, y: parent ? parent.y : cur.y, r: 0, opacity: 0 });
  }

  let changed = layout.nodes.length !== st.current.size;
  if (!changed) {
    for (const [id, tgt] of target) {
      const cur = st.current.get(id);
      if (!cur || Math.abs(cur.x - tgt.x) > 0.01 || Math.abs(cur.y - tgt.y) > 0.01
        || Math.abs(cur.r - tgt.r) > 0.01 || cur.opacity < 0.999) { changed = true; break; }
    }
  }

  const linkKeys = new Set();
  for (const l of layout.links) {
    const key = l.from + '\u0000' + l.to;
    linkKeys.add(key);
    if (!st.links.has(key)) {
      const el = svgEl('path', { class: 'tol-link' });
      const depth = depthById.get(l.to) || 1;
      el.style.stroke = DEPTH_STROKE[Math.min(DEPTH_STROKE.length - 1, depth - 1)];
      el.setAttribute('d', branchPath(st.current.get(l.from) || { x: 0, y: 0 }, st.current.get(l.to) || { x: 0, y: 0 }));
      st.linkLayer.appendChild(el);
      st.links.set(key, { el, from: l.from, to: l.to });
      // 生长：新枝从父节点「抽」出来（dashoffset 动画），深度越大越晚一点。
      try {
        const len = el.getTotalLength();
        if (len > 0 && !prefersReducedMotion()) {
          el.style.strokeDasharray = String(len);
          el.style.strokeDashoffset = String(len);
          el.style.transition = 'stroke-dashoffset 460ms cubic-bezier(.22,.85,.25,1) ' + Math.min(240, depth * 55) + 'ms';
          requestAnimationFrame(() => { el.style.strokeDashoffset = '0'; });
        }
      } catch { /* 极老浏览器没有 getTotalLength */ }
    }
  }

  if (!changed) {
    // 位置没动（例如只是换 tab 重绘）：不播动画，直接落位，避免整页闪一下。
    st.current = new Map(target);
    finish(st, target, linkKeys, true);
    return;
  }

  for (const [id, start] of from) {
    const el = st.nodes.get(id);
    if (el) setNodeFrame(el, start);
  }

  const startedAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const step = (now) => {
    const t = Math.min(1, (now - startedAt) / ANIM_MS);
    const e = easeOutCubic(t);
    for (const [id, a] of from) {
      const b = to.get(id);
      if (!b) continue;
      const cur = {
        x: a.x + (b.x - a.x) * e,
        y: a.y + (b.y - a.y) * e,
        r: a.r + (b.r - a.r) * e,
        opacity: a.opacity + (b.opacity - a.opacity) * e,
      };
      st.current.set(id, cur);
      const el = st.nodes.get(id);
      if (el) setNodeFrame(el, cur);
    }
    for (const link of st.links.values()) {
      const a = st.current.get(link.from);
      const b = st.current.get(link.to);
      if (!a || !b) continue;
      link.el.setAttribute('d', branchPath(a, b));
      link.el.style.opacity = String(0.62 * Math.min(a.opacity, b.opacity));
    }
    if (t < 1) { st.raf = requestAnimationFrame(step); return; }
    st.raf = null;
    finish(st, target, linkKeys, false);
  };
  st.raf = requestAnimationFrame(step);
}

function finish(st, target, linkKeys, instant) {
  for (const [id, el] of Array.from(st.nodes.entries())) {
    if (target.has(id)) continue;
    el.g.remove();
    st.nodes.delete(id);
    st.current.delete(id);
  }
  for (const [key, link] of Array.from(st.links.entries())) {
    if (linkKeys.has(key)) continue;
    link.el.remove();
    st.links.delete(key);
  }
  st.current = new Map(target);
  for (const link of st.links.values()) {
    const a = st.current.get(link.from);
    const b = st.current.get(link.to);
    if (a && b) {
      link.el.setAttribute('d', branchPath(a, b));
      link.el.style.opacity = '0.62';
    }
  }
  if (instant) applyView(st);
  applyHighlights(st);
  applySelection(st);
  applyHover(st);
  refreshLabels(st);
}

function applyView(st) {
  const v = st.view;
  st.viewport.setAttribute('transform',
    'translate(' + v.tx.toFixed(2) + ' ' + v.ty.toFixed(2) + ') scale(' + v.k.toFixed(4) + ')');
  if (st.zoomLabel) st.zoomLabel.textContent = Math.round(v.k * 100) + '%';
}

function zoomAt(st, clientX, clientY, factor) {
  const rect = st.container.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const mx = clientX - rect.left;
  const my = clientY - rect.top;
  const wx = (mx - st.view.tx) / st.view.k;
  const wy = (my - st.view.ty) / st.view.k;
  const base = (st.viewTarget && st.viewTarget.k) || st.view.k;
  const k = clamp(base * factor, MIN_K, MAX_K);
  if (Math.abs(k - st.view.k) < 1e-5) return;
  const target = { k, tx: mx - wx * k, ty: my - wy * k };
  st.viewTarget = target;
  animateViewTo(st, target, 120);
}

// 缩放/复位用缓动过渡，带一点点回弹（手表捏合松开后的收束感）。
function animateViewTo(st, target, ms) {
  if (st.viewRaf) { cancelAnimationFrame(st.viewRaf); st.viewRaf = null; }
  if (prefersReducedMotion()) { st.view = { ...target }; st.viewTarget = null; applyView(st); refreshLabels(st); return; }
  const from = { ...st.view };
  const t0 = performance.now();
  const dur = Math.max(40, ms || 120);
  const step = (now) => {
    const t = Math.min(1, (now - t0) / dur);
    const e = easeOutBack(t);
    st.view.k = clamp(from.k + (target.k - from.k) * e, MIN_K, MAX_K);
    st.view.tx = from.tx + (target.tx - from.tx) * e;
    st.view.ty = from.ty + (target.ty - from.ty) * e;
    applyView(st);
    if (t < 1) { st.viewRaf = requestAnimationFrame(step); return; }
    st.viewRaf = null;
    st.viewTarget = null;
    st.view = { ...target };
    applyView(st);
    refreshLabels(st);
  };
  st.viewRaf = requestAnimationFrame(step);
}

function easeOutBack(t) {
  const c = 1.12;
  const u = t - 1;
  return 1 + (c + 1) * u * u * u + c * u * u;
}

// 松手惯性：位移速度按 0.9 衰减，停下即止；不做定时器。
function glide(st, vx, vy) {
  if (st.panRaf) cancelAnimationFrame(st.panRaf);
  let ax = vx * 16;
  let ay = vy * 16;
  const step = () => {
    ax *= 0.9;
    ay *= 0.9;
    if (Math.hypot(ax, ay) < 0.12) { st.panRaf = null; return; }
    st.view.tx += ax;
    st.view.ty += ay;
    applyView(st);
    st.panRaf = requestAnimationFrame(step);
  };
  st.panRaf = requestAnimationFrame(step);
}

function fitView(st) {
  const nodes = st.layout.nodes || [];
  const w = st.container.clientWidth;
  const h = st.container.clientHeight;
  if (!nodes.length || w < 40 || h < 40) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const pad = n.r + 46; // 给标签留一点空间，避免贴边
    minX = Math.min(minX, n.x - pad);
    minY = Math.min(minY, n.y - pad);
    maxX = Math.max(maxX, n.x + pad);
    maxY = Math.max(maxY, n.y + pad);
  }
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const k = clamp(Math.min((w - 28) / bw, (h - 28) / bh), MIN_K, MAX_K);
  const target = { k, tx: w / 2 - ((minX + maxX) / 2) * k, ty: h / 2 - ((minY + maxY) / 2) * k };
  st.viewTarget = target;
  animateViewTo(st, target, 200);
}

function focusNode(st, id) {
  const n = st.layoutById.get(id);
  if (!n) return;
  const w = st.container.clientWidth;
  const h = st.container.clientHeight;
  if (!w || !h) return;
  st.view.k = clamp(Math.max(st.view.k, 0.9), MIN_K, MAX_K);
  st.view.tx = w / 2 - n.x * st.view.k;
  st.view.ty = h / 2 - n.y * st.view.k;
  applyView(st);
  refreshLabels(st);
}

// 标签：先按「屏幕相邻扇区弧长」粗筛，再做一遍矩形碰撞检测，宁可少显示也不糊成一团。
function refreshLabels(st) {
  const nodes = st.layout.nodes || [];
  if (!nodes.length) return;
  const k = st.view.k;
  const fontPx = 11 * k;
  const groups = new Map();
  for (const n of nodes) {
    const pid = n.parentId == null ? '__root__' : n.parentId;
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push(n);
  }
  const gapById = new Map();
  for (const arr of groups.values()) {
    if (arr.length < 2) { for (const n of arr) gapById.set(n.id, TAU); continue; }
    const sorted = arr.slice().sort((a, b) => a.angle - b.angle);
    for (let i = 0; i < sorted.length; i += 1) {
      const prevGap = i > 0 ? Math.abs(sorted[i].angle - sorted[i - 1].angle) : Infinity;
      const nextGap = i < sorted.length - 1 ? Math.abs(sorted[i + 1].angle - sorted[i].angle) : Infinity;
      gapById.set(sorted[i].id, Math.min(prevGap, nextGap));
    }
  }

  // 先把「所有节点圆」占住：标签再往外躲，绝不允许压住别的点。
  const occupied = [];
  for (const n of nodes) {
    const cx = n.x * k + st.view.tx;
    const cy = n.y * k + st.view.ty;
    const rr = (n.r || 4) * k + 2;
    occupied.push({ l: cx - rr, r: cx + rr, t: cy - rr, b: cy + rr });
  }

  // 每个标签给 3 个候选位（外径向、偏上、偏下），按优先级挑第一个不碰撞的。
  const items = [];
  for (const n of nodes) {
    const el = st.nodes.get(n.id);
    if (!el) continue;
    const angle = n.angle;
    const dist = (n.r || 4) + 7;
    const cx = n.x * k + st.view.tx;
    const cy = n.y * k + st.view.ty;
    const text = String(el.label.textContent || '');
    const width = Math.max(6, Array.from(text).length * fontPx * 0.98 + 2);
    const height = Math.max(7, fontPx * 1.25);
    // 横排标签，但避开节点：外径向优先；挤不下时往枝条内侧找空位。
    const dirs = [0, 0.34, -0.34, 0.72, -0.72, Math.PI];
    const offs = dirs.map((da) => {
      const aa = angle + da;
      const cos = Math.cos(aa);
      const len = dist;
      return {
        dx: cos * len,
        dy: Math.sin(aa) * len,
        anchor: Math.abs(cos) < 0.35 ? 'middle' : (cos >= 0 ? 'start' : 'end'),
      };
    });
    const cands = offs.map((o) => {
      const sx = cx + o.dx * k;
      const sy = cy + o.dy * k + fontPx * 0.35;
      const left = o.anchor === 'middle' ? sx - width / 2 : (o.anchor === 'start' ? sx : sx - width);
      return { anchor: o.anchor, lx: o.dx, ly: o.dy, sx, sy, rect: { l: left, r: left + width, t: sy - height, b: sy + 2 } };
    });

    const forced = n.id === st.selectedId || n.id === st.hoverId || (st.query !== '' && st.matches.has(n.id));
    const radial = Math.hypot(n.x, n.y);
    const arc = (gapById.get(n.id) || TAU) * radial * k;
    // 浅层总是候选（真正挡不挡得住交给碰撞检测）；越深要求屏幕上越宽，否则只留点。
    const minArc = n.depth <= 1 ? 12 : (n.depth === 2 ? 34 : 42);
    let candidate = forced || (n.depth <= 1 ? arc >= 10 : arc >= minArc);
    if (fontPx < 6 && !forced && n.depth > 0) candidate = false; // 缩得太小就只留根/选中/命中

    items.push({ n, el, forced, candidate, cands, rect: cands[0].rect, pick: cands[0] });
  }

  // 优先级：选中/命中/悬停 > 浅层 > 深层；同层按角度，保证稳定不抖。
  items.sort((a, b) => {
    if (a.forced !== b.forced) return a.forced ? -1 : 1;
    if (a.n.depth !== b.n.depth) return a.n.depth - b.n.depth;
    return a.n.angle - b.n.angle;
  });

  const hits = (r1, r2) => !(r1.r < r2.l || r1.l > r2.r || r1.b < r2.t || r1.t > r2.b);
  for (const item of items) {
    if (!item.candidate) { item.el.label.style.opacity = '0'; continue; }
    let picked = null;
    for (const cand of item.cands) {
      let blocked = false;
      for (const other of occupied) {
        if (hits(cand.rect, other)) { blocked = true; break; }
      }
      if (!blocked) { picked = cand; break; }
    }
    if (!picked) {
      if (!item.forced) { item.el.label.style.opacity = '0'; continue; }
      picked = item.cands[0]; // 选中/命中必须有字：宁可与别的标签挤，也不隐身
    }
    item.el.label.removeAttribute('transform');
    item.el.label.setAttribute('x', picked.lx.toFixed(2));
    item.el.label.setAttribute('y', (picked.ly + fontPx * 0.35 / Math.max(0.2, k)).toFixed(2));
    item.el.label.setAttribute('text-anchor', picked.anchor);
    item.el.label.style.opacity = '1';
    occupied.push(picked.rect);
  }
}

function applyHighlights(st) {
  for (const [id, el] of st.nodes) {
    const hit = st.query !== '' && st.matches.has(id);
    el.g.classList.toggle('tol-hit', hit);
  }
}

function applySelection(st) {
  for (const [id, el] of st.nodes) el.g.classList.toggle('tol-selected', id === st.selectedId);
}

// 悬停：把从根到该节点的整条枝干点亮，其余压低（景深）。
function applyHover(st) {
  const hot = new Set();
  if (st.hoverId && st.layoutById.has(st.hoverId)) {
    let cur = st.hoverId;
    for (let guard = 0; cur != null && guard < 64; guard += 1) {
      const n = st.layoutById.get(cur);
      if (!n || n.parentId == null) break;
      hot.add(n.parentId + '\u0000' + cur);
      cur = n.parentId;
    }
  }
  st.linkLayer.classList.toggle('tol-hovering', Boolean(st.hoverId));
  for (const [key, link] of st.links) link.el.classList.toggle('tol-hot', hot.has(key));
}

function activateNode(st, id) {
  if (id == null) return;
  hideTip(st);
  st.selectedId = id;
  if (typeof st.opts.onSelect === 'function') {
    try { st.opts.onSelect(id); } catch { /* 详情面板出错不拖垮图 */ }
  }
  const kids = (st.nodeKids.get(id) || []).length;
  if (kids > 0 && st.expanded instanceof Set) {
    if (st.expanded.has(id)) st.expanded.delete(id); else st.expanded.add(id);
    render(st.container, st.treeData, st.opts); // 重渲染会带动画，并把选中态重新贴上
    return;
  }
  applySelection(st);
  refreshLabels(st);
}

function computeMatches(st, query) {
  const q = String(query || '').trim().toLowerCase();
  const matches = new Set();
  if (!q) return matches;
  for (const n of st.allNodes) {
    const hay = (String(n.title == null ? '' : n.title) + ' ' + String(n.id)
      + ' ' + String(n.assignee == null ? '' : n.assignee)).toLowerCase();
    if (hay.indexOf(q) !== -1) matches.add(n.id);
  }
  return matches;
}

function runSearch(st, raw) {
  const q = String(raw == null ? '' : raw).trim();
  st.query = q.toLowerCase();
  st.matches = computeMatches(st, q);
  if (st.searchCount) {
    st.searchCount.textContent = q ? (st.matches.size ? st.matches.size + ' 命中' : '无命中') : '';
  }
  if (!q) {
    applyHighlights(st);
    refreshLabels(st);
    return;
  }
  // 命中节点的祖先路径自动展开，保证跳转/高亮看得见
  if (st.expanded instanceof Set) {
    for (const id of st.matches) {
      let cur = st.info.get(id);
      let guard = 0;
      while (cur && cur.parentId != null && guard < 64) {
        st.expanded.add(cur.parentId);
        cur = st.info.get(cur.parentId);
        guard += 1;
      }
    }
  }
  render(st.container, st.treeData, st.opts);
}

function jumpToFirstMatch(st) {
  if (!st.matches || !st.matches.size) return;
  const first = st.layout.nodes.find((n) => st.matches.has(n.id));
  if (!first) return;
  st.selectedId = first.id;
  if (typeof st.opts.onSelect === 'function') {
    try { st.opts.onSelect(first.id); } catch { /* 同上 */ }
  }
  applySelection(st);
  focusNode(st, first.id);
}

function showTip(st, id, ev) {
  const meta = st.info.get(id);
  if (!meta) return;
  const kids = (st.nodeKids.get(id) || []).length;
  const bits = [TYPE_LABEL[meta.type] || meta.type || '节点', STATUS_LABEL[meta.status] || '无状态'];
  if (meta.assignee) bits.push(String(meta.assignee));
  if (kids) bits.push(kids + ' 个子节点');
  st.tip.replaceChildren();
  st.tip.appendChild(htmlEl('div', 'tol-tip-title', String(meta.title || id)));
  st.tip.appendChild(htmlEl('div', 'tol-tip-meta', bits.join(' · ')));
  st.tip.hidden = false;
  positionTip(st, ev);
}

function positionTip(st, ev) {
  if (!ev) return;
  const rect = st.container.getBoundingClientRect();
  let left = ev.clientX - rect.left + 14;
  let top = ev.clientY - rect.top + 14;
  const tw = st.tip.offsetWidth;
  const th = st.tip.offsetHeight;
  if (left + tw > rect.width - 6) left = Math.max(6, ev.clientX - rect.left - tw - 12);
  if (top + th > rect.height - 6) top = Math.max(6, ev.clientY - rect.top - th - 12);
  st.tip.style.left = left + 'px';
  st.tip.style.top = top + 'px';
}

function hideTip(st) {
  st.tip.hidden = true;
}

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------
export function render(container, treeData, opts) {
  if (!container || typeof document === 'undefined') return null;
  const options = opts || {};
  let st = states.get(container);
  // 宿主容器被外部清空/换掉（例如切到列表视图时 replaceChildren）→ 重新挂一份，别对着失联的 DOM 画。
  if (st && (!st.svg || st.svg.parentNode !== container)) {
    if (st.ro) { try { st.ro.disconnect(); } catch { /* ignore */ } }
    if (st.raf) { cancelAnimationFrame(st.raf); st.raf = null; }
    states.delete(container);
    st = null;
  }
  if (!st) st = mount(container);

  st.treeData = treeData || { nodes: [] };
  st.opts = options;
  st.expanded = normalizeExpanded(options.expanded);
  const hasSelected = Object.prototype.hasOwnProperty.call(options, 'selectedId');
  // 上层（app.js）给出新 selectedId 时才覆盖，避免把 TOL 自己刚点的选中态冲掉。
  if (hasSelected && options.selectedId !== st.appSelectedId) {
    st.appSelectedId = options.selectedId;
    st.selectedId = options.selectedId;
  }

  st.info = new Map();
  st.allNodes = [];
  const rawNodes = Array.isArray(st.treeData.nodes) ? st.treeData.nodes : [];
  for (const n of rawNodes) {
    if (!n || n.id == null) continue;
    st.info.set(n.id, n);
    st.allNodes.push(n);
  }
  st.nodeKids = new Map();
  for (const n of rawNodes) {
    if (!n || n.id == null || n.parentId == null) continue;
    if (!st.nodeKids.has(n.parentId)) st.nodeKids.set(n.parentId, []);
    st.nodeKids.get(n.parentId).push(n.id);
  }
  if (st.query) {
    st.matches = computeMatches(st, st.query);
    if (st.searchCount) st.searchCount.textContent = st.matches.size ? st.matches.size + ' 命中' : '无命中';
  }

  const layout = buildLayout(st.treeData, st.expanded, { ringStep: options.ringStep });
  st.layout = layout;
  st.layoutById = new Map(layout.nodes.map((n) => [n.id, n]));

  animate(st, layout);
  applyHighlights(st);
  applySelection(st);

  if (!st.fitted) {
    st.fitted = true;
    requestAnimationFrame(() => fitView(st)); // 初次自动 fit；resize/切回 tab 由 ResizeObserver 再 fit
  }
  return { layout, fit: () => fitView(st), focus: (id) => focusNode(st, id) };
}

const TreeOfLife = { render, buildLayout };
if (typeof window !== 'undefined') window.TreeOfLife = TreeOfLife;

export { TreeOfLife };
export default TreeOfLife;