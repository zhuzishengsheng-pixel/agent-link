import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  applyFreeOffsets,
  buildGrowthLayout,
  buildGrowthMapLayout,
  buildGrowthNavigationLayout,
  buildGrowthProjectLayout,
  routeOrthogonalLink,
  segmentIntersectsRect,
  subtreeIds,
} from '../panel/public/tree-tech.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'panel', 'public', 'tree-tech.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'panel', 'public', 'tree.css'), 'utf8');

function growthTree() {
  return {
    roots: ['root'], layoutMode: 'growth', growthViewId: 'focused-fixture',
    nodes: [
      { id: 'root', parentId: null, type: 'root', title: '全部实例', children: ['g:a', 'g:b'] },
      { id: 'g:a', parentId: 'root', type: 'group', instance: 'a', title: '实例 A', children: ['p:a', 'p:b', 'fold:a'] },
      { id: 'p:a', parentId: 'g:a', type: 'project', instance: 'a', title: '项目 A', children: ['m:a'] },
      { id: 'm:a', parentId: 'p:a', type: 'milestone', instance: 'a', title: '里程碑 A', children: ['d:a'] },
      { id: 'd:a', parentId: 'm:a', type: 'deliverable', instance: 'a', title: '交付 A', children: [] },
      { id: 'p:b', parentId: 'g:a', type: 'project', instance: 'a', title: '项目 B', children: ['m:b'] },
      { id: 'm:b', parentId: 'p:b', type: 'milestone', instance: 'a', title: '里程碑 B', children: [] },
      { id: 'fold:a', parentId: 'g:a', type: 'fold', instance: 'a', title: '其他项目', foldedItems: [{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }], children: [] },
      { id: 'g:b', parentId: 'root', type: 'group', instance: 'b', title: '实例 B', children: ['p:c'] },
      { id: 'p:c', parentId: 'g:b', type: 'project', instance: 'b', title: '项目 C', children: [] },
    ],
    growthRelations: [
      { from: 'g:a', to: 'p:a', kind: 'dep' },
      { from: 'p:a', to: 'm:a', kind: 'dep' },
      { from: 'p:b', to: 'm:a', kind: 'inh' },
    ],
  };
}

function projectTree() {
  const nodes = [
    { id: 'root', parentId: null, type: 'root', title: '全部实例' },
    { id: 'g:a', parentId: 'root', type: 'group', instance: 'a', title: '实例 A', children: [] },
    { id: 'g:b', parentId: 'root', type: 'group', instance: 'b', title: '实例 B', children: [] },
  ];
  const projects = [];
  for (let i = 0; i < 6; i += 1) {
    const id = 'p:' + i;
    nodes.push({ id, parentId: i % 2 ? 'g:b' : 'g:a', type: 'project', instance: i % 2 ? 'b' : 'a', title: '项目 ' + i, children: [] });
    projects.push({ id, instance: i % 2 ? 'b' : 'a', title: '项目 ' + i, fullTitle: '完整项目 ' + i });
  }
  return { roots: ['root'], nodes, projectLayer: true, projectLayerProjects: projects };
}

function rectOf(node) {
  return {
    minX: node.x - node.w / 2, minY: node.y - node.h / 2,
    maxX: node.x + node.w / 2, maxY: node.y + node.h / 2,
  };
}

function allLinks(layout) {
  return [...(layout.links || []), ...(layout.relationLinks || [])];
}

function closePoint(actual, expected, tolerance = 1) {
  assert.ok(Math.hypot(actual.x - expected.x, actual.y - expected.y) <= tolerance,
    `${JSON.stringify(actual)} 应在 ${JSON.stringify(expected)} 的 ${tolerance}px 内`);
}

function assertOrthogonalLink(link) {
  assert.ok(Array.isArray(link.points) && link.points.length >= 2, link.from + '→' + link.to + ' 缺少折线点');
  assert.doesNotMatch(link.path, /[CQ]/, link.from + '→' + link.to + ' 不是正交折线');
  for (let i = 1; i < link.points.length; i += 1) {
    const a = link.points[i - 1];
    const b = link.points[i];
    assert.ok(Math.abs(a.x - b.x) < 1e-7 || Math.abs(a.y - b.y) < 1e-7,
      `${link.from}→${link.to} 第 ${i} 段是斜线`);
  }
}

function assertCollisionFree(layout) {
  for (const link of allLinks(layout)) {
    assertOrthogonalLink(link);
    assert.equal(link.collisionFree, true, link.from + '→' + link.to + ' 未找到避障路径');
    for (let i = 1; i < link.points.length; i += 1) {
      for (const node of layout.nodes) {
        assert.equal(segmentIntersectsRect(link.points[i - 1], link.points[i], rectOf(node), 2), false,
          `${link.from}→${link.to} 第 ${i} 段穿过 ${node.id}（2px 容差）`);
      }
    }
  }
}

test('map overview shows the root, instance clusters, folded counts, and responsive columns', () => {
  const layout = buildGrowthMapLayout(growthTree(), { cols: 2 });
  assert.equal(layout.mapOverview, true);
  assert.deepEqual(layout.nodes.map((n) => n.id), ['root', 'g:a', 'g:b']);
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get('root').type, 'root');
  assert.equal(byId.get('g:a').clusterNavigable, true);
  assert.equal(byId.get('g:b').clusterNavigable, true);
  assert.deepEqual(byId.get('g:a').clusterProjects.map((p) => p.id), ['p:a', 'p:b']);
  assert.equal(byId.get('g:a').clusterFolds[0].count, 3);
  assert.equal(byId.get('g:b').clusterProjects[0].id, 'p:c');
  assert.equal(layout.links.length, 2);
  assert.match(source, /clientWidth < 560 \? 1 : \(st\.container\.clientWidth < 900 \? 2 : 3\)/);
  assert.match(css, /@media \(max-width: 599px\)/);
  assert.match(css, /\.tt-minimap \{ right: 8px; bottom: 8px; width: 126px; height: 90px; \}/);
});

test('empty clusters are session-only entries, never tree navigation levels', () => {
  const tree = growthTree();
  tree.nodes = tree.nodes.filter((n) => n.id !== 'p:c');
  tree.nodes.find((n) => n.id === 'g:b').children = [];
  const layout = buildGrowthMapLayout(tree, { cols: 2 });
  const cluster = layout.nodes.find((n) => n.id === 'g:b');
  assert.equal(cluster.mapCluster, true);
  assert.equal(cluster.clusterNavigable, false);
  assert.match(source, /node\.mapCluster && node\.clusterNavigable === false\) return false/);
  assert.match(source, /const sessionOnlyCluster = Boolean\(rendered && rendered\.mapCluster && rendered\.clusterNavigable === false\)/);
  assert.match(source, /const navigated = !sessionOnlyCluster && isMapNavigation\(st\) && navigateGrowthTo\(st, st\.selectedId\)/);
  assert.match(source, /sessionOnly \? '仅看会话清单 →' : '点簇细看 →'/);
  assert.match(source, /sessionOnly \? '仅查看会话清单：' : '查看实例子树：'/);
});

test('single-node navigation and isolate fits never exceed k=1', () => {
  const fit = source.match(/function fitGrowthCurrent\(st, fitAll = false\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(fit, /const maxK = nodes\.length <= 1 \? 1 : MAX_K;/);
  const focus = source.match(/function focusNeighborhood\(st, id\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(focus, /const maxK = growthMode \? \(scope\.size <= 1 \? 1 : GROWTH_ISOLATE_MAX_K\) : MAX_K;/);
});

test('navigation focus keeps the camera anchor, ancestors, and causal parent edges', () => {
  const tree = growthTree();
  const full = applyFreeOffsets(buildGrowthLayout(tree), new Map());
  const before = full.nodes.find((n) => n.id === 'm:a');
  const anchor = { x: before.x + 137, y: before.y - 83 };
  const layout = buildGrowthNavigationLayout(tree, 'm:a', { anchor, freeOffsets: new Map() });
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(layout.navigation, true);
  assert.equal(layout.navFocus, 'm:a');
  closePoint(byId.get('m:a'), anchor, 1e-7);
  assert.deepEqual(new Set(layout.ancestorIds), new Set(['p:a', 'g:a', 'root']));
  for (const id of ['root', 'g:a', 'p:a']) assert.equal(byId.get(id).ancestor, true);
  for (const id of ['m:a', 'd:a']) assert.equal(byId.get(id).ancestor, false);
  for (const [from, to] of [['root', 'g:a'], ['g:a', 'p:a'], ['p:a', 'm:a'], ['m:a', 'd:a']]) {
    assert.ok(layout.links.some((link) => link.from === from && link.to === to), from + '→' + to + ' 父边应保留');
  }
  assert.ok(layout.relationLinks.some((link) => link.from === 'g:a' && link.to === 'p:a' && link.kind === 'dep'));
  assert.ok(layout.relationLinks.some((link) => link.from === 'p:a' && link.to === 'm:a' && link.kind === 'dep'));
  assertCollisionFree(layout);
});

test('free offsets move the whole subtree, keep parent ids, and retain the parent-link endpoints', () => {
  const tree = growthTree();
  const base = buildGrowthLayout(tree);
  const moved = applyFreeOffsets(base, new Map([['p:a', { x: -700, y: 35 }]]));
  const before = new Map(base.nodes.map((n) => [n.id, n]));
  const after = new Map(moved.nodes.map((n) => [n.id, n]));
  for (const id of subtreeIds(base, 'p:a')) {
    closePoint(after.get(id), { x: before.get(id).x - 700, y: before.get(id).y + 35 }, 1e-7);
    assert.equal(after.get(id).parentId, before.get(id).parentId, id + ' 的 parentId 不能改变');
  }
  closePoint(after.get('p:b'), before.get('p:b'), 1e-7);
  closePoint(after.get('p:c'), before.get('p:c'), 1e-7);
  const parent = after.get('g:a');
  const child = after.get('p:a');
  const edge = moved.links.find((link) => link.from === 'g:a' && link.to === 'p:a');
  assert.ok(edge, '父边不能丢失');
  closePoint(edge.points[0], { x: parent.x, y: parent.y - parent.h / 2 }, 1);
  closePoint(edge.points.at(-1), { x: child.x, y: child.y + child.h / 2 }, 1);
  assertCollisionFree(moved);
});

test('empty apply reroutes static links, while reset and free-offset persistence stay isolated', () => {
  const tree = growthTree();
  const base = buildGrowthLayout(tree);
  const snapshot = JSON.stringify(tree);
  const routed = applyFreeOffsets(base, new Map());
  assert.notEqual(routed, base);
  assert.equal(JSON.stringify(tree), snapshot);
  assert.ok(base.links.some((link) => link.path.includes(' C ')), '夹具应确实覆盖旧静态曲线');
  assert.ok(routed.links.every((link) => !link.path.includes(' C ') && link.collisionFree === true));
  assertCollisionFree(routed);

  const store = new Map();
  const sandbox = {
    localStorage: {
      getItem: (key) => store.get(key) || null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    FREE_VIEW_KEY: 'agent-link-tree-free-layout-v1',
    GROWTH_VIEW_KEY: 'agent-link-tree-growth-view-v1',
    growthViewKey: (data) => data.growthViewId,
    clamp: (value, lo, hi) => Math.max(lo, Math.min(hi, value)),
  };
  const save = source.match(/function saveFreeLayout\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  const load = source.match(/function loadFreeLayout\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(save && load);
  vm.runInNewContext(save + '\n' + load + '\nglobalThis.save = saveFreeLayout; globalThis.load = loadFreeLayout;', sandbox);
  const st = { treeData: { layoutMode: 'growth', growthViewId: 'instance-a' }, freeOffsets: new Map([['p:a', { x: 12, y: -8 }]]) };
  sandbox.save(st);
  const raw = JSON.parse(store.get(sandbox.FREE_VIEW_KEY));
  assert.equal(raw.treeKey, 'instance-a');
  assert.deepEqual(raw.offsets['p:a'], { x: 12, y: -8 });
  assert.equal(sandbox.load().treeKey, 'instance-a');
  assert.equal(store.has(sandbox.GROWTH_VIEW_KEY), false, '自由偏移不能写独立支线命名空间');
  assert.match(source, /st\.freeOffsets = new Map\(\)/);
  assert.match(source, /localStorage\.removeItem\(FREE_VIEW_KEY\)/);
  assert.match(source, /st\.freeSaved && st\.freeSaved\.treeKey === key/);
});

test('every static routed segment avoids every card rectangle at 2px tolerance', () => {
  const tree = growthTree();
  const layouts = [
    applyFreeOffsets(buildGrowthLayout(tree), new Map()),
    applyFreeOffsets(buildGrowthProjectLayout(projectTree()), new Map()),
    buildGrowthMapLayout(tree, { cols: 3, freeOffsets: new Map() }),
    buildGrowthNavigationLayout(tree, 'm:a', { anchor: { x: 90, y: -310 }, freeOffsets: new Map() }),
  ];
  for (const layout of layouts) {
    assert.ok(layout.nodes.length > 0);
    assert.ok(allLinks(layout).length > 0);
    assertCollisionFree(layout);
  }
});

test('collision avoidance still passes after representative subtree and cluster free offsets', () => {
  const tree = growthTree();
  const moved = applyFreeOffsets(buildGrowthLayout(tree), new Map([
    ['p:a', { x: -700, y: 20 }],
    ['p:c', { x: 500, y: -30 }],
  ]));
  assertCollisionFree(moved);
  const map = buildGrowthMapLayout(tree, { cols: 2, freeOffsets: new Map([['g:a', { x: -40, y: -220 }]]) });
  assertCollisionFree(map);
});

test('all returned route segments are orthogonal and relation edges expose explicit endpoints', () => {
  const nodes = [
    { id: 'a', x: 0, y: 0, w: 100, h: 40 },
    { id: 'b', x: 260, y: -140, w: 100, h: 40 },
    { id: 'obstacle', x: 130, y: -70, w: 90, h: 50 },
  ];
  const direct = routeOrthogonalLink(nodes[0], nodes[1], { from: 'a', to: 'b', fromSide: 'right', toSide: 'left' }, nodes);
  assertOrthogonalLink(direct);
  closePoint(direct.points[0], { x: 50, y: 0 }, 1e-7);
  closePoint(direct.points.at(-1), { x: 210, y: -140 }, 1e-7);
  assertCollisionFree({ nodes, links: [direct], relationLinks: [] });

  const layout = applyFreeOffsets(buildGrowthLayout(growthTree()), new Map());
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.ok(layout.relationLinks.length > 0);
  for (const link of layout.relationLinks) {
    assertOrthogonalLink(link);
    const from = byId.get(link.from);
    const to = byId.get(link.to);
    closePoint(link.points[0], { x: from.x, y: from.y - from.h / 2 }, 1e-7);
    closePoint(link.points.at(-1), { x: to.x, y: to.y + to.h / 2 }, 1e-7);
  }
});
