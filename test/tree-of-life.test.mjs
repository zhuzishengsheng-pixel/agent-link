// tree-of-life（径向生命之树）的布局契约测试：纯函数 buildLayout 的形状、角度分配、展开语义与不变量。
// 浏览器脚本以 ESM 形式导出（文件末尾 export），Node 下动态 import 直接拿到；Node 无 window 时模块会跳过挂载。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const TOL_FILE = path.join(ROOT, 'panel', 'public', 'tree-of-life.js');
const APP_FILE = path.join(ROOT, 'panel', 'public', 'app.js');

const mod = await import(pathToFileURL(TOL_FILE).href);
const buildLayout = mod.buildLayout;
const TOL_DEFAULT = mod.default;

// 造一棵有分叉、有独生子、叶子数各不相同的树（纯数据，不依赖真实 registry）。
function makeTree() {
  const nodes = [
    { id: 'root', parentId: null, type: 'root', title: '全部' },
    { id: 'p:a', parentId: 'root', type: 'project', title: '甲项目' },
    { id: 'p:b', parentId: 'root', type: 'project', title: '乙项目' },
    { id: 'p:c', parentId: 'root', type: 'project', title: '丙项目' },
    { id: 'i:a1', parentId: 'p:a', type: 'iteration', title: '甲·第 1 轮' },
    { id: 'i:a2', parentId: 'p:a', type: 'iteration', title: '甲·第 2 轮' },
    { id: 'i:b1', parentId: 'p:b', type: 'iteration', title: '乙·第 1 轮' },
    { id: 'i:c1', parentId: 'p:c', type: 'iteration', title: '丙·第 1 轮' },
  ];
  const add = (id, parentId, type, title, status) => nodes.push({ id, parentId, type, title, status });
  // 甲：2 轮 × 各 2 任务 = 4 叶子；乙：2 任务；丙：1 任务（含独生子链）
  add('t:a1x', 'i:a1', 'task', '甲一·任务 A', 'done');
  add('t:a1y', 'i:a1', 'task', '甲一·任务 B', 'running');
  add('t:a2x', 'i:a2', 'task', '甲二·任务 A', 'pending');
  add('t:a2y', 'i:a2', 'task', '甲二·任务 B', 'blocked');
  add('t:b1x', 'i:b1', 'task', '乙一·任务 A', 'pending');
  add('t:b1y', 'i:b1', 'task', '乙一·任务 B', 'done');
  add('t:c1x', 'i:c1', 'task', '丙一·任务 A', 'pending');
  add('art:c1x', 't:c1x', 'artifact', '丙一产物', undefined);
  add('sk:one', 'root', 'skill', '公共技能', undefined);
  return { roots: ['root'], nodes };
}

const ALL_EXPANDED = new Set(['root', 'p:a', 'p:b', 'p:c', 'i:a1', 'i:a2', 'i:b1', 'i:c1', 't:c1x']);

test('导出契约：buildLayout 可动态 import；TreeOfLife 挂 window（Node 下无 window 跳过挂载）', () => {
  assert.equal(typeof buildLayout, 'function', 'buildLayout 应可作为具名导出');
  assert.equal(typeof mod.render, 'function', 'render 应可作为具名导出');
  assert.equal(typeof TOL_DEFAULT, 'object');
  assert.equal(TOL_DEFAULT.buildLayout, buildLayout);
  if (typeof globalThis.window !== 'undefined') {
    assert.equal(globalThis.window.TreeOfLife, TOL_DEFAULT, '浏览器下应挂到 window.TreeOfLife');
  }
});

test('根在中心：单根时根节点坐标 (0,0)，深度为 0', () => {
  const layout = buildLayout(makeTree(), new Set(['root']));
  const root = layout.nodes.find((n) => n.id === 'root');
  assert.ok(root, '布局里应有根');
  assert.equal(root.x, 0);
  assert.equal(root.y, 0);
  assert.equal(root.depth, 0);
  assert.equal(root.parentId, null);
  assert.equal(root.angle, 0);
});

test('深度决定半径：每层一个环，子节点到圆心的距离严格大于父节点', () => {
  const layout = buildLayout(makeTree(), ALL_EXPANDED);
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  for (const n of layout.nodes) {
    if (n.parentId == null) continue;
    const parent = byId.get(n.parentId);
    assert.ok(parent, n.id + ' 的父节点应在布局里');
    const childDist = Math.hypot(n.x, n.y);
    const parentDist = Math.hypot(parent.x, parent.y);
    assert.ok(childDist > parentDist, n.id + ' 应比父节点离圆心更远');
    assert.equal(n.depth, parent.depth + 1, '深度应逐层 +1');
    assert.ok(Math.abs(childDist - n.ring) < 0.01, n.id + ' 应落在自己那层的环上');
    const sibling = layout.nodes.find((x) => x.depth === n.depth && x.id !== n.id);
    if (sibling) assert.ok(Math.abs(Math.hypot(sibling.x, sibling.y) - childDist) < 0.01, '同一层节点半径应一致');
  }
});

test('任意两个节点圆不相交（同层自动外推环半径，宁可树大也不遮挡）', () => {
  const layout = buildLayout(makeTree(), ALL_EXPANDED);
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      assert.ok(d > a.r + b.r, a.id + ' 与 ' + b.id + ' 的圆点相交：d=' + d.toFixed(2) + ' r=' + (a.r + b.r).toFixed(2));
    }
  }
});

test('展开集合变化会改变节点集合（收起时子树消失，展开时按祖先链长出）', () => {
  const tree = makeTree();
  const closed = buildLayout(tree, new Set());
  assert.deepEqual(closed.nodes.map((n) => n.id), ['root'], '只展开根时只应有根（根的展开状态未给）');

  const rootOpen = buildLayout(tree, new Set(['root']));
  const rootIds = rootOpen.nodes.map((n) => n.id).sort();
  assert.deepEqual(rootIds, ['p:a', 'p:b', 'p:c', 'root', 'sk:one'].sort(), '根展开后应出现项目和技能');

  const deep = buildLayout(tree, new Set(['root', 'p:a', 'i:a1']));
  const deepIds = new Set(deep.nodes.map((n) => n.id));
  assert.ok(deepIds.has('i:a1') && deepIds.has('t:a1x'), '展开到轮次后应看到任务');
  assert.ok(deepIds.has('i:a2'), '同项目的兄弟轮次属于「父节点已展开」，应在布局里');
  assert.ok(!deepIds.has('t:a2x'), '未展开的兄弟轮次下的任务不应出现');
  assert.ok(!deepIds.has('i:b1'), '未展开的项目下不应出现轮次');

  const all = buildLayout(tree, ALL_EXPANDED);
  assert.equal(all.nodes.length, tree.nodes.length, '全展开时所有节点都在布局里');
});

test('节点/连线数量与树结构一致：每个非根节点恰好一条来自父节点的连线', () => {
  const tree = makeTree();
  const layout = buildLayout(tree, ALL_EXPANDED);
  const ids = new Set();
  for (const n of layout.nodes) {
    assert.ok(!ids.has(n.id), '节点 id 不应重复：' + n.id);
    ids.add(n.id);
  }
  const roots = layout.nodes.filter((n) => n.parentId == null);
  assert.equal(layout.links.length, layout.nodes.length - roots.length, '连线数 = 节点数 - 根数');

  const incoming = new Map();
  for (const l of layout.links) {
    assert.ok(ids.has(l.from) && ids.has(l.to), '连线两端都应是布局内节点');
    assert.ok(!incoming.has(l.to), '每个节点只应有一条父连线：' + l.to);
    incoming.set(l.to, l);
    assert.equal(typeof l.path, 'string');
    assert.match(l.path, /^M /, '贝塞尔路径应以 M 开头');
    assert.ok(l.path.includes(' C '), '应是三次贝塞尔（含 C 段）');
    const child = layout.nodes.find((n) => n.id === l.to);
    assert.equal(l.from, child.parentId, '连线的 from 应是节点的 parentId');
  }
  // 父先子后：便于逐层渲染与测试
  const indexById = new Map(layout.nodes.map((n, i) => [n.id, i]));
  for (const n of layout.nodes) {
    if (n.parentId == null) continue;
    assert.ok(indexById.get(n.parentId) < indexById.get(n.id), '父节点应排在子节点之前：' + n.id);
  }
});

test('角度不重叠：同一父节点的子角度按兄弟顺序严格递增（按叶子数分配扇区）', () => {
  const layout = buildLayout(makeTree(), ALL_EXPANDED);
  const groups = new Map();
  for (const n of layout.nodes) {
    const key = n.parentId == null ? '__root__' : n.parentId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }
  for (const [parentId, arr] of groups) {
    if (arr.length < 2) continue;
    for (let i = 1; i < arr.length; i += 1) {
      assert.ok(arr[i].angle > arr[i - 1].angle, parentId + ' 的子角度应递增：'
        + arr[i - 1].id + '(' + arr[i - 1].angle.toFixed(3) + ') → ' + arr[i].id + '(' + arr[i].angle.toFixed(3) + ')');
    }
  }
  // 扇区宽度与可见叶子数成正比：甲 4 : 乙 2 : 丙 1（技能 1）
  const top = layout.nodes.filter((n) => n.parentId === 'root').sort((a, b) => a.angle - b.angle);
  assert.equal(top.length, 4);
  const gaps = [];
  for (let i = 1; i < top.length; i += 1) gaps.push(top[i].angle - top[i - 1].angle);
  // 排序后依次为 丙(1)、乙(2)、甲(4)、技能(1)；相邻差对应各自扇区的半宽之和
  assert.ok(gaps.every((g) => g > 0), '相邻兄弟角度间隔应为正');
  const pA = top.find((n) => n.id === 'p:a');
  const pB = top.find((n) => n.id === 'p:b');
  const pC = top.find((n) => n.id === 'p:c');
  const spanOf = (n) => Math.min(
    n.angle - (top[top.indexOf(n) - 1] || { angle: n.angle - Math.PI * 2 }).angle,
    (top[top.indexOf(n) + 1] || { angle: n.angle + Math.PI * 2 }).angle - n.angle,
  );
  const totalSpan = spanOf(pA) + spanOf(pB) + spanOf(pC) + spanOf(top.find((n) => n.id === 'sk:one'));
  assert.ok(spanOf(pA) / totalSpan > spanOf(pB) / totalSpan, '叶子多的项目扇区应更宽');
  assert.ok(spanOf(pB) / totalSpan > spanOf(pC) / totalSpan, '乙(2 叶) 应比 丙(1 叶) 更宽');
});

test('圆点半径随子节点数略增（同 type 可比较）', () => {
  const layout = buildLayout(makeTree(), new Set(['root']));
  const pA = layout.nodes.find((n) => n.id === 'p:a');
  const pB = layout.nodes.find((n) => n.id === 'p:b');
  const pC = layout.nodes.find((n) => n.id === 'p:c');
  assert.ok(pA.r > pC.r, '甲（2 个子节点）应比丙（1 个）略大');
  assert.ok(pB.r >= pC.r, '乙（1 个子节点）不应比丙小');
});

test('纯函数契约：不碰 DOM、不改入参、不消耗 expandedSet；Set 与数组入参等价', () => {
  const tree = makeTree();
  const snapshot = JSON.parse(JSON.stringify(tree));
  const expanded = new Set(ALL_EXPANDED);
  const expandedSize = expanded.size;
  const layout = buildLayout(tree, expanded);
  assert.deepEqual(JSON.parse(JSON.stringify(tree)), snapshot, 'buildLayout 不应改动传入的树数据');
  assert.equal(expanded.size, expandedSize, 'buildLayout 不应改动展开集合');
  assert.ok(layout.nodes.length > 0);

  const fromArray = buildLayout(tree, Array.from(ALL_EXPANDED));
  assert.deepEqual(fromArray.nodes.map((n) => n.id), layout.nodes.map((n) => n.id), '数组与 Set 入参应得到同一布局');
});

test('extent 覆盖全部节点且为正', () => {
  const layout = buildLayout(makeTree(), ALL_EXPANDED);
  assert.ok(layout.extent.w > 0 && layout.extent.h > 0);
  for (const n of layout.nodes) {
    assert.ok(n.x - n.r >= layout.extent.minX - 1e-6, n.id + ' 的 x 应在 extent 内');
    assert.ok(n.x + n.r <= layout.extent.maxX + 1e-6, n.id + ' 的 x 应在 extent 内');
    assert.ok(n.y - n.r >= layout.extent.minY - 1e-6, n.id + ' 的 y 应在 extent 内');
    assert.ok(n.y + n.r <= layout.extent.maxY + 1e-6, n.id + ' 的 y 应在 extent 内');
  }
});

test('源码约束：不做 innerHTML 拼接，不引 CDN/外链', () => {
  const src = fs.readFileSync(TOL_FILE, 'utf8');
  assert.ok(!/\.innerHTML\s*=/.test(src), '不允许 innerHTML 赋值');
  assert.ok(!/insertAdjacentHTML/.test(src), '不允许 insertAdjacentHTML');
  assert.ok(!/unpkg|jsdelivr|cdnjs/i.test(src), '不引 CDN');
  assert.ok(!/from\s+['"]https?:/.test(src), '不引远程模块');
});

test('语法：node --check 通过 tree-of-life.js 与 app.js', () => {
  for (const file of [TOL_FILE, APP_FILE]) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, file + ' 语法检查失败：' + (r.stderr || ''));
  }
});