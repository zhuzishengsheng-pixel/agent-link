import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGrowthLayout, subtreeIds } from '../panel/public/tree-tech.js';

function fixture() {
  return {
    roots: ['root'], layoutMode: 'growth',
    nodes: [
      { id: 'root', parentId: null, type: 'root', title: '愿景', at: '2026-09-01', children: ['decision'] },
      { id: 'decision', parentId: 'root', type: 'decision', title: '改走生长树', at: '2026-10-02', abandoned: ['旧布局'], children: ['project', 'stump'] },
      { id: 'project', parentId: 'decision', type: 'project', title: 'agent-link', status: 'running', assignee: 'MAIN', blocker: '待验收', at: '2026-11-03', materialHash: 'abc123', children: ['live', 'delivery', 'fold'] },
      { id: 'live', parentId: 'project', type: 'milestone', title: '活叶', status: 'running', at: '2026-11-04', children: [] },
      { id: 'delivery', parentId: 'project', type: 'deliverable', title: '交付件', at: '2026-11-05', sha256: 'def456', children: [] },
      { id: 'fold', parentId: 'project', type: 'fold', title: '其他技术 3', at: '2026-11-06', foldedItems: [{}, {}, {}], children: [] },
      { id: 'stump', parentId: 'decision', type: 'stump', title: '旧路由', at: '2026-10-01', retired: true, children: [] },
      { id: 'session', parentId: 'project', type: 'milestone', title: '会话不得入图', sessionId: 's1', children: [] },
    ],
    growthRelations: [{ from: 'project', to: 'stump', kind: 'dep', basis: '养分依赖' }],
  };
}

function noOverlap(layout) {
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i], b = layout.nodes[j];
      assert.equal(Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h, false, a.id + ' 与 ' + b.id + ' 重叠');
    }
  }
}

test('单根与叶端生长点：根在底、叶在上', () => {
  const layout = buildGrowthLayout(fixture());
  assert.deepEqual(layout.roots, ['root']);
  const by = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(by.get('root').y, 0);
  for (const n of layout.nodes) if (n.parentId) assert.ok(n.y < by.get(n.parentId).y);
  for (const id of ['live', 'delivery', 'fold', 'stump']) assert.equal(by.get(id).growthTip, true);
  assert.equal(by.get('project').growthTip, false);
});

test('分叉即决策：决策保留日期与放弃项，普通依赖不变成决策', () => {
  const layout = buildGrowthLayout(fixture());
  const d = layout.nodes.find((n) => n.id === 'decision');
  assert.equal(d.type, 'decision');
  assert.equal(d.meta.at, '2026-10-02');
  assert.deepEqual(d.meta.abandoned, ['旧布局']);
  assert.equal(layout.nodes.find((n) => n.id === 'project').type, 'project');
});

test('年轮在树内：真实时间生成月份带', () => {
  const layout = buildGrowthLayout(fixture());
  assert.deepEqual(layout.rings.map((r) => r.label), ['2026-09', '2026-10', '2026-11']);
  for (const r of layout.rings) assert.ok(layout.extent.minX <= r.minX && r.maxX <= layout.extent.maxX);
});

test('剪枝留桩：灰桩无后继仍是图节点', () => {
  const layout = buildGrowthLayout(fixture());
  const stump = layout.nodes.find((n) => n.id === 'stump');
  assert.equal(stump.type, 'stump');
  assert.equal(stump.meta.retired, true);
  assert.ok(stump.growthTip);
});

test('养分代谢：父子养分边与关系边同时保留', () => {
  const layout = buildGrowthLayout(fixture());
  assert.ok(layout.links.some((l) => l.from === 'project' && l.to === 'live'));
  assert.ok(layout.relationLinks.some((l) => l.from === 'project' && l.to === 'stump' && l.kind === 'dep'));
  assert.ok(layout.links.every((l) => l.path.includes(' C ')));
});

test('任意叶可续：递归子树包含全部后代', () => {
  const layout = buildGrowthLayout(fixture());
  assert.deepEqual([...subtreeIds(layout, 'project')].sort(), ['delivery', 'fold', 'live', 'project']);
  assert.deepEqual([...subtreeIds(layout, 'live')], ['live']);
});

test('卡片不重叠且哈希材质跟随真实节点', () => {
  const layout = buildGrowthLayout(fixture());
  noOverlap(layout);
  assert.equal(layout.nodes.find((n) => n.id === 'project').meta.materialHash, 'abc123');
  assert.equal(layout.nodes.find((n) => n.id === 'delivery').meta.sha256, 'def456');
});

test('展开语义与纯函数：不消耗 expandedSet，不改树', () => {
  const tree = fixture();
  const snap = JSON.stringify(tree);
  const expanded = new Set(['root', 'decision']);
  const layout = buildGrowthLayout(tree, expanded);
  assert.equal(expanded.size, 2);
  assert.equal(JSON.stringify(tree), snap);
  assert.ok(!layout.nodes.some((n) => n.id === 'live'));
  assert.ok(layout.nodes.find((n) => n.id === 'project').hasHidden);
  assert.deepEqual(buildGrowthLayout(tree, [...expanded]).nodes, layout.nodes);
});

test('支线偏移只移动目标子树与它的边', () => {
  const base = buildGrowthLayout(fixture());
  const moved = buildGrowthLayout(fixture(), null, { branchOffsets: new Map([['project', { x: 240, y: 20 }]]) });
  const a = new Map(base.nodes.map((n) => [n.id, n]));
  const b = new Map(moved.nodes.map((n) => [n.id, n]));
  assert.equal(b.get('root').x, a.get('root').x);
  assert.equal(b.get('stump').x, a.get('stump').x);
  assert.equal(b.get('project').x, a.get('project').x + 240);
  assert.equal(b.get('live').x, a.get('live').x + 240);
  assert.ok(moved.links.find((l) => l.to === 'live').path.includes(String(b.get('live').x)));
});

test('会话只可折计溯源，不进入生长图节点', () => {
  const tree = fixture();
  tree.nodes.find((n) => n.id === 'session').parentId = 'project';
  const layout = buildGrowthLayout(tree);
  assert.ok(!layout.nodes.some((n) => n.id === 'session'));
  assert.ok(layout.nodes.some((n) => n.type === 'fold' && n.meta.foldedItems));
});
