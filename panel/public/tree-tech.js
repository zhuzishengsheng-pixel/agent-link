// tree-tech.js —— 三种布局共用一个渲染器：
//   buildLayout：竖向树（原始视图；根在底部，子节点向上生长）；
//   buildLayeredLayout：关系感知国策树（前置在左→后继在右，关系边单独叠加层）；
//   buildGrowthLayout：工作科技树（根在底、活叶在上、决策分叉、年轮与材质在树内）。
// 纯 vanilla / SVG / 零依赖；三个布局函数都是纯函数。
'use strict';

const SVG_NS = 'http://www.w3.org/2000/svg';

// 自己挂样式：面板和客户端共用同一份 tree-tech.js，不依赖页面提前引入 tree.css。
function ensureStyles() {
  if (typeof document === 'undefined') return;
  if (document.querySelector('link[data-tt-styles]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.setAttribute('data-tt-styles', '1');
  try { link.href = new URL('tree.css', import.meta.url).href; } catch { link.href = '/tree.css'; }
  (document.head || document.documentElement).appendChild(link);
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensureStyles, { once: true });
  else ensureStyles();
}
const LEVEL_H = 220;
const GROWTH_LEVEL_H = 164;
const SLOT_GAP = 12;
const GROWTH_GAP = 22;
const MAX_PER_ROW = 3;   // 叶子太多时折行，避免整棵树被压成一条横线
const ROW_H = 86;
const MIN_K = 0.55;
const MAX_K = 4;
const GROWTH_ISOLATE_MAX_K = Math.min(1.6, MAX_K);
const GROWTH_BRANCH_TYPES = new Set(['project', 'decision', 'milestone', 'deliverable']);

function isGrowthBranchRoot(node) {
  return Boolean(node && GROWTH_BRANCH_TYPES.has(node.type));
}

const SIZE = {
  root: { w: 150, h: 46 },
  group: { w: 180, h: 58 },
  project: { w: 180, h: 68 },
  decision: { w: 190, h: 76 },
  deliverable: { w: 168, h: 52 },
  stump: { w: 164, h: 48 },
  fold: { w: 168, h: 52 },
  iteration: { w: 138, h: 46 },
  task: { w: 124, h: 42 },
  artifact: { w: 124, h: 34 },
  skill: { w: 124, h: 34 },
  milestone: { w: 168, h: 58 },
};
const TYPE_FILL = {
  root: 'var(--text)', group: '#35c98e', project: '#6aa9ff',
  decision: '#b39ddb', deliverable: '#e6b566', stump: '#7c8794', fold: '#7fd1c1',
  iteration: '#b39ddb', task: '#64d2d0', artifact: '#e6b566', skill: '#35c98e',
  milestone: '#35c98e',
};
const GROUP_FILL = { main: '#35c98e', done: '#6aa9ff', archive: '#b39ddb', ext: '#e6b566' };
const EXT_COLOR = '#e6b566';
// 跨实例聚合：每个实例一个稳定颜色（按名字哈希取色），单实例视图没有 instance 字段，不受影响。
const INSTANCE_PALETTE = ['#6aa9ff', '#35c98e', '#e6b566', '#b39ddb', '#64d2d0', '#f2789f', '#9ccc65', '#ff8a65'];
function instanceColor(name) {
  const s = String(name == null ? '' : name);
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return INSTANCE_PALETTE[h % INSTANCE_PALETTE.length];
}
const TYPE_LABEL = { root: '全部', group: '分组', project: '项目', decision: '决策', deliverable: '交付件', stump: '剪枝灰桩', fold: '折计', iteration: '轮次', task: '任务', artifact: '产物', skill: '技能', milestone: '技术节点' };
const STATUS_LABEL = { pending: '待办', running: '进行中', blocked: '卡住了', done: '已完成' };

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function easeOut(t) { const u = 1 - t; return 1 - u * u * u; }
function normalizeExpanded(v) { return v instanceof Set ? v : new Set(Array.isArray(v) ? v : []); }
function quarantinedIds(treeData) {
  const ids = new Set();
  for (const item of ((treeData && treeData.quarantine && treeData.quarantine.items) || [])) {
    if (item && item.id != null) ids.add(item.id);
  }
  return ids;
}
function prefersReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}
export function neighborhoodIds(layout, id) {
  const nodes = Array.isArray(layout && layout.nodes) ? layout.nodes : [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ids = new Set();
  const node = byId.get(id);
  if (!node) return ids;
  ids.add(id);
  if (node.parentId != null && byId.has(node.parentId)) ids.add(node.parentId);
  for (const n of nodes) if (n.parentId === id) ids.add(n.id);
  for (const edge of (layout.relationLinks || [])) {
    if (edge.from === id && byId.has(edge.to)) ids.add(edge.to);
    else if (edge.to === id && byId.has(edge.from)) ids.add(edge.from);
  }
  return ids;
}

export function subtreeIds(layout, id) {
  const nodes = Array.isArray(layout && layout.nodes) ? layout.nodes : [];
  const kids = new Map();
  for (const n of nodes) {
    if (n.parentId == null) continue;
    if (!kids.has(n.parentId)) kids.set(n.parentId, []);
    kids.get(n.parentId).push(n.id);
  }
  const out = new Set();
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift();
    if (out.has(cur)) continue;
    out.add(cur);
    queue.push(...(kids.get(cur) || []));
  }
  return out;
}

function growthTime(meta) {
  const value = meta && (meta.updatedAt || meta.at || meta.orderAt || meta.createdAt || (meta.git && meta.git.commit && meta.git.commit.time));
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? null : date;
}

export function buildGrowthLayout(treeData, expandedSet, opts = {}) {
  const tree = treeData || {};
  const quarantined = quarantinedIds(tree);
  const list = (Array.isArray(tree.nodes) ? tree.nodes : []).filter((n) => n && n.id != null && !n.sessionId && !quarantined.has(n.id));
  const byId = new Map(list.map((n) => [n.id, n]));
  const open = expandedSet == null ? null : normalizeExpanded(expandedSet);
  const kids = new Map();
  for (const n of list) {
    if (n.parentId == null || !byId.has(n.parentId)) continue;
    if (!kids.has(n.parentId)) kids.set(n.parentId, []);
    kids.get(n.parentId).push(n.id);
  }
  let roots = (Array.isArray(tree.roots) ? tree.roots : []).filter((id) => byId.has(id));
  if (!roots.length) roots = list.filter((n) => n.parentId == null || !byId.has(n.parentId)).map((n) => n.id);
  const rootId = roots.find((id) => byId.get(id).type === 'root') || roots[0];
  roots = rootId == null ? [] : [rootId];
  const visible = new Map();
  const queue = roots.map((id) => ({ id, depth: 0, parentId: null }));
  while (queue.length) {
    const item = queue.shift();
    if (!byId.has(item.id) || visible.has(item.id)) continue;
    visible.set(item.id, item);
    if (open && !open.has(item.id)) continue;
    for (const id of kids.get(item.id) || []) queue.push({ id, depth: item.depth + 1, parentId: item.id });
  }
  const visibleKids = new Map();
  for (const id of visible.keys()) visibleKids.set(id, []);
  for (const [id, v] of visible) if (v.parentId != null) visibleKids.get(v.parentId).push(id);
  const pos = new Map();
  const widths = new Map();
  const measure = (id, stack = new Set()) => {
    if (widths.has(id)) return widths.get(id);
    if (stack.has(id)) return sizeOf(byId.get(id)).w;
    const next = new Set(stack).add(id);
    const own = sizeOf(byId.get(id)).w;
    const cs = visibleKids.get(id) || [];
    const childWidth = cs.map((kid) => measure(kid, next)).reduce((a, b) => a + b, 0) + Math.max(0, cs.length - 1) * GROWTH_GAP;
    const width = Math.max(own, childWidth);
    widths.set(id, width);
    return width;
  };
  for (const id of roots) measure(id);
  const place = (id, left) => {
    const meta = byId.get(id);
    const size = sizeOf(meta);
    const v = visible.get(id);
    const block = widths.get(id) || size.w;
    const cs = visibleKids.get(id) || [];
    let x = left + block / 2;
    if (cs.length) {
      let cursor = left + (block - (widths.get(cs[0]) + cs.slice(1).reduce((sum, kid) => sum + widths.get(kid) + GROWTH_GAP, 0))) / 2;
      const xs = cs.map((kid) => { const at = cursor; cursor += widths.get(kid) + GROWTH_GAP; place(kid, at); return pos.get(kid).x; });
      x = xs.reduce((a, b) => a + b, 0) / xs.length;
    }
    pos.set(id, { x, y: v.depth === 0 ? 0 : -v.depth * GROWTH_LEVEL_H, w: size.w, h: size.h, depth: v.depth, row: 0 });
  };
  for (const id of roots) place(id, -widths.get(id) / 2);
  const offsets = opts.branchOffsets instanceof Map ? opts.branchOffsets : new Map();
  for (const [id, raw] of offsets) {
    if (!pos.has(id)) continue;
    const dx = Number(raw && raw.x) || 0;
    const dy = Number(raw && raw.y) || 0;
    for (const sub of subtreeIds({ nodes: [...pos].map(([nid, p]) => ({ id: nid, parentId: visible.get(nid).parentId })) }, id)) {
      const p = pos.get(sub);
      if (p) { p.x += dx; p.y += dy; }
    }
  }
  const nodes = [...pos].map(([id, p]) => {
    const meta = byId.get(id);
    const v = visible.get(id);
    const hasHidden = (kids.get(id) || []).some((kid) => !visible.has(kid));
    return {
      id, x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100,
      w: p.w, h: p.h, depth: p.depth, row: 0, parentId: v.parentId, type: meta.type || 'task',
      growthTip: !(visibleKids.get(id) || []).length,
      growthLayout: true,
      hasHidden,
      meta,
    };
  });
  const layoutById = new Map(nodes.map((n) => [n.id, n]));
  const links = [];
  for (const n of nodes) {
    if (n.parentId == null) continue;
    const p = layoutById.get(n.parentId);
    if (!p) continue;
    const sy = p.y - p.h / 2;
    const ty = n.y + n.h / 2;
    const bend = Math.min(52, Math.max(18, (sy - ty) * 0.45));
    links.push({ from: p.id, to: n.id, path: `M ${p.x} ${sy} C ${p.x} ${sy - bend} ${n.x} ${ty + bend} ${n.x} ${ty}` });
  }
  const relationLinks = [];
  const relations = Array.isArray(tree.growthRelations) ? tree.growthRelations : [];
  const seen = new Set();
  for (const e of relations) {
    if (!e || seen.has(e.from + '>' + e.to + '>' + e.kind) || !layoutById.has(e.from) || !layoutById.has(e.to) || e.from === e.to) continue;
    seen.add(e.from + '>' + e.to + '>' + e.kind);
    const a = layoutById.get(e.from);
    const b = layoutById.get(e.to);
    const sx = a.x + a.w / 2;
    const tx = b.x + b.w / 2;
    const sy = a.y;
    const ty = b.y;
    relationLinks.push({ ...e, path: `M ${sx} ${sy} C ${sx + 46} ${sy} ${tx + 46} ${ty} ${tx} ${ty}` });
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.w / 2); maxX = Math.max(maxX, n.x + n.w / 2);
    minY = Math.min(minY, n.y - n.h / 2); maxY = Math.max(maxY, n.y + n.h / 2);
  }
  if (!nodes.length) minX = minY = maxX = maxY = 0;
  const monthOf = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  const months = new Map();
  for (const n of nodes) {
    const d = growthTime(n.meta);
    if (!d) continue;
    const month = monthOf(d);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(n.y);
  }
  const rings = [...months].sort((a, b) => a[0].localeCompare(b[0])).map(([month, ys]) => ({
    id: 'year:' + month, label: month, y: ys.reduce((a, b) => a + b, 0) / ys.length, minX, maxX,
  }));
  return {
    nodes, links, relationLinks, rings, roots, growth: true,
    extent: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY },
  };
}
export function buildGrowthProjectLayout(treeData) {
  const tree = treeData || {};
  const byId = new Map((tree.nodes || []).filter((n) => n && n.id != null).map((n) => [n.id, n]));
  const rootId = (tree.roots || []).find((id) => byId.get(id) && byId.get(id).type === 'root') || (tree.roots || [])[0];
  const groups = (tree.nodes || []).filter((n) => n && n.type === 'group' && n.instance);
  const records = Array.isArray(tree.projectLayerProjects) ? tree.projectLayerProjects : [];
  const width = 276;
  const height = 56;
  const nodes = [];
  if (byId.has(rootId)) {
    const meta = { ...byId.get(rootId), projectLayer: true };
    nodes.push({ id: rootId, x: 0, y: 0, w: 220, h: 50, depth: 0, row: 0, parentId: null, type: meta.type, projectLayer: true, growthLayout: true, meta });
  }
  groups.forEach((meta, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    nodes.push({
      id: meta.id, x: (col - 1) * (width + 16), y: -118 - row * 82,
      w: width, h: 64, depth: 1, row, parentId: rootId, type: 'group', projectLayer: true,
      growthLayout: true, meta: { ...meta, projectLayer: true },
    });
  });
  records.forEach((rec, i) => {
    const source = byId.get(rec.id);
    if (!source) return;
    const col = i % 5;
    const row = Math.floor(i / 5);
    const meta = { ...source, title: rec.title, fullTitle: rec.fullTitle, projectLayer: true };
    const group = nodes.find((n) => n.type === 'group' && n.meta.instance === rec.instance);
    nodes.push({
      id: rec.id, x: (col - 2) * (width + 16), y: -304 - row * 74,
      w: width, h: height, depth: 2, row, parentId: group ? group.id : rootId, type: source.type,
      projectLayer: true, growthLayout: true, meta,
    });
  });
  const layoutById = new Map(nodes.map((n) => [n.id, n]));
  const links = nodes.filter((n) => n.parentId != null && layoutById.has(n.parentId)).map((n) => {
    const p = layoutById.get(n.parentId);
    const sy = p.y - p.h / 2;
    const ty = n.y + n.h / 2;
    const bend = Math.min(52, Math.max(18, (sy - ty) * 0.45));
    return { from: p.id, to: n.id, path: `M ${p.x} ${sy} C ${p.x} ${sy - bend} ${n.x} ${ty + bend} ${n.x} ${ty}` };
  });
  const bounds = nodes.reduce((acc, n) => ({
    minX: Math.min(acc.minX, n.x - n.w / 2), maxX: Math.max(acc.maxX, n.x + n.w / 2),
    minY: Math.min(acc.minY, n.y - n.h / 2), maxY: Math.max(acc.maxY, n.y + n.h / 2),
  }), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
  return {
    nodes, links, relationLinks: [], rings: [], roots: rootId == null ? [] : [rootId], growth: true,
    extent: { ...bounds, w: bounds.maxX - bounds.minX, h: bounds.maxY - bounds.minY },
  };
}

const FREE_VIEW_KEY = 'agent-link-tree-free-layout-v1';
const ROUTE_MARGIN = 8;
const ROUTE_TOLERANCE = 2;

function rectOf(n) {
  return { minX: n.x - n.w / 2, minY: n.y - n.h / 2, maxX: n.x + n.w / 2, maxY: n.y + n.h / 2 };
}

export function segmentIntersectsRect(a, b, rect, tolerance = ROUTE_TOLERANCE) {
  const minX = rect.minX + tolerance;
  const maxX = rect.maxX - tolerance;
  const minY = rect.minY + tolerance;
  const maxY = rect.maxY - tolerance;
  if (maxX <= minX || maxY <= minY) return false;
  let t0 = 0;
  let t1 = 1;
  for (const [p, d, lo, hi] of [[a.x, b.x - a.x, minX, maxX], [a.y, b.y - a.y, minY, maxY]]) {
    if (Math.abs(d) < 1e-9) {
      if (p < lo || p > hi) return false;
      continue;
    }
    let near = (lo - p) / d;
    let far = (hi - p) / d;
    if (near > far) [near, far] = [far, near];
    t0 = Math.max(t0, near);
    t1 = Math.min(t1, far);
    if (t0 > t1) return false;
  }
  return t1 - t0 > 1e-8;
}

function routeClear(points, nodes) {
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    for (const n of nodes) {
      if (segmentIntersectsRect(a, b, rectOf(n))) return false;
    }
  }
  return true;
}

function cleanPoints(points) {
  const out = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-7 && Math.abs(last.y - p.y) < 1e-7) continue;
    out.push({ x: p.x, y: p.y });
  }
  for (let i = 1; i < out.length - 1;) {
    const a = out[i - 1];
    const b = out[i];
    const c = out[i + 1];
    if ((Math.abs(a.x - b.x) < 1e-7 && Math.abs(b.x - c.x) < 1e-7) || (Math.abs(a.y - b.y) < 1e-7 && Math.abs(b.y - c.y) < 1e-7)) out.splice(i, 1);
    else i += 1;
  }
  return out;
}

function routeCost(points) {
  let length = 0;
  for (let i = 1; i < points.length; i += 1) length += Math.abs(points[i].x - points[i - 1].x) + Math.abs(points[i].y - points[i - 1].y);
  return length + Math.max(0, points.length - 2) * 0.01;
}

function anchorPoint(n, side) {
  if (side === 'left') return { x: n.x - n.w / 2, y: n.y };
  if (side === 'right') return { x: n.x + n.w / 2, y: n.y };
  if (side === 'bottom') return { x: n.x, y: n.y + n.h / 2 };
  return { x: n.x, y: n.y - n.h / 2 };
}

function routeFallback(start, end, nodes) {
  const xs = new Set([start.x, end.x]);
  const ys = new Set([start.y, end.y]);
  for (const n of nodes) {
    const r = rectOf(n);
    xs.add(r.minX - ROUTE_MARGIN); xs.add(r.maxX + ROUTE_MARGIN);
    ys.add(r.minY - ROUTE_MARGIN); ys.add(r.maxY + ROUTE_MARGIN);
  }
  const xv = [...xs].sort((a, b) => a - b);
  const yv = [...ys].sort((a, b) => a - b);
  const xi = new Map(xv.map((v, i) => [v, i]));
  const yi = new Map(yv.map((v, i) => [v, i]));
  const sx = xi.get(start.x);
  const sy = yi.get(start.y);
  const tx = xi.get(end.x);
  const ty = yi.get(end.y);
  const cols = xv.length;
  const rows = yv.length;
  const total = cols * rows;
  const startId = sy * cols + sx;
  const endId = ty * cols + tx;
  const dist = new Float64Array(total);
  dist.fill(Infinity);
  const prev = new Int32Array(total);
  prev.fill(-1);
  const heap = [];
  const push = (id, f) => {
    heap.push({ id, f });
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= f) break;
      heap[i] = heap[p]; i = p;
    }
    heap[i] = { id, f };
  };
  const pop = () => {
    const first = heap[0];
    const last = heap.pop();
    if (heap.length && last) {
      let i = 0;
      while (true) {
        let child = i * 2 + 1;
        if (child >= heap.length) break;
        if (child + 1 < heap.length && heap[child + 1].f < heap[child].f) child += 1;
        if (heap[child].f >= last.f) break;
        heap[i] = heap[child]; i = child;
      }
      heap[i] = last;
    }
    return first;
  };
  const heuristic = (id) => Math.abs(xv[id % cols] - end.x) + Math.abs(yv[Math.floor(id / cols)] - end.y);
  dist[startId] = 0;
  push(startId, heuristic(startId));
  const visit = (id, nx, ny, cost) => {
    if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) return;
    const a = { x: xv[id % cols], y: yv[Math.floor(id / cols)] };
    const b = { x: xv[nx], y: yv[ny] };
    if (!routeClear([a, b], nodes)) return;
    const nid = ny * cols + nx;
    const next = dist[id] + cost;
    if (next + 1e-8 >= dist[nid]) return;
    dist[nid] = next;
    prev[nid] = id;
    push(nid, next + heuristic(nid));
  };
  while (heap.length) {
    const cur = pop();
    if (cur.id === endId) break;
    const x = cur.id % cols;
    const y = Math.floor(cur.id / cols);
    visit(cur.id, x - 1, y, xv[x] - xv[x - 1]);
    visit(cur.id, x + 1, y, xv[x + 1] - xv[x]);
    visit(cur.id, x, y - 1, yv[y] - yv[y - 1]);
    visit(cur.id, x, y + 1, yv[y + 1] - yv[y]);
  }
  if (!Number.isFinite(dist[endId])) return null;
  const points = [];
  for (let id = endId; id !== -1; id = prev[id]) points.push({ x: xv[id % cols], y: yv[Math.floor(id / cols)] });
  points.reverse();
  return cleanPoints(points);
}

export function routeOrthogonalLink(from, to, link, nodes) {
  const start = anchorPoint(from, link.fromSide || 'top');
  const end = anchorPoint(to, link.toSide || 'bottom');
  const candidates = [];
  if (Math.abs(start.x - end.x) < 1e-7 || Math.abs(start.y - end.y) < 1e-7) candidates.push([start, end]);
  candidates.push([start, { x: end.x, y: start.y }, end]);
  candidates.push([start, { x: start.x, y: end.y }, end]);
  const trackX = new Set();
  const trackY = new Set();
  for (const n of nodes) {
    const r = rectOf(n);
    trackX.add(r.minX - ROUTE_MARGIN); trackX.add(r.maxX + ROUTE_MARGIN); trackX.add(n.x);
    trackY.add(r.minY - ROUTE_MARGIN); trackY.add(r.maxY + ROUTE_MARGIN); trackY.add(n.y);
  }
  for (const x of trackX) candidates.push([start, { x, y: start.y }, { x, y: end.y }, end]);
  for (const y of trackY) candidates.push([start, { x: start.x, y }, { x: end.x, y }, end]);
  let best = null;
  for (const raw of candidates) {
    const points = cleanPoints(raw);
    if (points.length < 2 || !routeClear(points, nodes)) continue;
    const orthogonal = points.every((p, i) => i === 0 || Math.abs(p.x - points[i - 1].x) < 1e-7 || Math.abs(p.y - points[i - 1].y) < 1e-7);
    if (!orthogonal) continue;
    const cost = routeCost(points);
    if (!best || cost < best.cost) best = { points, cost };
  }
  if (!best) {
    const points = routeFallback(start, end, nodes);
    if (points) best = { points, cost: routeCost(points) };
  }
  if (!best) {
    const points = cleanPoints([start, { x: end.x, y: start.y }, end]);
    const path = points.map((p, i) => (i ? 'L' : 'M') + ' ' + p.x.toFixed(2) + ' ' + p.y.toFixed(2)).join(' ');
    return { ...link, path, points, collisionFree: false };
  }
  const path = best.points.map((p, i) => (i ? 'L' : 'M') + ' ' + p.x.toFixed(2) + ' ' + p.y.toFixed(2)).join(' ');
  return { ...link, path, points: best.points, collisionFree: true };
}

export function routeOrthogonalLinks(nodes, links, relationLinks = []) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const run = (list) => list.filter((l) => byId.has(l.from) && byId.has(l.to)).map((l) => routeOrthogonalLink(byId.get(l.from), byId.get(l.to), l, nodes));
  return { links: run(links || []), relationLinks: run(relationLinks || []) };
}

function layoutExtent(nodes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.w / 2); maxX = Math.max(maxX, n.x + n.w / 2);
    minY = Math.min(minY, n.y - n.h / 2); maxY = Math.max(maxY, n.y + n.h / 2);
  }
  if (!nodes.length) minX = minY = maxX = maxY = 0;
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

export function applyFreeOffsets(layout, offsets) {
  const source = layout || { nodes: [], links: [], relationLinks: [] };
  const map = new Map();
  for (const [id, raw] of offsets instanceof Map ? offsets : []) {
    if (raw && Number.isFinite(raw.x) && Number.isFinite(raw.y)) map.set(id, raw);
  }
  const byId = new Map(source.nodes.map((n) => [n.id, n]));
  const nodes = source.nodes.map((n) => {
    let dx = 0, dy = 0, cur = n;
    for (let i = 0; cur && i < 64; i += 1) {
      const off = map.get(cur.id);
      if (off) { dx += off.x; dy += off.y; }
      cur = cur.parentId != null ? byId.get(cur.parentId) : null;
    }
    return dx || dy ? { ...n, x: n.x + dx, y: n.y + dy } : { ...n };
  });
  const routed = routeOrthogonalLinks(nodes, source.links, source.relationLinks);
  return { ...source, nodes, ...routed, extent: layoutExtent(nodes) };
}

export function buildGrowthMapLayout(treeData, opts = {}) {
  const tree = treeData || {};
  const byId = new Map((tree.nodes || []).filter((n) => n && n.id != null).map((n) => [n.id, n]));
  const rootId = (tree.roots || []).find((id) => byId.get(id) && byId.get(id).type === 'root') || (tree.roots || [])[0];
  const groups = (tree.nodes || []).filter((n) => n && n.type === 'group' && n.instance);
  const cols = clamp(Math.round(opts.cols || 3), 1, 3);
  const width = 360;
  const height = 180;
  const nodes = [];
  if (byId.has(rootId)) nodes.push({ id: rootId, x: 0, y: 40, w: 260, h: 64, depth: 0, row: 0, parentId: null, type: 'root', growthLayout: true, mapOverview: true, projectLayer: true, meta: byId.get(rootId) });
  groups.forEach((meta, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const direct = (tree.nodes || []).filter((n) => n && n.parentId === meta.id);
    const projects = direct.filter((n) => ['project', 'decision', 'stump'].includes(n.type)).map((n) => ({ id: n.id, title: n.fullTitle || n.title || n.id, status: n.status, retired: Boolean(n.retired || n.type === 'decision' || n.type === 'stump') }));
    const folds = direct.filter((n) => n.type === 'fold').map((n) => ({ id: n.id, title: n.title || '折计', count: Array.isArray(n.foldedItems) ? n.foldedItems.length : null }));
    nodes.push({
      id: meta.id, x: (col - (cols - 1) / 2) * (width + 40), y: -140 - row * (height + 70),
      w: width, h: height, depth: 1, row, parentId: rootId, type: 'group', growthLayout: true,
      mapOverview: true, mapCluster: true, clusterNavigable: subtreeIds(tree, meta.id).size > 1,
      projectLayer: true, clusterProjects: projects, clusterFolds: folds, meta,
    });
  });
  const links = nodes.filter((n) => n.parentId != null).map((n) => ({ from: n.parentId, to: n.id, fromSide: 'top', toSide: 'bottom' }));
  const routed = routeOrthogonalLinks(nodes, links);
  const layout = { nodes, ...routed, relationLinks: [], rings: [], roots: rootId == null ? [] : [rootId], growth: true, mapOverview: true, extent: layoutExtent(nodes) };
  return applyFreeOffsets(layout, opts.freeOffsets);
}

export function buildGrowthNavigationLayout(treeData, focusId, opts = {}) {
  const tree = treeData || {};
  const byId = new Map((tree.nodes || []).filter((n) => n && n.id != null).map((n) => [n.id, n]));
  const focusMeta = byId.get(focusId);
  if (!focusMeta) return buildGrowthMapLayout(tree, opts);
  const scope = subtreeIds(tree, focusId);
  const localTree = { ...tree, roots: [focusId], nodes: (tree.nodes || []).filter((n) => scope.has(n.id)) };
  const local = buildGrowthLayout(localTree, null, { branchOffsets: opts.branchOffsets instanceof Map ? opts.branchOffsets : new Map() });
  const localFocus = local.nodes.find((n) => n.id === focusId);
  if (!localFocus) return buildGrowthMapLayout(tree, opts);
  const anchor = opts.anchor && Number.isFinite(opts.anchor.x) && Number.isFinite(opts.anchor.y) ? opts.anchor : localFocus;
  const dx = anchor.x - localFocus.x;
  const dy = anchor.y - localFocus.y;
  const nodes = local.nodes.map((n) => ({
    ...n, x: n.x + dx, y: n.y + dy,
    parentId: n.id === focusId ? focusMeta.parentId ?? null : n.parentId,
    ancestor: false, navFocus: n.id === focusId,
  }));
  const links = local.links.map((l) => ({ ...l, fromSide: 'top', toSide: 'bottom' }));
  const ancestors = [];
  let parentId = focusMeta.parentId ?? null;
  let child = nodes.find((n) => n.id === focusId);
  while (parentId != null && ancestors.length < 64) {
    const meta = byId.get(parentId);
    if (!meta) break;
    const size = sizeOf(meta);
    const node = {
      id: parentId, x: child.x, y: child.y + child.h / 2 + 72 + size.h / 2,
      w: size.w, h: size.h, depth: 0, row: 0, parentId: meta.parentId ?? null,
      type: meta.type || 'task', growthLayout: true, ancestor: true, meta,
    };
    nodes.push(node);
    links.push({ from: parentId, to: child.id, fromSide: 'top', toSide: 'bottom' });
    ancestors.push(parentId);
    child = node;
    parentId = meta.parentId ?? null;
  }
  const keep = new Set([...scope, ...ancestors]);
  const relationLinks = (tree.growthRelations || []).filter((l) => l && keep.has(l.from) && keep.has(l.to) && l.from !== l.to);
  const moved = applyFreeOffsets({ nodes, links, relationLinks }, opts.freeOffsets);
  return { ...moved, rings: [], roots: [focusId], growth: true, navigation: true, navFocus: focusId, ancestorIds: ancestors, extent: layoutExtent(moved.nodes) };
}

function truncate(text, max) {
  const arr = Array.from(String(text == null ? '' : text));
  return arr.length <= max ? arr.join('') : arr.slice(0, max).join('') + '…';
}
function sizeOf(node) { return SIZE[node && node.type] || SIZE.task; }
function fillOf(meta) {
  if (meta && meta.instance && meta.type === 'group') return instanceColor(meta.instance);
  if (meta && meta.type === 'group') return GROUP_FILL[meta.groupKind] || '#8b98ab';
  if (meta && meta.external) return EXT_COLOR;
  return TYPE_FILL[meta && meta.type] || '#6aa9ff';
}

// 关系徽标：并入 / 退役 / 外援 / 已停用。只做文字小标，不画跨边（布局与测试契约保持）。
function metaChips(meta) {
  const chips = [];
  if (!meta || meta.type === 'root') return chips;
  if (meta.type === 'group') {
    if (meta.peer) chips.push({ text: '关联实例', cls: 'tt-chip-cross' });
    if (meta.crossCount) chips.push({ text: '跨实例 ' + meta.crossCount, cls: 'tt-chip-cross' });
    return chips;
  }
  if (meta.derivedProject) chips.push({ text: '派生项目', cls: 'tt-chip-project' });
  if (meta.counts && meta.counts.artifacts) chips.push({ text: meta.counts.artifacts + ' 产物', cls: 'tt-chip-artifacts' });
  if (meta.type === 'project') {
    if ((meta.inheritedInto || []).length) chips.push({ text: '并入', cls: 'tt-chip-inherit' });
    if (meta.retired) chips.push({ text: '退役', cls: 'tt-chip-retired' });
    if (meta.external) chips.push({ text: '外援', cls: 'tt-chip-ext' });
    if (meta.crossInstance) chips.push({ text: '跨实例', cls: 'tt-chip-cross' });
  } else if (meta.type === 'milestone' && meta.retired) {
    chips.push({ text: '已停用', cls: 'tt-chip-retired' });
  }
  return chips;
}

function paintRelation(g, n, meta) {
  g.classList.toggle('tt-retired', meta.retired === true);
  g.classList.toggle('tt-external', meta.external === true);
  if (meta.type === 'group' && meta.groupKind) g.classList.add('tt-gk-' + meta.groupKind);
  const chips = metaChips(meta);
  let grp = g.querySelector('.tt-chips');
  if (!chips.length) { if (grp) grp.remove(); return chips; }
  if (!grp) {
    grp = svg('g', { class: 'tt-chips' });
    g.appendChild(grp);
  }
  while (grp.firstChild) grp.removeChild(grp.firstChild);
  const y = Math.min(n.h / 2 - 6, 25);
  let x = -n.w / 2 + 14;
  for (const c of chips) {
    const t = svg('text', { class: 'tt-chip ' + c.cls, x: String(x), y: String(y) });
    t.textContent = c.text;
    grp.appendChild(t);
    let w = c.text.length * 9;
    try { w = t.getComputedTextLength(); } catch { /* 估算兜底 */ }
    x += w + 6;
  }
  return chips;
}

function subY(meta, chips, compact) {
  if (!chips.length) return compact ? 12 : 15;
  if (compact) return 9;
  return meta && meta.type === 'milestone' ? 9 : 12;
}

// 顶栏/详情共用的可读标题：会话备注不是项目目标，派单 boilerplate 也不是技术名。
export function displayTitle(meta, id, max) {
  const raw = String(meta && meta.projectLayer && meta.type !== 'group' && meta.fullTitle != null ? meta.fullTitle : (meta && meta.title != null ? meta.title : id));
  if (meta && meta.type === 'root') return truncate(raw.split(/[（(]/)[0].trim() || raw, 14);
  if (/^会话备注/.test(raw)) return truncate(raw.replace(/^会话备注/, '会话记录'), max || 14);
  return truncate(stripBoilerplate(raw), max || 16);
}

// 节点全文：卡片标签被截断时，完整名字进 tooltip（详情面板由宿主页面渲染）。
export function fullTitleOf(meta, id) {
  const raw = String((meta && (meta.fullTitle || meta.title)) != null ? (meta.fullTitle || meta.title) : id);
  return stripBoilerplate(raw) || String(id);
}

// ---------------------------------------------------------------------------
// buildLayout：竖向整齐树。每个叶子占一个固定宽度槽，父节点居中于子节点之上。
// ---------------------------------------------------------------------------
export function buildLayout(treeData, expandedSet, opts) {
  const tree = treeData || {};
  const quarantined = quarantinedIds(tree);
  const list = (Array.isArray(tree.nodes) ? tree.nodes : []).filter((n) => n && n.id != null && !quarantined.has(n.id));
  const open = normalizeExpanded(expandedSet);
  const levelH = Number(opts && opts.levelH) > 0 ? Number(opts.levelH) : LEVEL_H;
  const gap = Number(opts && opts.slotGap) >= 0 ? Number(opts.slotGap) : SLOT_GAP;

  const byId = new Map();
  for (const n of list) if (n && n.id != null) byId.set(n.id, n);

  const allKids = new Map();
  for (const n of list) {
    if (!n || n.id == null || n.parentId == null || !byId.has(n.parentId)) continue;
    if (!allKids.has(n.parentId)) allKids.set(n.parentId, []);
    allKids.get(n.parentId).push(n.id);
  }

  let roots = (Array.isArray(tree.roots) && tree.roots.length ? tree.roots : []).filter((id) => byId.has(id));
  if (!roots.length) {
    for (const n of list) if (n && n.id != null && (n.parentId == null || !byId.has(n.parentId))) roots.push(n.id);
  }

  // 可见集合：节点只有被展开时才出现它的孩子。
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
  const visKids = new Map();
  for (const id of visible.keys()) visKids.set(id, []);
  for (const [id, v] of visible.entries()) {
    if (v.parentId != null && visKids.has(v.parentId)) visKids.get(v.parentId).push(id);
  }

  let maxW = 0;
  for (const id of visible.keys()) maxW = Math.max(maxW, sizeOf(byId.get(id)).w);
  const slotW = maxW + gap;

  const pos = new Map();
  const wrapInfo = new Map();
  let cursor = 0;
  const place = (id, depth) => {
    const size = sizeOf(byId.get(id));
    const y = depth === 0 ? 0 : -depth * levelH;
    const kids = visKids.get(id) || [];
    if (!kids.length) {
      const x = cursor + slotW / 2;
      cursor += slotW;
      pos.set(id, { x, y, w: size.w, h: size.h, depth });
      return x;
    }
    const allLeaf = kids.every((kid) => !(visKids.get(kid) || []).length);
    if (allLeaf && kids.length > MAX_PER_ROW) {
      const rows = [];
      for (let i = 0; i < kids.length; i += MAX_PER_ROW) rows.push(kids.slice(i, i + MAX_PER_ROW));
      const rowMax = Math.max(...rows.map((r) => r.length));
      const stagger = (slotW / 2) * Math.max(0, rows.length - 1);
      const blockW = rowMax * slotW + stagger;
      const startX = cursor;
      const baseY = -(depth + 1) * levelH;
      rows.forEach((row, ri) => row.forEach((kid, i) => {
        const ks = sizeOf(byId.get(kid));
        pos.set(kid, {
          x: startX + ri * (slotW / 2) + i * slotW + slotW / 2,
          y: baseY - ri * ROW_H,
          w: ks.w, h: ks.h, depth: depth + 1, row: ri,
        });
      }));
      cursor += blockW + gap;
      const x = startX + blockW / 2;
      pos.set(id, { x, y, w: size.w, h: size.h, depth });
      wrapInfo.set(id, { startX, blockW, rows });
      return x;
    }
    const xs = kids.map((kid) => place(kid, depth + 1));
    const x = (xs[0] + xs[xs.length - 1]) / 2;
    pos.set(id, { x, y, w: size.w, h: size.h, depth });
    return x;
  };
  for (const rid of roots) place(rid, 0);

  // 同一层拉直：中心太近的兄弟（跨父）做最小间距修正，只读展示、不重排子树。
  const byDepth = new Map();
  for (const [id, p] of pos) {
    const key = p.depth + '|' + (p.row || 0);
    if (!byDepth.has(key)) byDepth.set(key, []);
    byDepth.get(key).push({ id, ...p });
  }
  for (const arr of byDepth.values()) {
    arr.sort((a, b) => a.x - b.x);
    for (let i = 1; i < arr.length; i += 1) {
      const minGap = (arr[i].w + arr[i - 1].w) / 2 + 16;
      if (arr[i].x - arr[i - 1].x < minGap) {
        arr[i].x = arr[i - 1].x + minGap;
        pos.get(arr[i].id).x = arr[i].x;
      }
    }
  }

  const nodes = [];
  for (const [id, p] of pos) {
    nodes.push({
      id, x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 || 0,
      w: p.w, h: p.h, depth: p.depth, row: p.row || 0, parentId: visible.get(id).parentId,
      type: (byId.get(id) || {}).type || 'task',
    });
  }
  nodes.sort((a, b) => a.depth - b.depth);

  const byLayout = new Map(nodes.map((n) => [n.id, n]));
  const kidsByParent = new Map();
  for (const n of nodes) {
    if (n.parentId == null || !byLayout.has(n.parentId)) continue;
    if (!kidsByParent.has(n.parentId)) kidsByParent.set(n.parentId, []);
    kidsByParent.get(n.parentId).push(n);
  }
  const links = [];
  for (const [pid, kids] of kidsByParent) {
    const p = byLayout.get(pid);
    const parentTop = p.y - p.h / 2;
    const busY = (parentTop + Math.max(...kids.map((k) => k.y + k.h / 2))) / 2;
    for (const k of kids) {
      links.push({
        from: pid, to: k.id,
        path: `M ${p.x} ${parentTop} L ${p.x} ${busY} L ${k.x} ${busY} L ${k.x} ${k.y + k.h / 2}`,
      });
    }
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.w / 2);
    minY = Math.min(minY, n.y - n.h / 2);
    maxX = Math.max(maxX, n.x + n.w / 2);
    maxY = Math.max(maxY, n.y + n.h / 2);
  }
  if (!nodes.length) { minX = minY = maxX = maxY = 0; }
  return {
    nodes, links,
    extent: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY },
  };
}

// ---------------------------------------------------------------------------
// buildLayeredLayout：关系感知的科技树/国策树布局。
// 方向固定：前置在下（y 大），后继在上（y 小）。层级=最长依赖路径。
// 关系边单独放在 relationLinks 叠加层；父子树边 links 恒为空，原 buildLayout 不受影响。
// ---------------------------------------------------------------------------
const REL_COL_W = 212;
const REL_ROW_H = 84;
const REL_GRID_H = 56;
const REL_BAND_GAP = 30;
const REL_HEADER_GAP = 48;
const REL_FREE_COLS = 5;
const REL_FREE_COL_W = 160;
const REL_FREE_W = 148;
const REL_FREE_H = 44;
const KIND_RANK = { platform: 0, app: 1, tool: 2, process: 3, other: 4 };
const REL_MARKER = { dep: 'url(#tt-arrow-dep)', inh: 'url(#tt-arrow-inh)', sup: 'url(#tt-arrow-sup)', ext: 'url(#tt-arrow-ext)', cross: 'url(#tt-arrow-cross)', artifact: 'url(#tt-arrow-art)' };
const REL_START = { cross: 'url(#tt-cross-dot)' };
const REL_LABEL = { dep: '依赖（前置→后继）', inh: '并入/继承', sup: '退役/取代', ext: '外援', cross: '跨实例同项目/协作', artifact: '素材/脚本（会话产物）' };

function kindRank(k) { return Object.prototype.hasOwnProperty.call(KIND_RANK, k) ? KIND_RANK[k] : 9; }
function orderRank(n) { return Number.isFinite(n && n.order) ? n.order : 999; }
function baseOrder(a, b) {
  return kindRank(a.kind) - kindRank(b.kind) || orderRank(a) - orderRank(b) || String(a.title || a.id).localeCompare(String(b.title || b.id), 'zh');
}
function clipText(v, max) {
  const arr = Array.from(String(v == null ? '' : v));
  return arr.length <= max ? arr.join('') : arr.slice(0, max).join('') + '…';
}

// 派单 boilerplate：会话标题常以「【实例】你是新会话，接替…请…」这类指令开头，那不是技术名。
const BOILER_HEAD = /^\s*(?:【[^】]{1,20}】\s*)?(?:你是[^，。；：]{0,40}[，。；：]\s*)+/;
export function stripBoilerplate(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  const cut = s.replace(BOILER_HEAD, '').trim();
  return cut.length >= 2 ? cut : s;
}
function artifactCount(n) {
  const c = (n && n.counts) || {};
  return Math.max(Number(c.artifacts) || 0, Number(c.keyArtifacts) || 0, (Array.isArray(n && n.artifacts) ? n.artifacts.length : 0));
}
function relationCount(n) {
  if (!n) return 0;
  const len = (a, b) => (Array.isArray(n[a]) ? n[a].length : 0) + (Array.isArray(n[b]) ? n[b].length : 0);
  return len('dependsOnIds', 'dependsOn') + len('inheritedIntoIds', 'inheritedInto') + len('supersededByIds', 'supersededBy');
}
// 上游已经折好的计数卡（「其他工作记录（N）」等）本身就是折叠节点，不再当次要项折第二次。
function isCountCard(n) {
  if (!n) return false;
  if (Array.isArray(n.sessionList)) return true;
  return Boolean(n.counts) && n.counts.sessions != null && !n.sessionId;
}
// 重点判据（管理方 2026-11-27 定）：有依赖/并入/取代声明，或有产物 → 进主图。
export function isKeyTechNode(n) {
  return Boolean(n) && !isCountCard(n) && (relationCount(n) > 0 || artifactCount(n) > 0);
}

function countTreeObjects(nodes) {
  const counts = { projects: 0, milestones: 0, done: 0, sessions: 0 };
  for (const node of nodes || []) {
    if (node.type === 'project' || node.derivedProject) counts.projects += 1;
    if (node.type === 'milestone') {
      counts.milestones += 1;
      if (node.status === 'done') counts.done += 1;
    }
    if (node.sessionId) counts.sessions += 1;
  }
  return counts;
}

function previewText(projects, sessions, counts) {
  const pc = counts && counts.projects != null ? counts.projects : projects.length;
  const sc = counts && counts.sessions != null ? counts.sessions : sessions.length;
  const ps = projects.slice().sort(baseOrder).map((p) => stripBoilerplate(p.fullTitle || p.title || p.id));
  if (pc) {
    const head = ps.slice(0, 3).map((t) => clipText(t, 12)).join('、');
    return '项目 ' + pc + '：' + head + (pc > 3 ? ' …' : '') + (sc ? ' · 会话 ' + sc + '（不铺主图，点节点看溯源）' : '');
  }
  if (sc) return '会话 ' + sc + ' 个：主图只列重点技术节点，清单见计数卡';
  return '暂无项目或会话';
}
function relTitleMap(projects) {
  const map = new Map();
  for (const n of projects) {
    if (n.fullTitle) map.set(n.fullTitle, n.id);
    if (n.title) map.set(n.title, n.id);
  }
  return map;
}
function relIds(n, idsField, titleField, map) {
  const direct = Array.isArray(n[idsField]) ? n[idsField] : null;
  if (direct && direct.length) return direct.filter(Boolean);
  const titles = Array.isArray(n[titleField]) ? n[titleField] : [];
  const out = [];
  for (const t of titles) {
    const id = map.get(t);
    if (id) out.push(id);
  }
  return out;
}

function placeCompactGrid(pos, items, cols, startY, depthBase, centerX = 0) {
  const width = Math.min(items.length, cols) * REL_FREE_COL_W;
  items.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    pos.set(n.id, {
      x: centerX - width / 2 + REL_FREE_COL_W / 2 + col * REL_FREE_COL_W,
      y: startY + row * REL_GRID_H,
      w: REL_FREE_W, h: REL_FREE_H, depth: depthBase + row, row, compact: true,
    });
  });
  return width;
}

export function buildLayeredLayout(treeData, expandedSet, opts = {}) {
  const openAll = expandedSet == null;
  const open = openAll ? null : normalizeExpanded(expandedSet);
  const countObjects = typeof opts.countObjects === 'function' ? opts.countObjects : countTreeObjects;
  const list = Array.isArray(treeData && treeData.nodes) ? treeData.nodes : [];
  const all = list.filter((n) => n && n.id != null);
  const byId = new Map(all.map((n) => [n.id, n]));
  const instanceGroups = all.filter((n) => n.type === 'group' && n.role === 'instance');
  const clusters = [];
  const localItems = (inst) => all.filter((n) => n.instance === inst && !n.projectId
    && n.type !== 'group' && n.type !== 'root' && n.type !== 'project');
  if (instanceGroups.length) {
    for (const g of instanceGroups) {
      const items = localItems(g.instance);
      clusters.push({
        header: g,
        projects: all.filter((n) => n.type === 'project' && n.instance === g.instance),
        sessions: items.filter((n) => n.sessionId),
        extras: items.filter((n) => !n.sessionId),
      });
    }
  } else {
    clusters.push({ header: null, projects: all.filter((n) => n.type === 'project'), sessions: [], extras: [] });
  }

  const outNodes = [];
  const outRel = [];
  const pos = new Map();
  let cursorTop = 0;
  let globalMinX = Infinity, globalMaxX = -Infinity, globalMinY = Infinity, globalMaxY = -Infinity;

  for (const cluster of clusters) {
    const projects = cluster.projects.slice();
    const titleMap = relTitleMap(projects);
    const projectIds = new Set(projects.map((n) => n.id));
    const CK = cluster.header ? cluster.header.instance : 'local';
    const hid = (k) => '__rel_hdr_' + k + '__' + CK;
    const localSynth = new Map();
    const localPos = new Map();
    const addSynth = (kind, title, groupKind, x, y, depth, w, h) => {
      const id = hid(kind);
      const meta = { id, type: 'group', title, groupKind, children: [] };
      const s = sizeOf(meta);
      localSynth.set(id, meta);
      localPos.set(id, { x, y, w: w || s.w, h: h || s.h, depth, row: 0 });
      return id;
    };
    const addLabel = (kind, text, x, y, w, h, depth, parentId, anchor) => {
      const id = 'label:' + CK + ':' + kind;
      localPos.set(id, { x, y, w, h, depth, row: 0, label: true, labelText: text, labelParentId: parentId || null, labelAnchor: anchor || 'middle' });
      return id;
    };
    const finishCluster = (gap) => {
      let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity;
      for (const p of localPos.values()) {
        cMinX = Math.min(cMinX, p.x - p.w / 2); cMaxX = Math.max(cMaxX, p.x + p.w / 2);
        cMinY = Math.min(cMinY, p.y - p.h / 2); cMaxY = Math.max(cMaxY, p.y + p.h / 2);
      }
      if (!localPos.size) { cMinX = cMinY = cMaxX = cMaxY = 0; }
      const shiftY = cursorTop - cMinY;
      for (const [id, p] of localPos) {
        const y = Math.round((p.y + shiftY) * 100) / 100;
        pos.set(id, { x: p.x, y, w: p.w, h: p.h, depth: p.depth, row: p.row || 0 });
        if (p.label) {
          outNodes.push({ id, type: 'label', x: p.x, y, w: p.w, h: p.h, depth: p.depth, row: 0, parentId: p.labelParentId, labelText: p.labelText, labelAnchor: p.labelAnchor });
          continue;
        }
        const meta = localSynth.get(id) || byId.get(id) || { id, type: 'task', title: id };
        const synth = localSynth.get(id);
        const pid = (cluster.header && id !== cluster.header.id)
          ? cluster.header.id
          : ((meta && meta.parentId != null) ? meta.parentId : null);
        outNodes.push({
          id, x: p.x, y, w: p.w, h: p.h, depth: p.depth, row: p.row || 0,
          parentId: pid, type: (meta && meta.type) || 'task', compact: Boolean(p.compact),
          ...(synth ? { meta: synth } : {}),
        });
      }
      globalMinX = Math.min(globalMinX, cMinX); globalMaxX = Math.max(globalMaxX, cMaxX);
      globalMinY = Math.min(globalMinY, cMinY + shiftY); globalMaxY = Math.max(globalMaxY, cMaxY + shiftY);
      cursorTop += (cMaxY - cMinY) + gap;
    };
    const agg = Boolean(cluster.header);
    const collapseMinor = !openAll;
    // 会话折计：纯会话（无产物、无前置声明）默认不进主图，只留一张计数卡；点卡上的 + 才展开清单。
    const sessionSplit = () => (collapseMinor
      ? { key: cluster.sessions.filter(isKeyTechNode), minor: cluster.sessions.filter((n) => !isKeyTechNode(n)) }
      : { key: cluster.sessions.slice(), minor: [] });
    const addFoldCard = (kind, title, kids) => {
      if (!kids.length) return null;
      const id = addSynth(kind, title, 'archive', 0, 0, 90, 168, 52);
      const m = localSynth.get(id);
      const counts = countObjects(kids);
      m.children = kids.map((n) => n.id);
      m.counts = kind === 'foldsess' ? { sessions: counts.sessions } : { projects: counts.projects };
      m.foldedItems = kids.map((n) => ({
        id: n.id, type: n.type || 'task', title: n.fullTitle || n.title || n.id,
        status: n.status || null, statusLabel: n.statusLabel || null,
        time: n.updatedAt || n.at || n.createdAt || null, summary: n.summary || null,
        sessionId: n.sessionId || null, derivedProject: Boolean(n.derivedProject),
      }));
      m.foldKind = kind;
      m.human = true;
      m.summary = '点卡片看被折对象；右上角 + 展开主图。';
      return { id, count: kids.length };
    };
    const isOpen = !agg || openAll || (open && open.has(cluster.header.id));
    if (!isOpen) {
      // 实例段收起：只放实例头 + 项目/会话预览，绝不生成 __rel_hdr_* 关系头。
      const header = cluster.header;
      localPos.set(header.id, { x: -300, y: 0, w: 240, h: 64, depth: 0, row: 0 });
      addLabel('preview', previewText(projects, cluster.sessions, header.counts || {}), -160, 0, 560, 22, 1, header.id, 'start');
      finishCluster(24);
      continue;
    }
    if (agg && projects.length === 0 && (cluster.sessions.length || cluster.extras.length)) {
      // 未上报实例：实例头 → 折计说明 → 计数卡/重点技术卡；纯会话不再平铺成芯片墙。
      const header = cluster.header;
      localPos.set(header.id, { x: 0, y: 0, w: 240, h: 64, depth: 0, row: 0 });
      const { key, minor } = sessionSplit();
      localSynth.set(header.id, { ...header, foldedSessions: minor.length });
      const sessText = '本实例会话不铺主图：只列重点技术节点'
        + (collapseMinor && minor.length ? '，次要会话折在下方计数卡（' + minor.length + ' 条）' : '');
      addLabel('sess', sessText, 0, 46, 380, 18, 1, header.id);
      const fold = addFoldCard('foldsess', '会话记录 ' + minor.length, minor);
      const shown = cluster.extras.concat(key).concat(fold ? [{ id: fold.id }] : []);
      const gridTop = 78;
      placeCompactGrid(localPos, shown, 3, gridTop, 90, 0);
      const rowsShown = Math.max(1, Math.ceil(shown.length / 3));
      if (fold && open && open.has(fold.id)) {
        placeCompactGrid(localPos, minor, 3, gridTop + rowsShown * REL_GRID_H, 91, 0);
      }
      finishCluster(40);
      continue;
    }
    const bandOf = (n) => {
      let cur = byId.get(n.parentId);
      for (let i = 0; cur && i < 5; i += 1) {
        if (cur.band) return cur.band;
        cur = byId.get(cur.parentId);
      }
      return (n.origin && n.origin.kind === 'external') ? 'ext' : 'trunk';
    };
    const edges = [];
    const seen = new Set();
    const pushEdge = (from, to, kind) => {
      if (!from || !to || from === to || !projectIds.has(from) || !projectIds.has(to)) return;
      const key = from + '\u0000' + to + '\u0000' + kind;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({ from, to, kind });
    };
    for (const n of projects) {
      for (const id of relIds(n, 'dependsOnIds', 'dependsOn', titleMap)) pushEdge(id, n.id, 'dep');
      for (const id of relIds(n, 'inheritedIntoIds', 'inheritedInto', titleMap)) pushEdge(n.id, id, 'inh');
      for (const id of relIds(n, 'supersededByIds', 'supersededBy', titleMap)) pushEdge(n.id, id, 'sup');
    }
    const trunkSet = new Set(projects.filter((n) => bandOf(n) === 'trunk').map((n) => n.id));
    for (const e of edges) { trunkSet.add(e.from); trunkSet.add(e.to); }
    for (const n of projects) if (bandOf(n) === 'ext') trunkSet.delete(n.id);
    const trunk = projects.filter((n) => trunkSet.has(n.id));
    const free = projects.filter((n) => !trunkSet.has(n.id) && bandOf(n) !== 'ext');
    const ext = projects.filter((n) => bandOf(n) === 'ext');

    // 1) 层级：最长依赖路径（环安全）
    const preds = new Map(trunk.map((n) => [n.id, []]));
    for (const e of edges) if (preds.has(e.to) && preds.has(e.from)) preds.get(e.to).push(e.from);
    const layers = new Map();
    const calc = (id, stack) => {
      if (layers.has(id)) return layers.get(id);
      if (stack.has(id)) return 0;
      stack.add(id);
      let max = -1;
      for (const p of preds.get(id) || []) if (preds.has(p)) max = Math.max(max, calc(p, stack));
      stack.delete(id);
      const v = max + 1;
      layers.set(id, v);
      return v;
    };
    for (const n of trunk) calc(n.id, new Set());
    const maxLayer = Math.max(0, ...Array.from(layers.values()));

    // 2) 同层排序：kind/order 起步，再用前驱重心做 4 轮扫描减少交叉
    const layerNodes = Array.from({ length: maxLayer + 1 }, () => []);
    for (const n of trunk) layerNodes[layers.get(n.id)].push(n);
    for (const arr of layerNodes) arr.sort(baseOrder);
    for (let sweep = 0; sweep < 4; sweep += 1) {
      const idx = new Map();
      for (const arr of layerNodes) arr.forEach((n, i) => idx.set(n.id, arr.length > 1 ? i / (arr.length - 1) : 0.5));
      const seq = layerNodes.map((_, i) => i);
      if (sweep % 2 === 1) seq.reverse();
      for (const li of seq) {
        if (li === 0) continue;
        const arr = layerNodes[li];
        const bary = new Map();
        for (const n of arr) {
          const ps = (preds.get(n.id) || []).filter((id) => idx.has(id));
          bary.set(n.id, ps.length ? ps.reduce((s, id) => s + idx.get(id), 0) / ps.length : 0.5);
        }
        arr.sort((a, b) => (bary.get(a.id) - bary.get(b.id)) || baseOrder(a, b));
      }
    }

    // 3) 主干分层落位（左→右：前置在左、后继在右）
    const totalW = layerNodes.length * REL_COL_W;
    for (let li = 0; li < layerNodes.length; li += 1) {
      const arr = layerNodes[li];
      if (!arr.length) continue;
      const x = -totalW / 2 + REL_COL_W / 2 + li * REL_COL_W;
      const y0 = -((arr.length - 1) / 2) * REL_ROW_H;
      arr.forEach((n, i) => {
        const s = sizeOf(n);
        localPos.set(n.id, { x, y: y0 + i * REL_ROW_H, w: s.w, h: s.h, depth: li, row: 0 });
      });
    }
    let trunkMinY = Infinity;
    let trunkMaxY = -Infinity;
    for (const n of trunk) {
      const p = localPos.get(n.id);
      if (!p) continue;
      trunkMinY = Math.min(trunkMinY, p.y - p.h / 2);
      trunkMaxY = Math.max(trunkMaxY, p.y + p.h / 2);
    }
    if (!trunk.length) { trunkMinY = 0; trunkMaxY = 0; }

    // 4) 独立/外援支线：主干下方紧凑带，按 kind/order 排列，明确“未证实前置”
    let bandY = trunkMaxY + 62;
    let freeRight = 0;
    let freeBottom = bandY;
    // 次要项折计：分带里「无关系声明、无产物」的孤立项默认折成一张「其他技术 N」计数卡。
    const minorSplitOf = (arr) => (collapseMinor
      ? { key: arr.filter(isKeyTechNode), minor: arr.filter((n) => !isKeyTechNode(n)) }
      : { key: arr.slice(), minor: [] });
    if (free.length) {
      free.sort(baseOrder);
      const fs = minorSplitOf(free);
      if (agg) addLabel('free', '独立项目（未证实前置）· ' + free.length, 0, bandY, 250, 18, 80, cluster.header.id);
      else {
        const fid = addSynth('free', '独立项目（未证实前置）', 'archive', 0, bandY, 80, 214, 38);
        localSynth.get(fid).counts = { projects: free.length };
      }
      const topPad = agg ? 34 : 48;
      const foldFree = addFoldCard('foldfree', '其他技术 ' + fs.minor.length, fs.minor);
      const shownFree = fs.key.concat(foldFree ? [{ id: foldFree.id }] : []);
      const width = placeCompactGrid(localPos, shownFree, REL_FREE_COLS, bandY + topPad, 90, 0);
      freeRight = width / 2;
      const rowsFree = Math.max(1, Math.ceil(shownFree.length / REL_FREE_COLS));
      freeBottom = bandY + topPad + rowsFree * REL_GRID_H;
      if (foldFree && (openAll || (open && open.has(foldFree.id)))) {
        placeCompactGrid(localPos, fs.minor, REL_FREE_COLS, freeBottom, 91, 0);
        freeBottom += Math.ceil(fs.minor.length / REL_FREE_COLS) * REL_GRID_H;
      }
    }
    let extBottom = bandY;
    if (ext.length) {
      ext.sort(baseOrder);
      const es = minorSplitOf(ext);
      const ex = free.length ? -(freeRight + REL_FREE_COL_W + 20) : 0;
      if (agg) addLabel('ext', '外援技术（外来源头）· ' + ext.length, ex, bandY, 190, 18, 81, cluster.header.id);
      else {
        const eid = addSynth('ext', '外援技术（外来源头）', 'ext', ex, bandY, 81, 150, 38);
        localSynth.get(eid).counts = { projects: ext.length };
      }
      const topPad = agg ? 34 : 48;
      const foldExt = addFoldCard('foldext', '其他外援 ' + es.minor.length, es.minor);
      const shownExt = es.key.concat(foldExt ? [{ id: foldExt.id }] : []);
      placeCompactGrid(localPos, shownExt, REL_FREE_COLS, bandY + topPad, 90, ex);
      const rowsExt = Math.max(1, Math.ceil(shownExt.length / REL_FREE_COLS));
      extBottom = bandY + topPad + rowsExt * REL_GRID_H;
      if (foldExt && (openAll || (open && open.has(foldExt.id)))) {
        placeCompactGrid(localPos, es.minor, REL_FREE_COLS, extBottom, 91, ex);
        extBottom += Math.ceil(es.minor.length / REL_FREE_COLS) * REL_GRID_H;
      }
    }
    bandY = Math.max(freeBottom, extBottom) + REL_BAND_GAP;
    const sessSplit = sessionSplit();
    const localShown = cluster.extras.concat(sessSplit.key);
    if (agg && (localShown.length || sessSplit.minor.length)) {
      const sessText = '本实例会话不铺主图：只列重点技术节点'
        + (collapseMinor && sessSplit.minor.length ? '，次要会话折在下方计数卡（' + sessSplit.minor.length + ' 条）' : '');
      addLabel('sess', sessText, 0, bandY, 380, 18, 82, cluster.header.id);
      const topPad = 34;
      const foldSess = addFoldCard('foldsess', '会话记录 ' + sessSplit.minor.length, sessSplit.minor);
      const items = localShown.concat(foldSess ? [{ id: foldSess.id }] : []);
      placeCompactGrid(localPos, items, 3, bandY + topPad, 90, 0);
      const rows = Math.max(1, Math.ceil(items.length / 3));
      let bottom = bandY + topPad + rows * REL_GRID_H;
      if (foldSess && open && open.has(foldSess.id)) {
        placeCompactGrid(localPos, sessSplit.minor, 3, bottom, 91, 0);
        bottom += Math.ceil(sessSplit.minor.length / 3) * REL_GRID_H;
      }
      bandY = bottom + REL_BAND_GAP;
    }

    // 5) 聚合时用实例标题；单实例不再放主干标题卡（方向由图例说明）
    if (cluster.header) {
      localPos.set(cluster.header.id, { x: 0, y: trunkMinY - REL_HEADER_GAP, w: 240, h: 64, depth: 78, row: 0 });
    }

    // 6) 簇内包围盒 → 多实例纵向堆叠（不跨实例连线）
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of localPos.values()) {
      minX = Math.min(minX, p.x - p.w / 2); maxX = Math.max(maxX, p.x + p.w / 2);
      minY = Math.min(minY, p.y - p.h / 2); maxY = Math.max(maxY, p.y + p.h / 2);
    }
    if (!localPos.size) { minX = minY = maxX = maxY = 0; }
    const shiftY = cursorTop - minY;
    for (const [id, p] of localPos) pos.set(id, { ...p, y: p.y + shiftY });
    cursorTop += (maxY - minY) + 96;

    // 7) 关系边路径：相邻层横向 S 曲线；跨层走中间列的卡片间隙，短且不压卡
    const incoming = new Map();
    const outgoing = new Map();
    for (const e of edges) {
      if (!localPos.has(e.from) || !localPos.has(e.to)) continue;
      if (!incoming.has(e.to)) incoming.set(e.to, []);
      incoming.get(e.to).push(e);
      if (!outgoing.has(e.from)) outgoing.set(e.from, []);
      outgoing.get(e.from).push(e);
    }
    for (const arr of incoming.values()) arr.sort((a, b) => (pos.get(a.from).y - pos.get(b.from).y));
    for (const arr of outgoing.values()) arr.sort((a, b) => (pos.get(a.to).y - pos.get(b.to).y));
    const inOff = new Map();
    const outOff = new Map();
    const spreadOf = (p, n) => Math.min(15, (p.h - 26) / Math.max(1, n - 1));
    for (const [to, arr] of incoming) {
      const p = pos.get(to);
      const step = spreadOf(p, arr.length);
      arr.forEach((e, i) => inOff.set(e.from + '\u0000' + to, (i - (arr.length - 1) / 2) * step));
    }
    for (const [from, arr] of outgoing) {
      const p = pos.get(from);
      const step = spreadOf(p, arr.length);
      arr.forEach((e, i) => outOff.set(from + '\u0000' + e.to, (i - (arr.length - 1) / 2) * step));
    }
    const pickGapY = (fromLayer, toLayer, preferred) => {
      const lo = Math.min(fromLayer, toLayer);
      const hi = Math.max(fromLayer, toLayer);
      const intervals = [];
      for (const n of trunk) {
        const li = layers.get(n.id);
        if (li <= lo || li >= hi) continue;
        const p = pos.get(n.id);
        if (!p) continue;
        intervals.push([p.y - p.h / 2 - 7, p.y + p.h / 2 + 7]);
      }
      if (!intervals.length) return preferred;
      intervals.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const iv of intervals) {
        const last = merged[merged.length - 1];
        if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
        else merged.push([iv[0], iv[1]]);
      }
      const gaps = [];
      let cursor = trunkMinY - 24;
      for (const iv of merged) {
        if (iv[0] > cursor) gaps.push([cursor, iv[0]]);
        cursor = Math.max(cursor, iv[1]);
      }
      gaps.push([cursor, trunkMaxY + 24]);
      let best = preferred;
      let bestD = Infinity;
      for (const g of gaps) {
        const mid = (g[0] + g[1]) / 2;
        const d = Math.abs(mid - preferred);
        if (d < bestD) { bestD = d; best = mid; }
      }
      return best;
    };
    let longIdx = 0;
    for (const e of edges) {
      const s = pos.get(e.from);
      const t = pos.get(e.to);
      if (!s || !t) continue;
      const sy = s.y + (outOff.get(e.from + '\u0000' + e.to) || 0);
      const ty = t.y + (inOff.get(e.from + '\u0000' + e.to) || 0);
      const diff = Math.abs((t.depth || 0) - (s.depth || 0));
      let path;
      if (diff <= 1) {
        const sx = s.x + s.w / 2;
        const tx = t.x - t.w / 2;
        const c = Math.max(14, (tx - sx) * 0.5);
        path = `M ${sx} ${sy} C ${sx + c} ${sy} ${tx - c} ${ty} ${tx} ${ty}`;
      } else {
        const sx = s.x + s.w / 2;
        const tx = t.x - t.w / 2;
        const x1 = sx + 14;
        const x2 = tx - 14;
        const gapY = pickGapY(s.depth || 0, t.depth || 0, (sy + ty) / 2 + longIdx * 8);
        longIdx += 1;
        path = `M ${sx} ${sy} L ${x1} ${sy} L ${x1} ${gapY} L ${x2} ${gapY} L ${x2} ${ty} L ${tx} ${ty}`;
      }
      outRel.push({ from: e.from, to: e.to, kind: e.kind, path });
    }

    // 8) 输出节点（真实节点 + 合成段标题）
    for (const [id, p] of localPos) {
      if (p.label) {
        outNodes.push({ id, type: 'label', x: Math.round(p.x * 100) / 100, y: Math.round((p.y + shiftY) * 100) / 100, w: p.w, h: p.h, depth: p.depth, row: 0, parentId: p.labelParentId || null, labelText: p.labelText, labelAnchor: p.labelAnchor });
        continue;
      }
      const meta = byId.get(id) || localSynth.get(id) || { id, type: 'task', title: id };
      const synth = localSynth.get(id);
      const pid = (cluster.header && id !== cluster.header.id)
        ? cluster.header.id
        : ((meta && meta.parentId != null) ? meta.parentId : null);
      outNodes.push({
        id, x: Math.round(p.x * 100) / 100, y: Math.round((p.y + shiftY) * 100) / 100,
        w: p.w, h: p.h, depth: p.depth, row: p.row || 0,
        parentId: pid,
        type: (meta && meta.type) || 'task',
        compact: Boolean(p.compact),
        ...(synth ? { meta: synth } : {}),
      });
    }
    globalMinX = Math.min(globalMinX, minX); globalMaxX = Math.max(globalMaxX, maxX);
    globalMinY = Math.min(globalMinY, minY + shiftY); globalMaxY = Math.max(globalMaxY, maxY + shiftY);
  }

  // 8) 概览跨实例边：只保留少量“实例对”汇总边，逐条直接画，不再走左侧线槽。
  //    点开实例后由因果链/全展开重排接管，概览不再逐节点拉 spaghetti。
  const crossEdges = Array.isArray(treeData && treeData.crossEdges) ? treeData.crossEdges : [];
  if (crossEdges.length) {
    const headers = [...pos.entries()]
      .filter(([id]) => id.startsWith('agg:') && id !== 'agg:root')
      .map(([id, p]) => ({ id, instance: id.slice(4), x: p.x, y: p.y, w: p.w, h: p.h }))
      .sort((a, b) => a.y - b.y);
    const pairCount = new Map();
    const pairBasis = new Map();
    for (const ce of crossEdges) {
      if (ce.causal === false || ce.causalOnly) continue;
      const a = ce.fromInstance, b = ce.toInstance;
      if (!a || !b || a === b) continue;
      const key = [a, b].sort().join('|');
      pairCount.set(key, (pairCount.get(key) || 0) + 1);
      if (!pairBasis.has(key)) pairBasis.set(key, ce.basis);
    }
    let idx = 0;
    for (const [key, count] of pairCount) {
      const [ia, ib] = key.split('|');
      const sh = headers.find((h) => h.instance === ia);
      const th = headers.find((h) => h.instance === ib);
      if (!sh || !th) continue;
      const a = sh.y <= th.y ? sh : th;
      const b = sh.y <= th.y ? th : sh;
      const down = b.y > a.y;
      const sy = down ? a.y + a.h / 2 : a.y - a.h / 2;
      const ty = down ? b.y - b.h / 2 : b.y + b.h / 2;
      const xoff = (idx % 3) * 16;
      idx += 1;
      const ax = a.x + xoff;
      const bx = b.x - xoff;
      const path = `M ${ax} ${sy} C ${ax} ${sy + (down ? 22 : -22)} ${bx} ${ty - (down ? 22 : -22)} ${bx} ${ty}`;
      outRel.push({ from: a.id, to: b.id, kind: 'cross', path, crossBasis: pairBasis.get(key), crossCount: count });
    }
  }

  if (!outNodes.length) { globalMinX = globalMinY = globalMaxX = globalMaxY = 0; }
  outNodes.sort((a, b) => a.depth - b.depth || a.x - b.x);
  return {
    nodes: outNodes,
    links: [],
    relationLinks: outRel,
    extent: { minX: globalMinX, minY: globalMinY, maxX: globalMaxX, maxY: globalMaxY, w: globalMaxX - globalMinX, h: globalMaxY - globalMinY },
    layered: true,
  };
}

// ---------------------------------------------------------------------------
// buildCausalLayout：因果链 / 因果全景布局。
// Sugiyama 风格：最长路径分层 → 前驱重心排序 → 坐标 → 逐条正交 elbow。
// 不再使用任何左线槽/bundling：每条边单独一条正交路径。
// ---------------------------------------------------------------------------
const CAUSAL_COL_W = 250;
const CAUSAL_ROW_H = 92;

export function buildCausalLayout(treeData) {
  const raw = Array.isArray(treeData && treeData.causalNodes) ? treeData.causalNodes : ((treeData && treeData.nodes) || []);
  const nodes = raw.filter((n) => n && n.id != null);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edgesAll = Array.isArray(treeData && treeData.causalEdges) ? treeData.causalEdges : [];
  const edges = [];
  const seen = new Set();
  for (const e of edgesAll) {
    if (!e || !byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
    const key = e.from + '|' + e.to + '|' + e.kind;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(e);
  }
  const degree = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) || 0) + 1);
    degree.set(e.to, (degree.get(e.to) || 0) + 1);
  }
  const full = treeData && treeData.layoutMode === 'causal-full';
  const main = nodes.filter((n) => !full || degree.get(n.id) > 0);
  const isolated = full ? nodes.filter((n) => !degree.get(n.id)) : [];

  const preds = new Map(main.map((n) => [n.id, []]));
  for (const e of edges) {
    if (preds.has(e.to) && preds.has(e.from)) preds.get(e.to).push(e.from);
  }
  const layers = new Map();
  const calc = (id, stack) => {
    if (layers.has(id)) return layers.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    let max = -1;
    for (const p of preds.get(id) || []) if (preds.has(p)) max = Math.max(max, calc(p, stack));
    stack.delete(id);
    const v = max + 1;
    layers.set(id, v);
    return v;
  };
  for (const n of main) calc(n.id, new Set());
  const maxLayer = Math.max(0, ...Array.from(layers.values()));
  const layerNodes = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of main) layerNodes[layers.get(n.id)].push(n);
  const causalOrder = (a, b) => String(a.instance || '').localeCompare(String(b.instance || ''), 'zh')
    || kindRank(a.kind) - kindRank(b.kind) || orderRank(a) - orderRank(b)
    || String(a.title || a.id).localeCompare(String(b.title || b.id), 'zh');
  for (const arr of layerNodes) arr.sort(causalOrder);
  for (let sweep = 0; sweep < 4; sweep += 1) {
    const idx = new Map();
    for (const arr of layerNodes) arr.forEach((n, i) => idx.set(n.id, arr.length > 1 ? i / (arr.length - 1) : 0.5));
    const seq = layerNodes.map((_, i) => i);
    if (sweep % 2 === 1) seq.reverse();
    for (const li of seq) {
      if (li === 0) continue;
      const arr = layerNodes[li];
      const bary = new Map();
      for (const n of arr) {
        const ps = (preds.get(n.id) || []).filter((id) => idx.has(id));
        bary.set(n.id, ps.length ? ps.reduce((s, id) => s + idx.get(id), 0) / ps.length : 0.5);
      }
      arr.sort((a, b) => (bary.get(a.id) - bary.get(b.id)) || causalOrder(a, b));
    }
  }

  const pos = new Map();
  const totalW = Math.max(1, layerNodes.length) * CAUSAL_COL_W;
  for (let li = 0; li < layerNodes.length; li += 1) {
    const arr = layerNodes[li];
    if (!arr.length) continue;
    const x = -totalW / 2 + CAUSAL_COL_W / 2 + li * CAUSAL_COL_W;
    const y0 = -((arr.length - 1) / 2) * CAUSAL_ROW_H;
    arr.forEach((n, i) => {
      const s = sizeOf(n);
      const w = n.type === 'artifact' ? 150 : s.w;
      const h = n.type === 'artifact' ? 40 : s.h;
      pos.set(n.id, { x, y: y0 + i * CAUSAL_ROW_H, w, h, depth: li, row: 0 });
    });
  }
  let isoTop = 0;
  if (isolated.length) {
    isoTop = (maxLayer + 1) * CAUSAL_ROW_H + 110;
    const cols = 6;
    const width = Math.min(cols, isolated.length) * 190;
    isolated.sort(causalOrder);
    isolated.forEach((n, i) => {
      const row = Math.floor(i / cols);
      const col = i % cols;
      pos.set(n.id, { x: -width / 2 + 95 + col * 190, y: isoTop + row * 58, w: 150, h: 40, depth: 90 + row, row, compact: true });
    });
  }

  const incoming = new Map();
  const outgoing = new Map();
  for (const e of edges) {
    if (!incoming.has(e.to)) incoming.set(e.to, []);
    incoming.get(e.to).push(e);
    if (!outgoing.has(e.from)) outgoing.set(e.from, []);
    outgoing.get(e.from).push(e);
  }
  for (const arr of incoming.values()) arr.sort((a, b) => (pos.get(a.from).y - pos.get(b.from).y));
  for (const arr of outgoing.values()) arr.sort((a, b) => (pos.get(a.to).y - pos.get(b.to).y));
  const inOff = new Map();
  const outOff = new Map();
  const spreadOf = (p, n) => Math.min(16, (p.h - 24) / Math.max(1, n - 1));
  for (const [to, arr] of incoming) {
    const p = pos.get(to);
    const step = spreadOf(p, arr.length);
    arr.forEach((e, i) => inOff.set(e.from + '\u0000' + to, (i - (arr.length - 1) / 2) * step));
  }
  for (const [from, arr] of outgoing) {
    const p = pos.get(from);
    const step = spreadOf(p, arr.length);
    arr.forEach((e, i) => outOff.set(from + '\u0000' + e.to, (i - (arr.length - 1) / 2) * step));
  }
  const pickTrackY = (fromLayer, toLayer, preferred) => {
    const intervals = [];
    for (const n of main) {
      const li = layers.get(n.id);
      if (li <= fromLayer || li >= toLayer) continue;
      const p = pos.get(n.id);
      if (!p) continue;
      intervals.push([p.y - p.h / 2 - 7, p.y + p.h / 2 + 7]);
    }
    if (!intervals.length) return preferred;
    intervals.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const iv of intervals) {
      const last = merged[merged.length - 1];
      if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
      else merged.push([iv[0], iv[1]]);
    }
    const gaps = [[merged[0][0] - 40, merged[0][0]]];
    for (let i = 1; i < merged.length; i += 1) gaps.push([merged[i - 1][1], merged[i][0]]);
    gaps.push([merged[merged.length - 1][1], merged[merged.length - 1][1] + 40]);
    let best = preferred;
    let bestD = Infinity;
    for (const g of gaps) {
      const mid = (g[0] + g[1]) / 2;
      const d = Math.abs(mid - preferred);
      if (d < bestD) { bestD = d; best = mid; }
    }
    return best;
  };
  const outRel = [];
  let longIdx = 0;
  for (const e of edges) {
    const s = pos.get(e.from);
    const t = pos.get(e.to);
    if (!s || !t) continue;
    const sy = s.y + (outOff.get(e.from + '\u0000' + e.to) || 0);
    const ty = t.y + (inOff.get(e.from + '\u0000' + e.to) || 0);
    const sx = s.x + s.w / 2;
    const tx = t.x - t.w / 2;
    const fromLayer = layers.get(e.from) ?? 0;
    const toLayer = layers.get(e.to) ?? 0;
    const diff = Math.abs(toLayer - fromLayer);
    let path;
    if (diff <= 1) {
      const mid = (sx + tx) / 2;
      path = `M ${sx} ${sy} L ${mid} ${sy} L ${mid} ${ty} L ${tx} ${ty}`;
    } else {
      const lane = longIdx % 4;
      const x1 = sx + 14 + lane * 6;
      const x2 = tx - 14 - lane * 6;
      const trackY = pickTrackY(Math.min(fromLayer, toLayer), Math.max(fromLayer, toLayer), (sy + ty) / 2 + (longIdx % 5) * 6);
      longIdx += 1;
      path = `M ${sx} ${sy} L ${x1} ${sy} L ${x1} ${trackY} L ${x2} ${trackY} L ${x2} ${ty} L ${tx} ${ty}`;
    }
    outRel.push({ from: e.from, to: e.to, kind: e.kind, path, crossBasis: e.basis || '', bidirectional: Boolean(e.bidirectional) });
  }

  const outNodes = [];
  for (const [id, p] of pos) {
    const meta = byId.get(id);
    outNodes.push({
      id, x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100,
      w: p.w, h: p.h, depth: p.depth, row: p.row || 0, parentId: null,
      type: (meta && meta.type) || 'task', compact: Boolean(p.compact),
    });
  }
  if (isolated.length) {
    outNodes.push({ id: 'label:causal:isolated', type: 'label', x: 0, y: isoTop - 44, w: 360, h: 20, depth: 89, row: 0, parentId: null, labelText: '无因果边（独立项目）', labelAnchor: 'middle' });
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of outNodes) {
    minX = Math.min(minX, n.x - n.w / 2); maxX = Math.max(maxX, n.x + n.w / 2);
    minY = Math.min(minY, n.y - n.h / 2); maxY = Math.max(maxY, n.y + n.h / 2);
  }
  if (!outNodes.length) { minX = minY = maxX = maxY = 0; }
  outNodes.sort((a, b) => a.depth - b.depth || a.x - b.x);
  return {
    nodes: outNodes,
    links: [],
    relationLinks: outRel,
    extent: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY },
    causal: true,
  };
}

// ---------------------------------------------------------------------------
// 浏览器渲染
// ---------------------------------------------------------------------------
const states = new WeakMap();
const SVGNS = SVG_NS;

function svg(tag, attrs) {
  const el = document.createElementNS(SVGNS, tag);
  if (attrs) for (const k of Object.keys(attrs)) el.setAttribute(k, attrs[k]);
  return el;
}
function div(cls, text) {
  const el = document.createElement('div');
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

const GROWTH_VIEW_KEY = 'agent-link-tree-growth-view-v1';
function loadGrowthView() {
  try {
    const raw = JSON.parse(localStorage.getItem(GROWTH_VIEW_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    const view = raw.view || {};
    const offsets = new Map();
    for (const [id, v] of Object.entries(raw.offsets || {})) {
      if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) offsets.set(id, { x: clamp(v.x, -5000, 5000), y: clamp(v.y, -5000, 5000) });
    }
    return {
      treeKey: String(raw.treeKey || ''),
      offsets,
      view: Number.isFinite(view.k) && Number.isFinite(view.tx) && Number.isFinite(view.ty)
        ? { k: clamp(view.k, MIN_K, MAX_K), tx: view.tx, ty: view.ty } : null,
    };
  } catch { return null; }
}
function saveGrowthView(st) {
  if (!st || st.treeData?.layoutMode !== 'growth') return;
  try {
    const offsets = {};
    for (const [id, v] of st.growthOffsets || []) offsets[id] = { x: Math.round(v.x * 100) / 100, y: Math.round(v.y * 100) / 100 };
    localStorage.setItem(GROWTH_VIEW_KEY, JSON.stringify({ treeKey: growthViewKey(st.treeData), offsets, view: st.view }));
  } catch { /* localStorage 不可用时只保留本次视图 */ }
}
function loadFreeLayout() {
  try {
    const raw = JSON.parse(localStorage.getItem(FREE_VIEW_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    const offsets = new Map();
    for (const [id, v] of Object.entries(raw.offsets || {})) {
      if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) offsets.set(id, { x: clamp(v.x, -5000, 5000), y: clamp(v.y, -5000, 5000) });
    }
    return { treeKey: String(raw.treeKey || ''), offsets };
  } catch { return null; }
}
function saveFreeLayout(st) {
  if (!st || st.treeData?.layoutMode !== 'growth') return;
  try {
    const offsets = {};
    for (const [id, v] of st.freeOffsets || []) offsets[id] = { x: Math.round(v.x * 100) / 100, y: Math.round(v.y * 100) / 100 };
    localStorage.setItem(FREE_VIEW_KEY, JSON.stringify({ treeKey: growthViewKey(st.treeData), offsets }));
  } catch { /* localStorage 不可用时只保留本次视图 */ }
}
function growthStatusColor(meta) {
  if (meta && meta.type === 'root') return '#43d69b';
  if (meta && meta.type === 'stump') return '#7c8794';
  if (meta && meta.type === 'decision') return '#b39ddb';
  if (meta && meta.type === 'deliverable') return '#e6b566';
  if (meta && meta.status === 'running') return '#58a6ff';
  if (meta && meta.status === 'blocked') return '#d29922';
  if (meta && meta.status === 'done') return '#3fb950';
  if (meta && meta.status === 'pending') return '#bc8cff';
  return TYPE_FILL[meta && meta.type] || '#6aa9ff';
}
function materialText(meta) {
  const hash = String(meta && (meta.materialHash || meta.sha256) || '').replace(/^sha256:/, '');
  if (!hash) return '材质：未取到';
  const source = meta && meta.materialSource === 'fnv-fallback' ? 'fnv' : (meta && meta.materialSource === 'git' ? 'git' : 'sha');
  return '材质 ' + source + '·' + hash.slice(0, 10);
}
function growthSubText(meta, bits, n) {
  if (meta.type === 'group') {
    if (n && n.projectLayer) {
      if (meta.treeUnavailable) return meta.summary || '项目树不可读';
      const c = meta.counts || {};
      const text = (c.treeProjects || 0) + '/' + (c.projects || 0) + ' 项目';
      const contribution = meta.contributions && meta.contributions.nodes > 0
        ? ' · 贡献 ' + meta.contributions.nodes + '/' + meta.contributions.projects
        : '';
      return text + contribution + (c.sessions == null ? ' · 会话索引未提供' : ' · ' + c.sessions + ' 会话');
    }
    return bits.join(' · ');
  }
  if (meta.type === 'decision') {
    const date = String(meta.at || meta.createdAt || meta.updatedAt || '').slice(0, 10);
    const abandoned = Array.isArray(meta.abandoned) ? meta.abandoned.filter(Boolean) : [];
    return [date, abandoned.length ? '放弃：' + truncate(abandoned.join('、'), 16) : null].filter(Boolean).join(' · ') || '决策';
  }
  if (meta.type === 'stump') return truncate(meta.retiredReason || '已剪枝，保留灰桩', 22);
  if (meta.type === 'deliverable') return String(meta.at || meta.updatedAt || meta.createdAt || '交付件').slice(0, 10);
  if (meta.type === 'fold') return bits.slice(0, 1).join(' · ') || '折计';
  const status = STATUS_LABEL[meta.status] || meta.statusLabel || meta.status;
  const owner = meta.assignee || meta.owner;
  return [owner, status].filter(Boolean).join(' · ') || bits.slice(0, 1).join(' · ');
}
function paintGrowth(g, n, meta) {
  const chips = g.querySelector('.tt-chips');
  if (chips) chips.remove();
  const title = g.querySelector('.tt-title');
  const sub = g.querySelector('.tt-sub');
  if (title) title.setAttribute('y', n.h >= 64 ? '-14' : '-8');
  if (sub) sub.setAttribute('y', n.h >= 64 ? '2' : '5');
  let stop = g.querySelector('.tt-stop');
  if (meta.blocker && n.h >= 64) {
    if (!stop) { stop = svg('text', { class: 'tt-stop', x: -n.w / 2 + 14, y: '17' }); g.appendChild(stop); }
    stop.setAttribute('x', String(-n.w / 2 + 14));
    stop.textContent = '停点：' + truncate(String(meta.blocker), 22);
  } else if (stop) stop.remove();
  let material = g.querySelector('.tt-material');
  if (n.projectLayer) {
    if (material) material.remove();
  } else {
    if (!material) { material = svg('text', { class: 'tt-material', x: -n.w / 2 + 14 }); g.appendChild(material); }
    material.setAttribute('y', String(n.h / 2 - 6));
    material.textContent = materialText(meta);
  }
  let tip = g.querySelector('.tt-growth-tip');
  if (n.growthTip && !n.projectLayer) {
    if (!tip) {
      tip = svg('circle', { class: 'tt-growth-tip', cx: 0, cy: -n.h / 2 - 6, r: 4 });
      const title = svg('title');
      title.textContent = '叶端生长点';
      tip.appendChild(title);
      g.appendChild(tip);
    }
    tip.style.fill = growthStatusColor(meta);
  } else if (tip) tip.remove();
  const bar = g.querySelector('.tt-bar');
  if (bar) bar.style.fill = growthStatusColor(meta);
}

function mount(container) {
  container.replaceChildren();
  const root = svg('svg', { class: 'tt-svg', role: 'img', 'aria-label': '项目科技树' });
  const viewport = svg('g', { class: 'tt-viewport' });
  const ringLayer = svg('g', { class: 'tt-rings', 'aria-hidden': 'true' });
  const linkLayer = svg('g', { class: 'tt-links' });
  const relLayer = svg('g', { class: 'tt-rel-links' });
  const nodeLayer = svg('g', { class: 'tt-nodes' });
  const branchLayer = svg('g', { class: 'tt-branch-layer' });
  const defs = svg('defs');
  const marker = svg('marker', { id: 'tt-arrow', markerWidth: 7, markerHeight: 7, refX: 3.5, refY: 3.5, orient: 'auto' });
  const arrow = svg('path', { d: 'M 1 6 L 3.5 1 L 6 6', fill: 'none', stroke: '#5fbfa2', 'stroke-width': 1.2, 'stroke-linecap': 'round' });
  marker.appendChild(arrow);
  defs.appendChild(marker);
  const relArrows = [
    ['tt-arrow-dep', '#43d69b'],
    ['tt-arrow-inh', '#b39ddb'],
    ['tt-arrow-sup', '#7c8794'],
    ['tt-arrow-ext', '#e6b566'],
    ['tt-arrow-cross', '#d98cff'],
    ['tt-arrow-art', '#8fb8ff'],
  ];
  for (const [id, color] of relArrows) {
    const m = svg('marker', { id, markerWidth: 8, markerHeight: 8, refX: 6.4, refY: 4, orient: 'auto' });
    const p = svg('path', { d: 'M 1 1 L 6.4 4 L 1 7', fill: 'none', stroke: color, 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    m.appendChild(p);
    defs.appendChild(m);
  }
  const crossDot = svg('marker', { id: 'tt-cross-dot', markerWidth: 8, markerHeight: 8, refX: 4, refY: 4, orient: 'auto' });
  crossDot.appendChild(svg('circle', { cx: 4, cy: 4, r: 2.2, fill: '#d98cff' }));
  defs.appendChild(crossDot);
  root.appendChild(defs);
  viewport.appendChild(ringLayer);
  viewport.appendChild(linkLayer);
  viewport.appendChild(relLayer);
  viewport.appendChild(nodeLayer);
  viewport.appendChild(branchLayer);
  root.appendChild(viewport);

  const legend = div('tt-legend');
  const legendItems = new Map();
  const legendItem = (kind, lineCls, text) => {
    const it = div('tt-lg');
    it.dataset.kind = kind;
    it.appendChild(div('tt-lg-line ' + lineCls));
    const lab = div('tt-lg-label', text);
    it.appendChild(lab);
    legend.appendChild(it);
    legendItems.set(kind, { item: it, label: lab, text });
  };
  legendItem('dep', 'dep', '实线=依赖');
  legendItem('inh', 'inh', '虚线=并入/继承');
  legendItem('sup', 'sup', '灰线=退役/取代');
  legendItem('ext', 'ext', '琥珀=外援');
  legendItem('cross', 'cross', '紫线=跨实例同项目');
  legendItem('artifact', 'art', '蓝点线=素材/脚本');
  legend.appendChild(div('tt-lg-dir', '方向：左→右（前置→后继）'));

  const search = div('tt-search');
  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'tt-search-input';
  input.placeholder = '搜项目 / 任务 / 记录…';
  input.setAttribute('aria-label', '搜索树节点');
  const count = div('tt-search-count', '');
  search.appendChild(input);
  search.appendChild(count);

  const controls = div('tt-controls');
  const fit = document.createElement('button');
  fit.type = 'button';
  fit.className = 'tt-btn';
  fit.textContent = '适应窗口';
  const zoomOut = document.createElement('button');
  zoomOut.type = 'button';
  zoomOut.className = 'tt-btn';
  zoomOut.textContent = '−';
  zoomOut.title = '缩小';
  const zoomIn = document.createElement('button');
  zoomIn.type = 'button';
  zoomIn.className = 'tt-btn';
  zoomIn.textContent = '+';
  zoomIn.title = '放大';
  const zoom = div('tt-zoom', '100%');
  controls.appendChild(zoomOut);
  controls.appendChild(zoom);
  controls.appendChild(zoomIn);
  controls.appendChild(fit);
  const resetLayout = document.createElement('button');
  resetLayout.type = 'button';
  resetLayout.className = 'tt-btn tt-reset-layout';
  resetLayout.textContent = '重置布局';
  resetLayout.title = '清空独立支线与自由拖拽位置';
  controls.appendChild(resetLayout);

  const navBar = document.createElement('nav');
  navBar.className = 'tt-nav';
  navBar.setAttribute('aria-label', '科技树路径');
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'tt-btn tt-nav-back';
  back.textContent = '← 返回';
  back.disabled = true;
  const crumbs = document.createElement('ol');
  crumbs.className = 'tt-crumbs';
  navBar.appendChild(back);
  navBar.appendChild(crumbs);

  const minimap = div('tt-minimap');
  minimap.setAttribute('aria-hidden', 'true');
  const miniSvg = svg('svg', { viewBox: '0 0 190 128', preserveAspectRatio: 'none' });
  const miniWorld = svg('g', { class: 'tt-mini-world' });
  const miniView = svg('rect', { class: 'tt-mini-view', x: 0, y: 0, width: 10, height: 10, rx: 2 });
  miniSvg.appendChild(miniWorld);
  miniSvg.appendChild(miniView);
  minimap.appendChild(miniSvg);

  container.appendChild(root);
  container.appendChild(search);
  container.appendChild(navBar);
  container.appendChild(controls);
  container.appendChild(legend);
  container.appendChild(minimap);

  const st = {
    container, root, viewport, ringLayer, linkLayer, relLayer, nodeLayer, branchLayer, legend, legendItems,
    searchInput: input, searchCount: count, fitBtn: fit, zoomLabel: zoom,
    searchBox: search, controlsBox: controls, zoomOutBtn: zoomOut, zoomInBtn: zoomIn, resetLayoutBtn: resetLayout,
    navBar, navBackBtn: back, navCrumbs: crumbs, minimap, miniSvg, miniWorld, miniView, miniTransform: null,
    nodes: new Map(), labels: new Map(), links: new Map(), relLinks: new Map(), rings: new Map(), branchEls: null,
    layout: { nodes: [], links: [], relationLinks: [], extent: {} },
    layoutById: new Map(), info: new Map(), allNodes: [], nodeKids: new Map(),
    expanded: new Set(), selectedId: null, appSelected: undefined, matches: new Set(),
    query: '', treeData: null, opts: {},
    view: { k: 1, tx: 0, ty: 0 }, viewTarget: null,
    raf: null, viewRaf: null, panRaf: null,
    pointers: new Map(), pointer: null, pinch: null, panned: false, suppress: false,
    hoverId: null, ro: null, fitted: false, focusId: null, userZoomed: false,
    pos: new Map(), treeKey: null, growthKey: null, growthOffsets: new Map(), growthSaved: loadGrowthView(),
    freeOffsets: new Map(), freeSaved: loadFreeLayout(), freeDrag: null, navStack: [],
    branchRootId: null, growthDrag: null, growthClickGuard: null,
  };
  states.set(container, st);
  bind(st);
  return st;
}

// 图例诚实性：只有当前视图里真的画了这类关系才亮着，否则置灰并在文案后标「本视图无」。
const LEGEND_CLASS_PROBES = [
  ['artifact', 'artifact'], ['art', 'artifact'],
  ['sup', 'sup'], ['inh', 'inh'], ['dep', 'dep'], ['ext', 'ext'], ['cross', 'cross'],
];
const LEGEND_TEXT_PROBES = [
  [['素材', '脚本'], 'artifact'], [['退役', '取代'], 'sup'], [['并入', '继承'], 'inh'],
  [['外援'], 'ext'], [['跨实例'], 'cross'], [['依赖'], 'dep'],
];
function presentRelationKinds(st, layout) {
  const present = new Set();
  for (const l of (layout.relationLinks || [])) {
    if (l && l.kind) present.add(l.kind === 'art' ? 'artifact' : l.kind);
  }
  const seen = new Set();
  for (const n of layout.nodes) {
    if (!n || seen.has(n.id)) continue;
    seen.add(n.id);
    const meta = st.info.get(n.id) || n.meta || null;
    if (meta && meta.origin && meta.origin.kind === 'external') present.add('ext');
    // 折计卡本身默认不铺成员，但它存在就说明本视图里有这类东西，图例不能报「本视图无」。
    if (/__rel_hdr_foldext/.test(n.id)) present.add('ext');
  }
  return present;
}

function legendKindOf(it) {
  const kind = it.getAttribute('data-kind');
  if (kind) return kind;
  const line = it.querySelector('.tt-lg-line');
  const cls = line ? String(line.getAttribute('class') || '') : '';
  for (const [k, probes] of LEGEND_CLASS_PROBES) if (cls.includes(k)) return probes;
  const text = (it.querySelector('.tt-lg-label') || it).textContent || '';
  for (const [kws, probes] of LEGEND_TEXT_PROBES) if (kws.some((k) => text.includes(k))) return probes;
  return null;
}

function foreignLegendHosts(st) {
  const hosts = [];
  let el = st.container;
  for (let i = 0; el && i < 3; i += 1) {
    if (typeof el.querySelectorAll === 'function') {
      for (const lg of el.querySelectorAll('.tt-legend')) if (lg !== st.legend) hosts.push(lg);
    }
    el = el.parentElement;
  }
  return hosts;
}

function syncLegend(st, layout) {
  if (!st.legendItems && !st.container) return;
  const present = presentRelationKinds(st, layout);
  if (st.legendItems) {
    for (const [kind, rec] of st.legendItems) {
      const has = present.has(kind);
      rec.label.textContent = has ? rec.text : rec.text + '（本视图无）';
      rec.item.style.opacity = has ? '1' : '0.4';
      rec.item.title = has ? '本视图有此关系的连线' : '本视图的数据里没有这类关系，所以图上不画这种线';
    }
  }
  // 宿主页面自己另画的图例（例如客户端聚合视图）：同一条诚实性规则，按文案里的冒号拆标签与说明。
  for (const host of foreignLegendHosts(st)) {
    for (const it of host.querySelectorAll('.tt-lg')) {
      const kind = legendKindOf(it);
      if (!kind) continue;
      const lab = it.querySelector('.tt-lg-label') || it;
      if (!lab.dataset.baseText) {
        const raw = (lab.textContent || '').trim();
        const i = raw.indexOf('：');
        lab.dataset.baseText = i > 0 ? raw.slice(0, i) : raw;
        lab.dataset.suffix = i > 0 ? raw.slice(i) : '';
      }
      const has = present.has(kind);
      const mark = has ? '' : '（本视图无）';
      lab.textContent = lab.dataset.baseText + mark + lab.dataset.suffix;
      it.style.opacity = has ? '1' : '0.4';
    }
  }
}

function growthViewKey(treeData) {
  return String((treeData && (treeData.growthViewId || treeData.viewId || treeData.instance)) || 'aggregate');
}

function activeGrowthOffsets(st) {
  const id = st.branchRootId;
  const offset = st.growthOffsets.get(id);
  return id != null && offset ? new Map([[id, offset]]) : new Map();
}

function isMapNavigation(st) {
  return Boolean(st && st.treeData && st.treeData.layoutMode === 'growth' && st.treeData.projectLayer === true && st.treeData.mapNavigation === true);
}

function currentNavId(st) {
  return st.navStack.length ? st.navStack[st.navStack.length - 1].id : null;
}

function syncNavigation(st) {
  const enabled = isMapNavigation(st);
  st.navBar.hidden = !enabled;
  st.minimap.hidden = !enabled;
  st.resetLayoutBtn.hidden = st.treeData?.layoutMode !== 'growth';
  if (!enabled) return;
  st.navBackBtn.disabled = st.navStack.length === 0;
  st.navCrumbs.replaceChildren();
  const add = (label, index, current) => {
    const li = document.createElement('li');
    li.className = 'tt-crumb' + (current ? ' tt-current' : ' tt-ancestor');
    if (current) {
      const span = document.createElement('span');
      span.textContent = label;
      span.setAttribute('aria-current', 'page');
      li.appendChild(span);
    } else {
      const a = document.createElement('a');
      a.href = '#tree-path';
      a.textContent = label;
      a.dataset.navIndex = String(index);
      li.appendChild(a);
    }
    st.navCrumbs.appendChild(li);
  };
  add('全树', -1, st.navStack.length === 0);
  st.navStack.forEach((entry, i) => {
    const meta = st.info.get(entry.id) || {};
    add(truncate(meta.fullTitle || meta.title || entry.id, 18), i, i === st.navStack.length - 1);
  });
}

function navigateGrowthTo(st, id) {
  if (!isMapNavigation(st) || id == null) return false;
  const node = st.layoutById.get(id) || st.info.get(id);
  if (!node) return false;
  if (node.mapCluster && node.clusterNavigable === false) return false;
  const rendered = st.layoutById.get(id);
  const parent = !rendered && node.parentId != null ? st.layoutById.get(node.parentId) : null;
  const anchor = rendered || parent;
  const existing = st.navStack.findIndex((entry) => entry.id === id);
  if (existing >= 0) st.navStack = st.navStack.slice(0, existing + 1);
  else if (currentNavId(st) !== id) st.navStack.push({ id, anchor: anchor ? { x: anchor.x, y: anchor.y } : { x: 0, y: 0 } });
  st.selectedId = id;
  st.appSelected = id;
  st.focusId = null;
  st.branchRootId = null;
  st.branchTrigger = null;
  st.fitted = true;
  st.viewTarget = null;
  if (st.viewRaf) { cancelAnimationFrame(st.viewRaf); st.viewRaf = null; }
  render(st.container, st.treeData, { ...st.opts, selectedId: id });
  if (typeof st.opts.onNavigate === 'function') { try { st.opts.onNavigate(id, st.navStack.map((entry) => entry.id)); } catch { /* 导航不拖垮详情 */ } }
  return true;
}

function navBack(st) {
  if (!isMapNavigation(st) || !st.navStack.length) return false;
  st.navStack.pop();
  const id = currentNavId(st);
  st.selectedId = id;
  st.appSelected = id;
  st.focusId = null;
  st.branchRootId = null;
  st.branchTrigger = null;
  st.fitted = true;
  st.viewTarget = null;
  if (st.viewRaf) { cancelAnimationFrame(st.viewRaf); st.viewRaf = null; }
  render(st.container, st.treeData, { ...st.opts, selectedId: id });
  if (typeof st.opts.onNavigate === 'function') { try { st.opts.onNavigate(id, st.navStack.map((entry) => entry.id)); } catch { /* ignore */ } }
  return true;
}

function navHome(st) {
  if (!isMapNavigation(st) || !st.navStack.length) return false;
  st.navStack = [];
  st.selectedId = null;
  st.appSelected = null;
  st.focusId = null;
  st.branchRootId = null;
  st.branchTrigger = null;
  st.fitted = true;
  st.viewTarget = null;
  if (st.viewRaf) { cancelAnimationFrame(st.viewRaf); st.viewRaf = null; }
  render(st.container, st.treeData, { ...st.opts, selectedId: null });
  if (typeof st.opts.onNavigate === 'function') { try { st.opts.onNavigate(null, []); } catch { /* ignore */ } }
  return true;
}

function handleGrowthBlank(st) {
  if (isMapNavigation(st) && st.navStack.length) return navBack(st);
  clearGrowthBranch(st);
}

function renderCurrent(st) {
  const container = st.container;
  const treeData = st.treeData;
  const opts = { ...st.opts, selectedId: st.selectedId };
  render(container, treeData, opts);
}

function moveFreeNode(st, id, dx, dy) {
  if (!id || !st.layoutById.has(id)) return;
  const before = st.freeOffsets.get(id) || { x: 0, y: 0 };
  st.freeOffsets.set(id, { x: clamp(before.x + dx, -5000, 5000), y: clamp(before.y + dy, -5000, 5000) });
  st.root.classList.add('tt-growth-sync');
  renderCurrent(st);
  saveFreeLayout(st);
  requestAnimationFrame(() => st.root.classList.remove('tt-growth-sync'));
}

function resetLayout(st) {
  st.growthOffsets = new Map();
  st.freeOffsets = new Map();
  st.growthSaved = null;
  st.freeSaved = null;
  try { localStorage.removeItem(GROWTH_VIEW_KEY); } catch { /* ignore */ }
  try { localStorage.removeItem(FREE_VIEW_KEY); } catch { /* ignore */ }
  st.branchRootId = null;
  st.branchTrigger = null;
  st.root.classList.add('tt-growth-sync');
  renderCurrent(st);
  requestAnimationFrame(() => st.root.classList.remove('tt-growth-sync'));
}

function paintMapCluster(g, n) {
  for (const old of Array.from(g.querySelectorAll('.tt-map-project, .tt-map-fold, .tt-map-hint'))) old.remove();
  const title = g.querySelector('.tt-title');
  const sub = g.querySelector('.tt-sub');
  if (title) title.setAttribute('y', '-56');
  if (sub) sub.setAttribute('y', '-34');
  const projects = Array.isArray(n.clusterProjects) ? n.clusterProjects : [];
  projects.slice(0, 8).forEach((project, i) => {
    const item = svg('g', { class: 'tt-map-project', 'data-project-id': project.id, tabindex: '0', role: 'button', 'aria-label': '聚焦项目：' + project.title });
    const x = -n.w / 2 + 26 + i * 40;
    const dot = svg('circle', { cx: x, cy: 2, r: 5 });
    dot.style.fill = project.retired ? '#7c8794' : (project.status === 'running' ? '#58a6ff' : '#43d69b');
    const label = svg('text', { x, y: 20, 'text-anchor': 'middle' });
    label.textContent = truncate(project.title, 4);
    const tip = svg('title');
    tip.textContent = project.title;
    item.appendChild(dot); item.appendChild(label); item.appendChild(tip);
    g.appendChild(item);
  });
  if (projects.length > 8) {
    const more = svg('text', { class: 'tt-map-hint', x: n.w / 2 - 14, y: 6, 'text-anchor': 'end' });
    more.textContent = '+' + (projects.length - 8);
    g.appendChild(more);
  }
  const folds = Array.isArray(n.clusterFolds) ? n.clusterFolds : [];
  if (folds.length) {
    const line = svg('text', { class: 'tt-map-fold', x: -n.w / 2 + 14, y: 58 });
    line.textContent = '折计：' + folds.map((fold) => fold.title + (fold.count == null ? '' : ' ' + fold.count + ' 条')).join(' · ');
    g.appendChild(line);
  }
  const hint = svg('text', { class: 'tt-map-hint', x: n.w / 2 - 14, y: 78, 'text-anchor': 'end' });
  const sessionOnly = n.clusterNavigable === false;
  hint.textContent = sessionOnly ? '仅看会话清单 →' : '点簇细看 →';
  g.setAttribute('aria-label', (sessionOnly ? '仅查看会话清单：' : '查看实例子树：') + ((n.meta && (n.meta.fullTitle || n.meta.title)) || n.id));
  g.appendChild(hint);
}

function renderMinimap(st) {
  if (!st.miniWorld) return;
  st.miniWorld.replaceChildren();
  const nodes = (st.layout.nodes || []).filter((n) => n.type !== 'label');
  const bounds = nodeBounds(nodes);
  if (!bounds) { st.miniTransform = null; return; }
  const pad = 36;
  const minX = bounds.minX - pad;
  const minY = bounds.minY - pad;
  const maxX = bounds.maxX + pad;
  const maxY = bounds.maxY + pad;
  const scale = Math.min(180 / Math.max(1, maxX - minX), 118 / Math.max(1, maxY - minY));
  const ox = (190 - (maxX - minX) * scale) / 2 - minX * scale;
  const oy = (128 - (maxY - minY) * scale) / 2 - minY * scale;
  st.miniTransform = { scale, ox, oy };
  for (const n of nodes) {
    const r = svg('rect', { x: ox + (n.x - n.w / 2) * scale, y: oy + (n.y - n.h / 2) * scale, width: Math.max(1, n.w * scale), height: Math.max(1, n.h * scale), rx: 1 });
    r.style.fill = n.ancestor ? '#5f6f82' : (n.navFocus ? '#43d69b' : '#31465b');
    st.miniWorld.appendChild(r);
  }
  updateMiniView(st);
}

function updateMiniView(st) {
  if (!st.miniView || !st.miniTransform) return;
  const { scale, ox, oy } = st.miniTransform;
  const x = (-st.view.tx) / st.view.k;
  const y = (-st.view.ty) / st.view.k;
  const w = st.container.clientWidth / st.view.k;
  const h = st.container.clientHeight / st.view.k;
  st.miniView.setAttribute('x', String(ox + x * scale));
  st.miniView.setAttribute('y', String(oy + y * scale));
  st.miniView.setAttribute('width', String(Math.max(3, w * scale)));
  st.miniView.setAttribute('height', String(Math.max(3, h * scale)));
}

function fitGrowthCurrent(st, fitAll = false) {
  const nodes = (st.layout.nodes || []).filter((n) => n.type !== 'label' && (fitAll || !n.ancestor));
  const bounds = nodeBounds(nodes);
  const rect = st.container.getBoundingClientRect();
  const visibleLeft = Math.max(rect.left, 0);
  const visibleTop = Math.max(rect.top, 0);
  const visibleRight = Math.min(rect.right, innerWidth);
  const visibleBottom = Math.min(rect.bottom, innerHeight);
  const w = visibleRight - visibleLeft;
  const h = visibleBottom - visibleTop;
  if (!bounds || w < 40 || h < 40) return;
  const topPad = w < 560 ? 142 : 64;
  const bottomPad = w < 560 ? 112 : 100;
  const availW = Math.max(1, w - 32);
  const availH = Math.max(60, h - topPad - bottomPad);
  const maxK = nodes.length <= 1 ? 1 : MAX_K;
  const k = clamp(Math.min(availW / bounds.bw, availH / bounds.bh), MIN_K, maxK);
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  const target = {
    k,
    tx: visibleLeft - rect.left + availW / 2 - cx * k,
    ty: visibleTop - rect.top + topPad + availH / 2 - cy * k,
  };
  st.viewTarget = target;
  animateView(st, target, 220);
}

function resetGrowthOffsets(st) {
  st.growthOffsets = new Map();
  st.growthSaved = null;
  try { localStorage.removeItem(GROWTH_VIEW_KEY); } catch { /* localStorage 不可用时只复位本次视图 */ }
  if (!st.treeData || st.treeData.layoutMode !== 'growth') return;
  st.root.classList.add('tt-growth-sync');
  render(st.container, st.treeData, { ...st.opts, selectedId: null });
  requestAnimationFrame(() => st.root.classList.remove('tt-growth-sync'));
}

function moveGrowthBranch(st, id, dx, dy) {
  const before = st.growthOffsets.get(id) || { x: 0, y: 0 };
  st.growthOffsets.set(id, { x: clamp(before.x + dx, -5000, 5000), y: clamp(before.y + dy, -5000, 5000) });
  st.root.classList.add('tt-growth-sync');
  render(st.container, st.treeData, { ...st.opts, selectedId: st.selectedId });
  updateBranchFrame(st);
  saveGrowthView(st);
  requestAnimationFrame(() => st.root.classList.remove('tt-growth-sync'));
}

function clearGrowthBranch(st) {
  const trigger = st.branchTrigger;
  st.branchRootId = null;
  st.branchTrigger = null;
  st.selectedId = null;
  st.appSelected = null;
  st.focusId = null;
  if (typeof st.opts.onSelect === 'function') { try { st.opts.onSelect(null); } catch { /* ignore */ } }
  applySelection(st);
  updateBranchFrame(st);
  focusGrowthOverview(st, st.treeData.projectLayer === true);
  if (trigger && trigger.isConnected) { try { trigger.focus({ preventScroll: true }); } catch { /* ignore */ } }
}

function updateBranchFrame(st) {
  if (isMapNavigation(st)) { st.branchLayer.replaceChildren(); st.branchEls = null; return; }
  const id = st.branchRootId;
  const scope = id != null && st.layoutById.has(id) ? subtreeIds(st.layout, id) : new Set();
  const list = (st.layout.nodes || []).filter((n) => scope.has(n.id));
  const bounds = nodeBounds(list);
  if (!bounds) { st.branchLayer.replaceChildren(); st.branchEls = null; return; }
  if (!st.branchEls) {
    const frame = svg('g', { class: 'tt-branch-frame' });
    const box = svg('rect', { class: 'tt-branch-box' });
    const label = svg('text', { class: 'tt-branch-label' });
    const close = svg('g', { class: 'tt-branch-close', tabindex: '0', role: 'button', 'aria-label': '返回完整工作树' });
    close.appendChild(svg('circle', { r: 12 }));
    const closeText = svg('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    closeText.textContent = '×';
    close.appendChild(closeText);
    const handle = svg('g', { class: 'tt-branch-handle', tabindex: '0', role: 'button', 'aria-label': '拖动独立支线；方向键微调' });
    handle.appendChild(svg('rect', { width: 92, height: 24, rx: 12 }));
    const dots = svg('g', { class: 'tt-branch-dots' });
    for (let i = 0; i < 3; i += 1) dots.appendChild(svg('circle', { cx: 10 + i * 5, cy: 8, r: 1.2 }));
    for (let i = 0; i < 3; i += 1) dots.appendChild(svg('circle', { cx: 10 + i * 5, cy: 16, r: 1.2 }));
    handle.appendChild(dots);
    const handleText = svg('text', { x: 32, y: 16, 'dominant-baseline': 'central' });
    handleText.textContent = '拖拽支线';
    handle.appendChild(handleText);
    frame.appendChild(box);
    frame.appendChild(label);
    frame.appendChild(close);
    frame.appendChild(handle);
    st.branchLayer.appendChild(frame);
    st.branchEls = { frame, box, label, close, handle };
    close.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); clearGrowthBranch(st); });
    close.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault(); e.stopPropagation(); clearGrowthBranch(st);
    });
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const branchId = st.branchRootId;
      if (branchId == null) return;
      st.root.classList.add('tt-growth-sync');
      const current = st.growthOffsets.get(branchId) || { x: 0, y: 0 };
      st.growthClickGuard = null;
      st.growthDrag = { id: branchId, pointerId: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, offset: { ...current }, moved: false, handle };
      st.suppress = true;
      try { handle.focus({ preventScroll: true }); handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    handle.addEventListener('lostpointercapture', () => finishGrowthDrag(st));
    handle.addEventListener('keydown', (e) => {
      const step = 15 / Math.max(0.01, st.view.k);
      const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (delta) { e.preventDefault(); e.stopPropagation(); moveGrowthBranch(st, st.branchRootId, delta[0], delta[1]); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); clearGrowthBranch(st); }
    });
  }
  const meta = st.layoutById.get(id).meta || {};
  const x = bounds.minX - 16;
  const y = bounds.minY - 30;
  const w = bounds.bw + 32;
  const h = bounds.bh + 50;
  const attrs = { x, y, width: w, height: h, rx: 18 };
  for (const [key, value] of Object.entries(attrs)) st.branchEls.box.setAttribute(key, String(value));
  st.branchEls.label.setAttribute('x', String(x + 4));
  st.branchEls.label.setAttribute('y', String(y - 8));
  st.branchEls.label.textContent = '独立支线 · ' + truncate(meta.fullTitle || meta.title || id, 24);
  st.branchEls.close.setAttribute('transform', `translate(${x + w - 2} ${y + 2})`);
  st.branchEls.handle.setAttribute('transform', `translate(${x + 4} ${y + h - 12})`);
  st.branchLayer.classList.toggle('tt-unrelated', false);
}

function finishGrowthDrag(st, guardClick = false) {
  const drag = st.growthDrag;
  if (!drag) return;
  st.growthDrag = null;
  st.root.classList.remove('tt-growth-sync');
  try { if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
  if (drag.moved) {
    saveGrowthView(st);
    if (guardClick) st.growthClickGuard = { x: drag.lastX, y: drag.lastY, at: performance.now() };
  }
  try { drag.handle.focus({ preventScroll: true }); } catch { /* ignore */ }
  setTimeout(() => { st.suppress = false; }, 30);
}

function finishFreeDrag(st, guardClick = false) {
  const drag = st.freeDrag;
  if (!drag) return;
  st.freeDrag = null;
  st.root.classList.remove('tt-growth-sync');
  try { if (st.root.hasPointerCapture(drag.pointerId)) st.root.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
  if (drag.moved) {
    saveFreeLayout(st);
    if (guardClick) st.growthClickGuard = { x: drag.lastX, y: drag.lastY, at: performance.now() };
  }
  try { drag.node.focus({ preventScroll: true }); } catch { /* ignore */ }
  setTimeout(() => { st.suppress = false; }, 30);
}

function bind(st) {
  const el = st.root;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const node = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (node && e.ctrlKey && st.treeData?.layoutMode === 'growth') {
      e.preventDefault();
      e.stopPropagation();
      const id = node.getAttribute('data-id');
      if (id == null || !st.layoutById.has(id)) return;
      const current = st.freeOffsets.get(id) || { x: 0, y: 0 };
      st.freeDrag = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, offset: { ...current }, moved: false, node };
      st.suppress = true;
      st.root.classList.add('tt-growth-sync');
      try { node.focus({ preventScroll: true }); el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }
    st.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pointers.size === 1) {
      st.pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: st.view.tx, ty: st.view.ty, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), vx: 0, vy: 0 };
    } else if (st.pointers.size === 2) {
      const [a, b] = Array.from(st.pointers.values());
      const rect = st.container.getBoundingClientRect();
      const mx = (a.x + b.x) / 2 - rect.left;
      const my = (a.y + b.y) / 2 - rect.top;
      st.pinch = { dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), k: st.view.k, mx, my, wx: (mx - st.view.tx) / st.view.k, wy: (my - st.view.ty) / st.view.k };
      st.panned = false;
    }
  });
  el.addEventListener('pointermove', (e) => {
    if (st.pointers.has(e.pointerId)) st.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pinch && st.pointers.size === 2) {
      const [a, b] = Array.from(st.pointers.values());
      const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const k = clamp(st.pinch.k * (d / st.pinch.dist), MIN_K, MAX_K);
      st.userZoomed = true;
      st.view.k = k;
      st.view.tx = st.pinch.mx - st.pinch.wx * k;
      st.view.ty = st.pinch.my - st.pinch.wy * k;
      applyView(st);
      return;
    }
    if (!st.pointer || e.pointerId !== st.pointer.id) return;
    const dx = e.clientX - st.pointer.x;
    const dy = e.clientY - st.pointer.y;
    if (!st.panned && Math.hypot(dx, dy) > 3) { st.panned = true; el.classList.add('tt-dragging'); try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ } }
    if (!st.panned) return;
    const now = performance.now();
    const dt = Math.max(1, now - st.pointer.lastT);
    st.pointer.vx = (e.clientX - st.pointer.lastX) / dt;
    st.pointer.vy = (e.clientY - st.pointer.lastY) / dt;
    st.pointer.lastX = e.clientX; st.pointer.lastY = e.clientY; st.pointer.lastT = now;
    st.view.tx = st.pointer.tx + dx;
    st.view.ty = st.pointer.ty + dy;
    applyView(st);
  });
  const end = (e) => {
    if (st.pointers && e) st.pointers.delete(e.pointerId);
    if (st.pinch && st.pointers.size < 2) st.pinch = null;
    if (!st.pointer || (e && e.pointerId !== st.pointer.id)) return;
    const p = st.pointer;
    st.pointer = null;
    el.classList.remove('tt-dragging');
    if (st.panned) {
      st.suppress = true;
      setTimeout(() => { st.suppress = false; }, 30);
      if (Math.hypot(p.vx, p.vy) > 0.15) glide(st, p.vx, p.vy);
    }
    st.panned = false;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  window.addEventListener('pointermove', (e) => {
    const free = st.freeDrag;
    if (free && e.pointerId === free.pointerId) {
      e.preventDefault();
      const dx = e.clientX - free.x;
      const dy = e.clientY - free.y;
      free.lastX = e.clientX;
      free.lastY = e.clientY;
      if (!free.moved && Math.hypot(dx, dy) > 3) free.moved = true;
      if (!free.moved) return;
      const k = Math.max(0.01, st.view.k);
      st.freeOffsets.set(free.id, { x: clamp(free.offset.x + dx / k, -5000, 5000), y: clamp(free.offset.y + dy / k, -5000, 5000) });
      renderCurrent(st);
      return;
    }
    const drag = st.growthDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    if (!drag.moved && Math.hypot(dx, dy) > 3) drag.moved = true;
    if (!drag.moved) return;
    const k = Math.max(0.01, st.view.k);
    st.growthOffsets.set(drag.id, {
      x: clamp(drag.offset.x + dx / k, -5000, 5000),
      y: clamp(drag.offset.y + dy / k, -5000, 5000),
    });
    render(st.container, st.treeData, { ...st.opts, selectedId: st.selectedId });
    updateBranchFrame(st);
  });
  window.addEventListener('pointerup', (e) => {
    if (st.freeDrag && e.pointerId === st.freeDrag.pointerId) finishFreeDrag(st, true);
    if (st.growthDrag && e.pointerId === st.growthDrag.pointerId) finishGrowthDrag(st, true);
  });
  window.addEventListener('pointercancel', (e) => {
    if (st.freeDrag && e.pointerId === st.freeDrag.pointerId) finishFreeDrag(st);
    if (st.growthDrag && e.pointerId === st.growthDrag.pointerId) finishGrowthDrag(st);
  });
  window.addEventListener('blur', () => finishGrowthDrag(st));
  window.addEventListener('blur', () => finishFreeDrag(st));
  st.branchLayer.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('.tt-branch-handle')) e.stopPropagation();
  });

  el.addEventListener('dblclick', (e) => {
    if (e.target && e.target.closest && e.target.closest('.tt-node')) return;
    fitView(st);
  });
  el.addEventListener('contextmenu', (e) => {
    if (!st.treeData || st.treeData.layoutMode !== 'growth') return;
    if (e.target && e.target.closest && e.target.closest('.tt-node')) return;
    e.preventDefault();
    handleGrowthBlank(st);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const target = e.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (isMapNavigation(st) && st.navStack.length) { e.preventDefault(); navBack(st); }
  });
  el.addEventListener('click', (e) => {
    const guard = st.growthClickGuard;
    if (guard && performance.now() - guard.at < 1000 && Math.hypot(e.clientX - guard.x, e.clientY - guard.y) <= 8) {
      st.growthClickGuard = null;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  el.addEventListener('click', (e) => {
    if (st.suppress) return;
    const t = e.target;
    if (t && t.closest && (t.closest('.tt-node') || t.closest('.tt-toggle'))) return;
    if (st.treeData && st.treeData.layoutMode === 'growth') { handleGrowthBlank(st); return; }
    st.selectedId = null;
    st.hoverId = null;
    if (typeof st.opts.onSelect === 'function') { try { st.opts.onSelect(null); } catch { /* ignore */ } }
    applyFocus(st, null);
    applySelection(st);
    applyHover(st);
  }, true);
  st.nodeLayer.addEventListener('click', (e) => {
    const project = e.target && e.target.closest ? e.target.closest('.tt-map-project') : null;
    if (project && !st.suppress) {
      const id = project.getAttribute('data-project-id');
      if (navigateGrowthTo(st, id) && typeof st.opts.onSelect === 'function') {
        try { st.opts.onSelect(id, project, st.layoutById.get(id)); } catch { /* 详情面板不拖垮图 */ }
      }
      e.stopPropagation();
      return;
    }
    const t = e.target && e.target.closest ? e.target.closest('.tt-toggle') : null;
    if (t && !st.suppress) {
      const id = t.getAttribute('data-for');
      if (id != null && st.expanded instanceof Set) toggleNode(st, id);
      e.stopPropagation();
      return;
    }
    const g = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (!g || st.suppress) return;
    selectNode(st, g);
  });
  st.nodeLayer.addEventListener('keydown', (e) => {
    const project = e.target && e.target.closest ? e.target.closest('.tt-map-project') : null;
    if (project && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault(); e.stopPropagation();
      const id = project.getAttribute('data-project-id');
      if (navigateGrowthTo(st, id) && typeof st.opts.onSelect === 'function') {
        try { st.opts.onSelect(id, project, st.layoutById.get(id)); } catch { /* ignore */ }
      }
      return;
    }
    const g = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (g && e.altKey && st.treeData?.layoutMode === 'growth') {
      const step = 15 / Math.max(0.01, st.view.k);
      const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (delta) { e.preventDefault(); e.stopPropagation(); moveFreeNode(st, g.getAttribute('data-id'), delta[0], delta[1]); return; }
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const toggle = e.target && e.target.closest ? e.target.closest('.tt-toggle') : null;
    if (toggle) {
      e.preventDefault();
      e.stopPropagation();
      const id = toggle.getAttribute('data-for');
      if (id != null && st.expanded instanceof Set) toggleNode(st, id);
      return;
    }
    const hitNode = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (!hitNode) return;
    e.preventDefault();
    e.stopPropagation();
    selectNode(st, hitNode);
  });
  st.nodeLayer.addEventListener('dblclick', (e) => {
    const g = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (!g) return;
    const id = g.getAttribute('data-id');
    if ((st.nodeKids.get(id) || []).length && st.expanded instanceof Set) toggleNode(st, id);
  });
  st.nodeLayer.addEventListener('pointerover', (e) => {
    const g = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (!g) return;
    st.hoverId = g.getAttribute('data-id');
    applyHover(st);
  });
  st.nodeLayer.addEventListener('pointerout', (e) => {
    const g = e.target && e.target.closest ? e.target.closest('.tt-node') : null;
    if (!g) return;
    st.hoverId = null;
    applyHover(st);
  });
  st.fitBtn.addEventListener('click', () => fitView(st));
  st.resetLayoutBtn.addEventListener('click', () => resetLayout(st));
  st.navBackBtn.addEventListener('click', () => navBack(st));
  st.navCrumbs.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[data-nav-index]') : null;
    if (!a) return;
    e.preventDefault();
    const index = Number(a.dataset.navIndex);
    if (index < 0) navHome(st);
    else if (st.navStack[index]) navigateGrowthTo(st, st.navStack[index].id);
  });
  const zoomCenter = () => { const r = st.container.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  st.zoomOutBtn.addEventListener('click', () => { const c = zoomCenter(); zoomAt(st, c.x, c.y, 0.8); });
  st.zoomInBtn.addEventListener('click', () => { const c = zoomCenter(); zoomAt(st, c.x, c.y, 1.25); });
  st.root.addEventListener('wheel', (e) => {
    if (e.deltaY === 0 && e.deltaX === 0) return;
    e.preventDefault();
    const factor = clamp(Math.exp(-e.deltaY * 0.0015), 0.75, 1.35);
    zoomAt(st, e.clientX, e.clientY, factor);
  }, { passive: false });
  st.searchInput.addEventListener('input', () => runSearch(st, st.searchInput.value));
  st.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); jumpFirst(st); }
    else if (e.key === 'Escape') { st.searchInput.value = ''; runSearch(st, ''); }
  });
  if (typeof ResizeObserver !== 'undefined') {
    st.ro = new ResizeObserver(() => {
      if (st.container.clientWidth > 40 && st.container.clientHeight > 40) revealBounds(st);
      updateMiniView(st);
    });
    st.ro.observe(st.container);
  }
}

function subBits(meta) {
  const bits = [];
  if (Array.isArray(meta.foldedItems)) {
    bits.push('折计 ' + meta.foldedItems.length + ' 条');
  } else if (meta.type === 'group') {
    const c = meta.counts || {};
    if (c.projects != null || c.sessions != null) {
      const ps = [];
      if (c.projects != null) ps.push((c.treeProjects == null ? c.projects : c.treeProjects) + '/' + c.projects + ' 项目');
      if (c.sessions != null) ps.push(c.sessions + ' 会话');
      else ps.push('会话索引未提供');
      if (c.sessionRefs) ps.push('溯源 ' + c.sessionRefs + ' 条');
      if (meta.contributions && meta.contributions.nodes > 0) ps.push('贡献 ' + meta.contributions.nodes + '/' + meta.contributions.projects);
      bits.push(ps.join(' / '));
    } else {
      bits.push((meta.children || []).length + ' 个项目');
    }
  } else if (meta.type === 'project') {
    const c = meta.counts || {};
    if (c.milestones != null) bits.push((c.done || 0) + '/' + c.milestones + ' 技术节点');
    else bits.push((c.tasks || 0) + ' 任务');
  } else if (meta.type === 'iteration') {
    bits.push(((meta.counts && meta.counts.tasks) || 0) + ' 条记录');
  } else if (meta.type === 'milestone') {
    const c = meta.counts || {};
    if (c.points != null) bits.push(c.points + ' 项');
    const firstMetric = (meta.metrics || [])[0];
    if (firstMetric) bits.push(firstMetric.label + ' ' + firstMetric.value);
    if (meta.derivedProject) bits.push('派生项目');
  } else if (meta.type === 'artifact') {
    bits.push('素材/脚本');
  }
  if (meta.status && STATUS_LABEL[meta.status]) bits.push(STATUS_LABEL[meta.status]);
  return bits;
}

function maxTitleFor(n, meta) {
  if (n.projectLayer) return meta.type === 'group' ? 16 : 32;
  if (n.compact) return 9;
  if (meta.causalLayout) return 11;
  return meta.type === 'group' ? 14 : (meta.type === 'project' || meta.type === 'milestone') ? 14 : 10;
}

function paintInstanceLabel(g, n, meta) {
  let t = g.querySelector('.tt-inst-label');
  const show = meta.causalLayout && meta.instance && !n.compact && meta.type !== 'group' && meta.type !== 'label' && meta.type !== 'root';
  if (!show) { if (t) t.remove(); return; }
  if (!t) {
    t = svg('text', { class: 'tt-inst-label', 'text-anchor': 'end' });
    g.appendChild(t);
  }
  t.setAttribute('x', String(n.w / 2 - 8));
  t.setAttribute('y', String(-n.h / 2 + 13));
  t.textContent = truncate(meta.instance, 12);
  t.style.fill = instanceColor(meta.instance);
}

// 截断时全文进 tooltip：卡片上只放短名，这里给去 boilerplate 的完整名 + 类型 + 摘要 + 前置。
function nodeTooltip(meta, id) {
  const parts = [fullTitleOf(meta, id)];
  parts.push('[' + (TYPE_LABEL[meta && meta.type] || (meta && meta.type) || '节点') + ']');
  const bits = subBits(meta || {});
  if (bits.length) parts.push(bits.join(' · '));
  const up = relNames(meta, 'dependsOn', 'dependsOnIds');
  if (up) parts.push('前置：' + up);
  const into = relNames(meta, 'inheritedInto', 'inheritedIntoIds');
  if (into) parts.push('并入：' + into);
  const sup = relNames(meta, 'supersededBy', 'supersededByIds');
  if (sup) parts.push('被取代：' + sup);
  if (meta && meta.summary) parts.push(String(meta.summary));
  return parts.filter(Boolean).join(' — ');
}

function relNames(meta, titleField, idField) {
  if (!meta) return '';
  const arr = Array.isArray(meta[titleField]) && meta[titleField].length ? meta[titleField] : meta[idField];
  if (!Array.isArray(arr) || !arr.length) return '';
  return arr.slice(0, 6).map((v) => stripBoilerplate(String(v))).join('、') + (arr.length > 6 ? '…' : '');
}

function nodeEl(n, meta) {
  const g = svg('g', { class: 'tt-node tt-' + (meta.type || 'task') + (n.compact ? ' tt-compact' : '') + (n.projectLayer ? ' tt-project-layer' : ''), 'data-id': n.id, 'data-tree-id': n.id, tabindex: '0' });
  g.setAttribute('role', 'button');
  const nodeTip = svg('title');
  nodeTip.textContent = nodeTooltip(meta, n.id);
  g.appendChild(nodeTip);
  g.setAttribute('aria-label', (TYPE_LABEL[meta.type] || meta.type || '节点') + '：' + (meta.title || n.id));
  const rect = svg('rect', { x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h, rx: 12, ry: 12, class: 'tt-box' });
  const bar = svg('rect', { x: -n.w / 2, y: -n.h / 2, width: 4, height: n.h, rx: 2, class: 'tt-bar' });
  bar.style.fill = fillOf(meta);
  const title = svg('text', { class: 'tt-title', x: -n.w / 2 + 14, y: -2 });
  const maxTitle = maxTitleFor(n, meta);
  title.textContent = displayTitle(meta, n.id, maxTitle);
  const chips = metaChips(meta);
  const sub = svg('text', { class: 'tt-sub', x: -n.w / 2 + 14, y: subY(meta, chips, n.compact) });
  const bits = subBits(meta);
  sub.textContent = (n.compact ? bits.slice(0, 1) : bits).join(' · ');
  g.appendChild(rect);
  g.appendChild(bar);
  g.appendChild(title);
  g.appendChild(sub);
  paintRelation(g, n, meta);
  paintInstanceLabel(g, n, meta);
  if (meta.instance && meta.type !== 'group' && meta.type !== 'root') {
    const dot = svg('circle', { class: 'tt-inst-dot', cx: -n.w / 2 + 9, cy: -2, r: 3.5 });
    dot.style.fill = instanceColor(meta.instance);
    const tip = svg('title');
    tip.textContent = '实例：' + meta.instance;
    dot.appendChild(tip);
    g.appendChild(dot);
  }
  const kids = (meta.relationLayout || meta.causalLayout || n.growthLayout) ? 0 : (meta.children || []).length;
  if (kids) {
    const tg = svg('g', { class: 'tt-toggle', 'data-for': n.id, tabindex: '0', role: 'button', 'aria-label': '展开或收起 ' + (meta.title || n.id) });
    const c = svg('circle', { cx: n.w / 2 - 2, cy: -n.h / 2 + 2, r: 10 });
    const tx = svg('text', { x: n.w / 2 - 2, y: -n.h / 2 + 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    tx.textContent = '+';
    const badge = svg('title');
    badge.textContent = '展开/收起';
    tg.appendChild(c);
    tg.appendChild(tx);
    tg.appendChild(badge);
    g.appendChild(tg);
  }
  return { g, rect, bar, title, sub, tip: nodeTip };
}

function syncNodeGeometry(el, n) {
  const attrs = { x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h };
  for (const [key, value] of Object.entries(attrs)) el.rect.setAttribute(key, String(value));
  el.bar.setAttribute('x', String(-n.w / 2));
  el.bar.setAttribute('y', String(-n.h / 2));
  el.bar.setAttribute('height', String(n.h));
  el.title.setAttribute('x', String(-n.w / 2 + 14));
  el.sub.setAttribute('x', String(-n.w / 2 + 14));
  const dot = el.g.querySelector('.tt-inst-dot');
  if (dot) dot.setAttribute('cx', String(-n.w / 2 + 9));
  const toggle = el.g.querySelector('.tt-toggle');
  if (toggle) {
    const x = n.w / 2 - 2;
    const y = -n.h / 2 + 2;
    toggle.querySelector('circle').setAttribute('cx', String(x));
    toggle.querySelector('circle').setAttribute('cy', String(y));
    toggle.querySelector('text').setAttribute('x', String(x));
    toggle.querySelector('text').setAttribute('y', String(y));
  }
}

function applyView(st) {
  const v = st.view;
  st.viewport.setAttribute('transform', `translate(${v.tx.toFixed(2)} ${v.ty.toFixed(2)}) scale(${v.k.toFixed(4)})`);
  if (st.zoomLabel) st.zoomLabel.textContent = Math.round(v.k * 100) + '%';
  updateMiniView(st);
}

function applyRelFocus(st) {
  const hotNode = st.hoverId || st.selectedId || null;
  for (const [key, rec] of st.relLinks) {
    const parts = key.split('\u0000');
    const on = Boolean(hotNode) && (parts[0] === hotNode || parts[1] === hotNode);
    rec.el.classList.toggle('tt-rel-hot', on);
    rec.el.classList.toggle('tt-rel-dim', Boolean(hotNode) && !on);
  }
}
function applySelection(st) {
  for (const [id, el] of st.nodes) el.g.classList.toggle('tt-selected', id === st.selectedId);
  applyRelFocus(st);
}
function applyHover(st) {
  const hot = new Set();
  if (st.hoverId && st.layoutById.has(st.hoverId)) {
    let cur = st.hoverId;
    for (let i = 0; cur != null && i < 64; i += 1) {
      const n = st.layoutById.get(cur);
      if (!n || n.parentId == null) break;
      hot.add(n.parentId + '\u0000' + cur);
      cur = n.parentId;
    }
  }
  st.linkLayer.classList.toggle('tt-hovering', Boolean(st.hoverId));
  for (const [key, link] of st.links) link.el.classList.toggle('tt-hot', hot.has(key));
  applyRelFocus(st);
}

function applyMatches(st) {
  for (const [id, el] of st.nodes) el.g.classList.toggle('tt-hit', st.query !== '' && st.matches.has(id));
}

function syncRings(st, rings) {
  const wanted = new Set();
  for (const ring of rings || []) {
    wanted.add(ring.id);
    let rec = st.rings.get(ring.id);
    if (!rec) {
      const g = svg('g', { class: 'tt-year-ring' });
      const path = svg('path');
      const label = svg('text', { 'text-anchor': 'end' });
      g.appendChild(path);
      g.appendChild(label);
      st.ringLayer.appendChild(g);
      rec = { g, path, label };
      st.rings.set(ring.id, rec);
    }
    const left = ring.minX - 48;
    const right = ring.maxX + 48;
    const mid = (left + right) / 2;
    rec.path.setAttribute('d', `M ${left} ${ring.y} Q ${mid} ${ring.y - 14} ${right} ${ring.y}`);
    rec.label.setAttribute('x', String(left - 6));
    rec.label.setAttribute('y', String(ring.y - 5));
    rec.label.textContent = ring.label;
  }
  for (const [id, rec] of st.rings) {
    if (wanted.has(id)) continue;
    rec.g.remove();
    st.rings.delete(id);
  }
}

function render(container, treeData, opts) {
  if (!container || typeof document === 'undefined') return null;
  let st = states.get(container);
  if (st && (!st.root || st.root.parentNode !== container)) {
    if (st.ro) { try { st.ro.disconnect(); } catch { /* ignore */ } }
    states.delete(container);
    st = null;
  }
  if (!st) st = mount(container);

  st.treeData = treeData || { nodes: [] };
  st.opts = opts || {};
  if (st.opts.controlsHost) {
    for (const old of st.opts.controlsHost.querySelectorAll(':scope > .tt-search, :scope > .tt-controls')) {
      if (old !== st.searchBox && old !== st.controlsBox) old.remove();
    }
    if (st.searchBox.parentNode !== st.opts.controlsHost) st.opts.controlsHost.appendChild(st.searchBox);
    if (st.controlsBox.parentNode !== st.opts.controlsHost) st.opts.controlsHost.appendChild(st.controlsBox);
  }
  st.expanded = normalizeExpanded(st.opts.expanded);
  const mapNavigation = isMapNavigation(st);
  let selectionChanged = false;
  if (Object.prototype.hasOwnProperty.call(st.opts, 'selectedId') && st.opts.selectedId !== st.appSelected) {
    st.appSelected = st.opts.selectedId;
    st.selectedId = st.opts.selectedId;
    st.focusId = st.opts.selectedId != null ? st.opts.selectedId : null;
    if (st.opts.selectedId == null && !mapNavigation) { st.branchRootId = null; st.branchTrigger = null; }
    st.userZoomed = false;
    selectionChanged = true;
  }
  st.info = new Map();
  st.allNodes = [];
  st.nodeKids = new Map();
  for (const n of (st.treeData.nodes || [])) {
    if (!n || n.id == null) continue;
    st.info.set(n.id, n);
    st.allNodes.push(n);
    if (n.parentId != null) {
      if (!st.nodeKids.has(n.parentId)) st.nodeKids.set(n.parentId, []);
      st.nodeKids.get(n.parentId).push(n.id);
    }
  }
  if (st.query) st.matches = computeMatches(st, st.query);

  const mode = st.treeData.layoutMode || '';
  const causalMode = mode === 'causal' || mode === 'causal-full';
  const growthMode = mode === 'growth';
  const prevMode = st.layoutModePrev || '';
  const treeKey = String(st.treeData.generatedAt || '') + '|' + mode + '|' + String(st.treeData.projectLayer === true) + '|' + String(mapNavigation) + '|' + String((st.treeData.counts && st.treeData.counts.total) || (st.treeData.nodes || []).length);
  if (st.treeKey !== treeKey) {
    st.treeKey = treeKey;
    st.pos = new Map();
    if (mapNavigation !== st.mapNavigationPrev) {
      st.navStack = [];
      st.branchRootId = null;
      st.branchTrigger = null;
    }
    st.mapNavigationPrev = mapNavigation;
    // 同一因果模式内换锚点不自动 fit：保持视口，节点位置用 CSS 过渡，避免整屏跳。
    if (!causalMode || prevMode !== mode) st.fitted = false;
  }
  if (growthMode) {
    const key = growthViewKey(st.treeData);
    if (st.growthKey !== key) {
      st.growthKey = key;
      const saved = st.growthSaved && st.growthSaved.treeKey === key ? st.growthSaved : null;
      const freeSaved = st.freeSaved && st.freeSaved.treeKey === key ? st.freeSaved : null;
      st.growthOffsets = saved ? new Map(saved.offsets) : new Map();
      st.freeOffsets = freeSaved ? new Map(freeSaved.offsets) : new Map();
      st.navStack = [];
      st.branchRootId = null;
      st.branchTrigger = null;
      st.fitted = false;
      applyFocus(st, null);
      if (saved && saved.view) { st.view = { ...saved.view }; st.viewTarget = null; applyView(st); st.fitted = true; }
    }
  } else {
    st.growthKey = null;
    st.branchRootId = null;
    st.branchTrigger = null;
    st.branchLayer.replaceChildren();
    st.branchEls = null;
    syncRings(st, []);
  }
  st.layoutModePrev = mode;
  const relationMode = mode === 'relations';
  const navId = mapNavigation ? currentNavId(st) : null;
  const mapCols = st.container.clientWidth < 560 ? 1 : (st.container.clientWidth < 900 ? 2 : 3);
  const base = causalMode
    ? buildCausalLayout(st.treeData)
    : growthMode
      ? (mapNavigation
        ? (navId
          ? buildGrowthNavigationLayout(st.treeData, navId, { anchor: st.navStack[st.navStack.length - 1].anchor, freeOffsets: st.freeOffsets, branchOffsets: activeGrowthOffsets(st) })
          : buildGrowthMapLayout(st.treeData, { cols: mapCols, freeOffsets: st.freeOffsets }))
        : applyFreeOffsets(st.treeData.projectLayer === true
          ? buildGrowthProjectLayout(st.treeData)
          : buildGrowthLayout(st.treeData, null, { branchOffsets: activeGrowthOffsets(st) }), st.freeOffsets))
      : relationMode ? buildLayeredLayout(st.treeData, st.expanded, st.opts) : buildLayout(st.treeData, st.expanded, st.opts);
  const layout = (relationMode || causalMode || growthMode) ? base : (st.pos.size ? mergeStable(st, base) : base);
  if (!relationMode && !causalMode && !growthMode) for (const n of layout.nodes) st.pos.set(n.id, { x: n.x, y: n.y });
  st.layout = layout;
  st.layoutById = new Map(layout.nodes.map((n) => [n.id, n]));
  syncLegend(st, layout);
  if (growthMode) syncRings(st, layout.rings);

  const want = new Set(layout.nodes.map((n) => n.id));
  const labelIds = new Set(layout.nodes.filter((n) => n.type === 'label').map((n) => n.id));
  for (const [id, el] of Array.from(st.nodes.entries())) {
    if (want.has(id)) continue;
    el.g.remove();
    st.nodes.delete(id);
  }
  for (const [id, t] of Array.from(st.labels.entries())) {
    if (labelIds.has(id)) continue;
    t.remove();
    st.labels.delete(id);
  }
  const keys = new Set();
  for (const n of layout.nodes) {
    if (n.type === 'label') {
      labelIds.add(n.id);
      let t = st.labels.get(n.id);
      if (!t) {
        t = svg('text', { class: 'tt-band-label', x: 0, y: 0, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
        st.nodeLayer.appendChild(t);
        st.labels.set(n.id, t);
      }
      t.setAttribute('text-anchor', n.labelAnchor || 'middle');
      t.textContent = n.labelText || '';
      t.style.transform = `translate(${n.x}px, ${n.y}px)`;
      continue;
    }
    const meta = n.meta || st.info.get(n.id) || { id: n.id, type: n.type, title: n.id };
    let el = st.nodes.get(n.id);
    if (!el) {
      el = nodeEl(n, meta);
      st.nodeLayer.appendChild(el.g);
      st.nodes.set(n.id, el);
    }
    el.g.style.transform = `translate(${n.x}px, ${n.y}px)`;
    el.g.classList.toggle('tt-project-layer', Boolean(n.projectLayer));
    el.g.classList.toggle('tt-map-cluster', Boolean(n.mapCluster));
    el.g.classList.toggle('tt-ancestor', Boolean(n.ancestor));
    el.g.classList.toggle('tt-nav-focus', Boolean(n.navFocus));
    syncNodeGeometry(el, n);
    const maxTitle = maxTitleFor(n, meta);
    el.title.textContent = displayTitle(meta, n.id, maxTitle);
    if (el.tip) el.tip.textContent = nodeTooltip(meta, n.id);
    el.bar.style.fill = growthMode ? growthStatusColor(meta) : fillOf(meta);
    const bits = subBits(meta);
    el.sub.textContent = growthMode ? growthSubText(meta, bits, n) : (n.compact ? bits.slice(0, 1) : bits).join(' · ');
    const chips = metaChips(meta);
    el.sub.setAttribute('y', String(subY(meta, chips, n.compact)));
    paintRelation(el.g, n, meta);
    paintInstanceLabel(el.g, n, meta);
    if (growthMode) paintGrowth(el.g, n, meta);
    if (n.mapCluster) paintMapCluster(el.g, n);
    if (n.ancestor && el.sub) el.sub.textContent = '祖先 · ' + el.sub.textContent;
    const kids = (meta.relationLayout || meta.causalLayout || n.growthLayout) ? 0 : (meta.children || []).length;
    const tg = el.g.querySelector('.tt-toggle');
    if (tg) {
      tg.querySelector('text').textContent = (st.expanded.has(n.id) ? '−' : '+');
      tg.setAttribute('aria-expanded', String(st.expanded.has(n.id)));
    }
    if (kids && !tg) {
      // 首次渲染时没建：用最小 DOM 补一个（保持 textContent 安全）
      const ntg = svg('g', { class: 'tt-toggle', 'data-for': n.id, tabindex: '0', role: 'button', 'aria-label': '展开或收起 ' + (meta.title || n.id) });
      const c = svg('circle', { cx: n.w / 2 - 2, cy: -n.h / 2 + 2, r: 10 });
      const tx = svg('text', { x: n.w / 2 - 2, y: -n.h / 2 + 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
      tx.textContent = st.expanded.has(n.id) ? '−' : '+';
      ntg.appendChild(c); ntg.appendChild(tx); ntg.setAttribute('aria-expanded', String(st.expanded.has(n.id))); el.g.appendChild(ntg);
    }
  }
  for (const l of layout.links) {
    const key = l.from + '\u0000' + l.to;
    keys.add(key);
    let rec = st.links.get(key);
    if (!rec) {
      const el = svg('path', { class: 'tt-link', d: l.path, 'marker-end': 'url(#tt-arrow)' });
      st.linkLayer.appendChild(el);
      rec = { el };
      st.links.set(key, rec);
      try {
        if (!prefersReducedMotion()) {
          const len = el.getTotalLength();
          if (len > 0) {
            el.style.strokeDasharray = String(len);
            el.style.strokeDashoffset = String(len);
            el.style.transition = 'stroke-dashoffset 380ms cubic-bezier(.22,.85,.25,1)';
            requestAnimationFrame(() => { el.style.strokeDashoffset = '0'; });
          }
        }
      } catch { /* ignore */ }
    } else {
      rec.el.setAttribute('d', l.path);
    }
  }
  for (const [key, rec] of Array.from(st.links.entries())) {
    if (keys.has(key)) continue;
    rec.el.remove();
    st.links.delete(key);
  }
  const relKeys = new Set();
  for (const l of (layout.relationLinks || [])) {
    const key = l.from + '\u0000' + l.to + '\u0000' + l.kind;
    relKeys.add(key);
    let rec = st.relLinks.get(key);
    if (!rec) {
      const attrs = { class: 'tt-rel tt-rel-' + l.kind, d: l.path, 'marker-end': REL_MARKER[l.kind] || REL_MARKER.dep };
      if (REL_START[l.kind]) attrs['marker-start'] = REL_START[l.kind];
      const el = svg('path', attrs);
      const tip = svg('title');
      const fm = st.info.get(l.from) || {};
      const tm = st.info.get(l.to) || {};
      const inst = (fm.instance && tm.instance && fm.instance !== tm.instance) ? '（' + fm.instance + ' → ' + tm.instance + '）' : '';
      tip.textContent = (fm.fullTitle || fm.title || l.from) + ' → ' + (tm.fullTitle || tm.title || l.to) + inst + '（' + (REL_LABEL[l.kind] || l.kind) + (l.crossCount ? ' · ' + l.crossCount + ' 条' : '') + '）' + (l.crossBasis ? ' · ' + l.crossBasis : '');
      el.appendChild(tip);
      st.relLayer.appendChild(el);
      rec = { el };
      st.relLinks.set(key, rec);
    } else {
      rec.el.setAttribute('d', l.path);
    }
  }
  for (const [key, rec] of Array.from(st.relLinks.entries())) {
    if (relKeys.has(key)) continue;
    rec.el.remove();
    st.relLinks.delete(key);
  }
  applySelection(st);
  applyHover(st);
  applyMatches(st);
  if (mapNavigation) applyFocus(st, null);
  else if (st.focusKeep) applyFocus(st, st.focusKeep);
  if (growthMode && st.selectedId == null && !mapNavigation) {
    st.focusId = null;
    st.branchRootId = null;
    st.branchTrigger = null;
    applyFocus(st, null);
    updateBranchFrame(st);
  } else if (st.selectedId == null && relationMode) applyFocus(st, null);
  if (!growthMode && (!st.focusId || !st.layoutById.has(st.focusId))) st.focusId = defaultFocusId(st);
  if (growthMode && !mapNavigation) updateBranchFrame(st);
  if (!st.fitted) {
    st.fitted = true;
    requestAnimationFrame(() => {
      if (mapNavigation) fitGrowthCurrent(st, st.navStack.length === 0);
      else if (growthMode) {
        if (st.selectedId != null && st.layoutById.has(st.selectedId)) focusNeighborhood(st, st.selectedId);
        else focusGrowthOverview(st, st.treeData.projectLayer === true);
      } else if (st.treeData.layoutMode === 'relations' && st.selectedId == null) focusOverview(st);
      else focusNeighborhood(st, st.focusId);
    });
  } else if (selectionChanged && !mapNavigation) {
    requestAnimationFrame(() => {
      if (!growthMode) return;
      if (st.selectedId != null && st.layoutById.has(st.selectedId)) focusNeighborhood(st, st.selectedId);
      else focusGrowthOverview(st, st.treeData.projectLayer === true);
    });
  }
  syncNavigation(st);
  renderMinimap(st);
  return { layout, fit: () => fitView(st), reveal: () => revealBounds(st), focus: (id) => focusNeighborhood(st, id) };
}

function revealBounds(st) {
  const nodes = focusNodes(st);
  const w = st.container.clientWidth;
  const h = st.container.clientHeight;
  const bounds = nodeBounds(nodes);
  if (!bounds || w < 40 || h < 40) return;
  const v = st.viewTarget || st.view;
  const pad = 16;
  const bw = bounds.bw;
  const bh = bounds.bh;
  const availW = Math.max(1, w - pad * 2);
  const availH = Math.max(1, h - pad * 2);
  let k = clamp(v.k, MIN_K, MAX_K);
  let tx = v.tx;
  let ty = v.ty;
  const fits = bw * k <= availW && bh * k <= availH;
  if (!fits) {
    k = Math.max(MIN_K, Math.min(k, Math.min(availW / bw, availH / bh)));
    tx = w / 2 - ((bounds.minX + bounds.maxX) / 2) * k;
    ty = h / 2 - ((bounds.minY + bounds.maxY) / 2) * k;
  } else {
    const left = bounds.minX * k + tx;
    const right = bounds.maxX * k + tx;
    const top = bounds.minY * k + ty;
    const bottom = bounds.maxY * k + ty;
    if (left < pad) tx += pad - left;
    else if (right > w - pad) tx -= right - (w - pad);
    if (top < pad) ty += pad - top;
    else if (bottom > h - pad) ty -= bottom - (h - pad);
  }
  if (k !== v.k || tx !== v.tx || ty !== v.ty) {
    st.viewTarget = null;
    st.view = { k, tx, ty };
    applyView(st);
  }
}

function mergeStable(st, base) {
  const final = new Map();
  const byId = new Map(base.nodes.map((n) => [n.id, n]));
  // 已在台上的节点：位置冻结
  for (const n of base.nodes) {
    const c = st.pos.get(n.id);
    final.set(n.id, c ? { ...n, x: c.x, y: c.y } : null);
  }
  // 新出现的节点：按父节点就近往上放；撞到已有卡片就再往上抬一格
  const pending = base.nodes.filter((n) => !final.get(n.id)).sort((a, b) => a.depth - b.depth);
  const hit = (a, b) => Math.abs(a.x - b.x) * 2 < a.w + b.w + 20 && Math.abs(a.y - b.y) * 2 < a.h + b.h + 20;
  for (const n of pending) {
    const parent = n.parentId != null ? (final.get(n.parentId) || base.nodes.find((x) => x.id === n.parentId)) : null;
    if (!parent) { final.set(n.id, { ...n }); continue; }
    const baseParent = n.parentId != null ? byId.get(n.parentId) : null;
    let x = n.x;
    let y = n.y;
    if (baseParent) {
      x = parent.x + (n.x - baseParent.x);
      y = parent.y + (n.y - baseParent.y);
    }
    for (let tries = 0; tries < 60; tries += 1) {
      const cand = { ...n, x, y };
      let bad = false;
      for (const other of final.values()) {
        if (!other || other.id === n.id) continue;
        if (hit(cand, other)) { bad = true; break; }
      }
      if (!bad) break;
      y -= 34;
    }
    final.set(n.id, { ...n, x, y });
  }
  const nodes = base.nodes.map((n) => final.get(n.id) || { ...n });
  const map = new Map(nodes.map((n) => [n.id, n]));
  const kidsByParent = new Map();
  for (const n of nodes) {
    if (n.parentId == null || !map.has(n.parentId)) continue;
    if (!kidsByParent.has(n.parentId)) kidsByParent.set(n.parentId, []);
    kidsByParent.get(n.parentId).push(n);
  }
  const links = [];
  for (const [pid, kids] of kidsByParent) {
    const p = map.get(pid);
    const parentTop = p.y - p.h / 2;
    const busY = (parentTop + Math.max(...kids.map((k) => k.y + k.h / 2))) / 2;
    for (const k of kids) {
      links.push({
        from: pid, to: k.id,
        path: `M ${p.x} ${parentTop} L ${p.x} ${busY} L ${k.x} ${busY} L ${k.x} ${k.y + k.h / 2}`,
      });
    }
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.w / 2); maxX = Math.max(maxX, n.x + n.w / 2);
    minY = Math.min(minY, n.y - n.h / 2); maxY = Math.max(maxY, n.y + n.h / 2);
  }
  if (!nodes.length) { minX = minY = maxX = maxY = 0; }
  return { nodes, links, extent: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY } };
}

function defaultFocusId(st) {
  const nodes = st.layout.nodes || [];
  return (nodes.find((n) => n.type === 'project')
    || nodes.find((n) => n.type === 'group')
    || nodes.find((n) => n.type === 'root')
    || nodes[0] || {}).id ?? null;
}

function focusNodes(st) {
  if (isMapNavigation(st)) return (st.layout.nodes || []).filter((n) => n.type !== 'label');
  if (st.treeData && st.treeData.layoutMode === 'growth') {
    const id = st.branchRootId;
    if (id == null || !st.layoutById.has(id)) return (st.layout.nodes || []).filter((n) => n.type !== 'label');
    const scope = subtreeIds(st.layout, id);
    return (st.layout.nodes || []).filter((n) => scope.has(n.id));
  }
  if (st.treeData && st.treeData.layoutMode === 'relations' && !st.focusId && !st.selectedId) {
    return (st.layout.nodes || []).filter((n) => n.type !== 'label');
  }
  const id = st.focusId || st.selectedId || defaultFocusId(st);
  const scope = neighborhoodIds(st.layout, id);
  if (!scope.size) {
    const fallback = defaultFocusId(st);
    return (st.layout.nodes || []).filter((n) => neighborhoodIds(st.layout, fallback).has(n.id));
  }
  return (st.layout.nodes || []).filter((n) => scope.has(n.id));
}

function nodeBounds(nodes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.w / 2);
    maxX = Math.max(maxX, n.x + n.w / 2);
    minY = Math.min(minY, n.y - n.h / 2);
    maxY = Math.max(maxY, n.y + n.h / 2);
  }
  if (!nodes.length) return null;
  return { minX, minY, maxX, maxY, bw: Math.max(1, maxX - minX), bh: Math.max(1, maxY - minY) };
}

function focusNeighborhood(st, id) {
  const targetId = st.layoutById.has(id) ? id : defaultFocusId(st);
  if (targetId == null) return;
  const growthMode = st.treeData && st.treeData.layoutMode === 'growth';
  if (growthMode && !isGrowthBranchRoot(st.layoutById.get(targetId))) {
    st.focusId = null;
    st.branchRootId = null;
    st.branchTrigger = null;
    delete st.container.dataset.focusId;
    applyFocus(st, null);
    updateBranchFrame(st);
    return;
  }
  st.focusId = targetId;
  st.userZoomed = false;
  st.container.dataset.focusId = String(targetId);
  if (growthMode) st.branchRootId = targetId;
  const scope = growthMode ? subtreeIds(st.layout, targetId) : neighborhoodIds(st.layout, targetId);
  const keep = new Set(scope);
  if (!growthMode) {
    let ancestor = st.layoutById.get(targetId);
    for (let i = 0; ancestor && ancestor.parentId != null && i < 64; i += 1) {
      keep.add(ancestor.parentId);
      ancestor = st.layoutById.get(ancestor.parentId);
    }
  }
  applyFocus(st, keep);
  updateBranchFrame(st);
  const list = (st.layout.nodes || []).filter((n) => scope.has(n.id));
  const bounds = nodeBounds(list);
  const w = st.container.clientWidth;
  const h = st.container.clientHeight;
  if (!bounds || w < 40 || h < 40) return;
  const mode = st.treeData && st.treeData.layoutMode;
  const bottomPad = (mode === 'relations' || mode === 'causal' || mode === 'causal-full') ? 92 : 52;
  const topPad = growthMode ? 64 : 40;
  const availW = Math.max(1, w - 40);
  const availH = Math.max(60, h - topPad - bottomPad);
  const maxK = growthMode ? (scope.size <= 1 ? 1 : GROWTH_ISOLATE_MAX_K) : MAX_K;
  const k = clamp(Math.min(availW / bounds.bw, availH / bounds.bh), MIN_K, maxK);
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  const target = { k, tx: w / 2 - cx * k, ty: topPad + availH / 2 - cy * k };
  st.viewTarget = target;
  animateView(st, target, 220);
}

function focusOverview(st) {
  const list = (st.layout.nodes || []).filter((n) => n.type !== 'label');
  const bounds = nodeBounds(list);
  const w = st.container.clientWidth;
  const h = st.container.clientHeight;
  st.focusId = null;
  st.userZoomed = false;
  delete st.container.dataset.focusId;
  applyFocus(st, null);
  if (!bounds || w < 40 || h < 40) return;
  const topPad = 40;
  const bottomPad = 92;
  const availW = Math.max(1, w - 40);
  const availH = Math.max(60, h - topPad - bottomPad);
  const k = clamp(Math.min(availW / bounds.bw, availH / bounds.bh), MIN_K, MAX_K);
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  animateView(st, { k, tx: w / 2 - cx * k, ty: topPad + availH / 2 - cy * k }, 220);
}

function focusGrowthOverview(st, fitAll) {
  const hadFocus = st.selectedId != null || st.focusId != null || st.branchRootId != null;
  st.selectedId = null;
  st.appSelected = null;
  st.focusId = null;
  st.branchRootId = null;
  st.branchTrigger = null;
  st.userZoomed = false;
  delete st.container.dataset.focusId;
  if (hadFocus && typeof st.opts.onSelect === 'function') { try { st.opts.onSelect(null); } catch { /* ignore */ } }
  resetGrowthOffsets(st);
  applySelection(st);
  applyFocus(st, null);
  updateBranchFrame(st);
  const list = (st.layout.nodes || []).filter((n) => n.type !== 'label');
  const bounds = nodeBounds(list);
  const w = st.container.clientWidth;
  const h = st.container.clientHeight;
  if (!bounds || w < 40 || h < 40) return;
  const topPad = 64;
  const bottomPad = 100;
  const availW = Math.max(1, w - 40);
  const availH = Math.max(60, h - topPad - bottomPad);
  const fitK = Math.min(availW / bounds.bw, availH / bounds.bh);
  const k = fitAll ? Math.min(MAX_K, fitK) : clamp(Math.max(0.75, fitK), MIN_K, MAX_K);
  let cx = (bounds.minX + bounds.maxX) / 2;
  if (!fitAll) {
    const candidates = list.filter((n) => n.type === 'project' && !(n.meta && n.meta.retired)).map((n) => {
      const scope = subtreeIds(st.layout, n.id);
      const members = list.filter((item) => scope.has(item.id));
      const active = members.filter((item) => item.meta && ['running', 'blocked', 'pending'].includes(item.meta.status)).length;
      const time = growthTime(n.meta);
      return { node: n, members, active, time: time ? time.getTime() : 0 };
    }).sort((a, b) => b.active - a.active || b.members.length - a.members.length || b.time - a.time);
    const choice = candidates[0];
    if (choice) {
      const scoped = nodeBounds(choice.members);
      cx = scoped && scoped.bw * k <= availW ? (scoped.minX + scoped.maxX) / 2 : choice.node.x;
    }
  }
  const cy = (bounds.minY + bounds.maxY) / 2;
  const target = fitAll || bounds.bh * k <= availH
    ? { k, tx: w / 2 - cx * k, ty: topPad + availH / 2 - cy * k }
    : { k, tx: w / 2 - cx * k, ty: topPad - bounds.minY * k };
  st.viewTarget = target;
  animateView(st, target, 220);
}

function selectNode(st, g) {
  st.selectedId = g.getAttribute('data-id');
  st.appSelected = st.selectedId;
  st.branchTrigger = g;
  const rendered = st.layoutById.get(st.selectedId);
  const sessionOnlyCluster = Boolean(rendered && rendered.mapCluster && rendered.clusterNavigable === false);
  const navigated = !sessionOnlyCluster && isMapNavigation(st) && navigateGrowthTo(st, st.selectedId);
  if (typeof st.opts.onSelect === 'function') {
    try { st.opts.onSelect(st.selectedId, g, rendered); } catch { /* 详情面板不拖垮图 */ }
  }
  if (!navigated && !sessionOnlyCluster) focusNeighborhood(st, st.selectedId);
  applySelection(st);
}

function toggleNode(st, id) {
  const wasOpen = st.expanded.has(id);
  st.hoverId = null;
  if (wasOpen) {
    st.selectedId = null;
    if (typeof st.opts.onSelect === 'function') { try { st.opts.onSelect(null); } catch { /* ignore */ } }
    st.expanded.delete(id);
  } else {
    st.selectedId = id;
    if (typeof st.opts.onSelect === 'function') { try { st.opts.onSelect(id, st.nodes.get(id) && st.nodes.get(id).g.querySelector('.tt-toggle')); } catch { /* ignore */ } }
    st.expanded.add(id);
  }
  render(st.container, st.treeData, st.opts);
  applyHover(st);
  if (wasOpen) applyFocus(st, null);
  requestAnimationFrame(() => focusNeighborhood(st, id));
}

function applyFocus(st, keep) {
  st.focusKeep = keep || null;
  st.container.dataset.focusCount = keep ? String(keep.size) : '0';
  for (const [id, el] of st.nodes) el.g.classList.toggle('tt-unrelated', Boolean(keep) && !keep.has(id));
  for (const [key, link] of st.links) {
    const parts = key.split('\u0000');
    link.el.classList.toggle('tt-unrelated', Boolean(keep) && !(keep.has(parts[0]) && keep.has(parts[1])));
  }
  for (const [key, rec] of st.relLinks) {
    const parts = key.split('\u0000');
    rec.el.classList.toggle('tt-unrelated', Boolean(keep) && !(keep.has(parts[0]) && keep.has(parts[1])));
  }
  for (const [id, t] of st.labels) t.classList.toggle('tt-unrelated', Boolean(keep) && !keep.has(id));
}

function fitView(st) {
  if (isMapNavigation(st)) { fitGrowthCurrent(st, st.navStack.length === 0); return; }
  if (st.treeData && st.treeData.layoutMode === 'growth') { focusGrowthOverview(st, true); return; }
  if (st.treeData && st.treeData.layoutMode === 'relations' && !st.focusId && !st.selectedId) focusOverview(st);
  else focusNeighborhood(st, st.focusId || st.selectedId || defaultFocusId(st));
}

function animateView(st, target, ms) {
  if (st.viewRaf) cancelAnimationFrame(st.viewRaf);
  const safe = {
    k: Number.isFinite(target && target.k) ? target.k : st.view.k,
    tx: Number.isFinite(target && target.tx) ? target.tx : st.view.tx,
    ty: Number.isFinite(target && target.ty) ? target.ty : st.view.ty,
  };
  const from = { ...st.view };
  if (prefersReducedMotion()) {
    st.viewRaf = null;
    st.viewTarget = null;
    st.view = { ...safe };
    applyView(st);
    return;
  }
  const t0 = performance.now();
  const dur = Math.max(40, ms || 150);
  let frames = 0;
  const step = (now) => {
    frames += 1;
    const raw = Number.isFinite(now) ? (now - t0) / dur : 1;
    // 帧数上限 + 时间钳位：headless/时钟回拨时也不允许 rAF 自循环。
    const t = Math.max(0, Math.min(1, raw));
    const e = easeOut(t);
    st.view.k = from.k + (safe.k - from.k) * e;
    st.view.tx = from.tx + (safe.tx - from.tx) * e;
    st.view.ty = from.ty + (safe.ty - from.ty) * e;
    applyView(st);
    if (t < 1 && frames < 180) { st.viewRaf = requestAnimationFrame(step); return; }
    st.viewRaf = null;
    st.viewTarget = null;
    st.view = { ...safe };
    applyView(st);
  };
  st.viewRaf = requestAnimationFrame(step);
}

function zoomAt(st, clientX, clientY, factor) {
  const rect = st.container.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const mx = clientX - rect.left;
  const my = clientY - rect.top;
  const wx = (mx - st.view.tx) / st.view.k;
  const wy = (my - st.view.ty) / st.view.k;
  const base = st.viewTarget ? st.viewTarget.k : st.view.k;
  const k = clamp(base * factor, MIN_K, MAX_K);
  const target = { k, tx: mx - wx * k, ty: my - wy * k };
  st.userZoomed = true;
  st.viewTarget = target;
  animateView(st, target, 110);
}

function glide(st, vx, vy) {
  if (prefersReducedMotion()) return;
  if (st.panRaf) cancelAnimationFrame(st.panRaf);
  let ax = vx * 16, ay = vy * 16;
  const step = () => {
    ax *= 0.9; ay *= 0.9;
    if (Math.hypot(ax, ay) < 0.12) { st.panRaf = null; return; }
    st.view.tx += ax; st.view.ty += ay;
    applyView(st);
    st.panRaf = requestAnimationFrame(step);
  };
  st.panRaf = requestAnimationFrame(step);
}

function computeMatches(st, query) {
  const q = String(query || '').trim().toLowerCase();
  const set = new Set();
  if (!q) return set;
  for (const n of st.allNodes) {
    const hay = `${n.fullTitle == null ? '' : n.fullTitle} ${n.title == null ? '' : n.title} ${n.id} ${n.assignee == null ? '' : n.assignee}`.toLowerCase();
    if (hay.includes(q)) set.add(n.id);
  }
  return set;
}

function runSearch(st, raw) {
  applyFocus(st, null);
  const q = String(raw == null ? '' : raw).trim();
  st.query = q.toLowerCase();
  st.matches = computeMatches(st, q);
  if (st.searchCount) st.searchCount.textContent = q ? (st.matches.size ? st.matches.size + ' 命中' : '无命中') : '';
  if (q && st.expanded instanceof Set) {
    for (const id of st.matches) {
      let cur = st.info.get(id);
      for (let i = 0; cur && cur.parentId != null && i < 64; i += 1) {
        st.expanded.add(cur.parentId);
        cur = st.info.get(cur.parentId);
      }
    }
  }
  render(st.container, st.treeData, st.opts);
}

function jumpFirst(st) {
  if (!st.matches.size) return;
  const n = st.layout.nodes.find((x) => st.matches.has(x.id));
  if (!n) return;
  st.selectedId = n.id;
  if (typeof st.opts.onSelect === 'function') {
    try { st.opts.onSelect(n.id); } catch { /* ignore */ }
  }
  focusNeighborhood(st, n.id);
  applySelection(st);
}

const TreeTech = { render, buildLayout, buildLayeredLayout, buildGrowthLayout, buildGrowthProjectLayout, buildGrowthMapLayout, buildGrowthNavigationLayout, applyFreeOffsets, routeOrthogonalLink, routeOrthogonalLinks, segmentIntersectsRect, displayTitle, neighborhoodIds, subtreeIds, isGrowthBranchRoot, minZoom: MIN_K };
if (typeof window !== 'undefined') window.TreeTech = TreeTech;
export { TreeTech, isGrowthBranchRoot };
export default TreeTech;