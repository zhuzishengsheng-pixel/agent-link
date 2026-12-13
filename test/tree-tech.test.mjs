// 竖向科技树（tree-tech.js）契约测试：向上生长、圆角卡片不重叠、展开语义、纯函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, '..', 'panel', 'public', 'tree-tech.js');
const mod = await import(pathToFileURL(FILE).href);
const { buildLayout, buildLayeredLayout, buildGrowthLayout, buildGrowthProjectLayout, displayTitle } = mod;

function makeRelTree() {
  return {
    layoutMode: 'relations',
    nodes: [
      { id: 'h:root', parentId: null, type: 'root', title: '技术树', children: ['h:g:trunk', 'h:g:free', 'h:g:ext'] },
      { id: 'h:g:trunk', parentId: 'h:root', type: 'group', role: 'band', band: 'trunk', title: '主干', children: ['p:comm', 'p:w4', 'p:wf', 'p:panel', 'p:al', 'p:ops'] },
      { id: 'h:g:free', parentId: 'h:root', type: 'group', role: 'band', band: 'free', title: '独立', children: ['p:disk'] },
      { id: 'h:g:ext', parentId: 'h:root', type: 'group', role: 'band', band: 'ext', title: '外援', children: ['p:aid'] },
      { id: 'p:comm', parentId: 'h:g:trunk', type: 'project', kind: 'platform', order: 5, title: 'COMM', fullTitle: '三实例通信（COMM）', children: [] },
      { id: 'p:w4', parentId: 'h:g:trunk', type: 'project', kind: 'platform', order: 6, title: 'W4', fullTitle: '跨端桥（W4）', dependsOn: ['三实例通信（COMM）'], children: [] },
      { id: 'p:wf', parentId: 'h:g:trunk', type: 'project', kind: 'platform', order: 2, title: 'WF', fullTitle: '三实例工作流（WF）', dependsOn: ['三实例通信（COMM）'], children: [] },
      { id: 'p:panel', parentId: 'h:g:trunk', type: 'project', kind: 'platform', order: 4, title: 'PANEL', fullTitle: '管理面板（PANEL）', dependsOn: ['三实例通信（COMM）'], inheritedInto: ['agent-link'], retired: true, children: [] },
      { id: 'p:al', parentId: 'h:g:trunk', type: 'project', kind: 'platform', order: 1, title: 'agent-link', fullTitle: 'agent-link', dependsOn: ['三实例通信（COMM）', '跨端桥（W4）', '三实例工作流（WF）', '管理面板（PANEL）'], children: [] },
      { id: 'p:ops', parentId: 'h:g:trunk', type: 'project', kind: 'platform', order: 21, title: 'Ops', fullTitle: '运行体系与自动化（Ops）', dependsOn: ['agent-link'], children: [] },
      { id: 'p:disk', parentId: 'h:g:free', type: 'project', kind: 'platform', order: 3, title: '磁盘卫生', fullTitle: '磁盘卫生', children: [] },
      { id: 'p:aid', parentId: 'h:g:ext', type: 'project', kind: 'tool', order: 21, title: 'Aider', fullTitle: 'Aider repo-map（外援参考）', origin: { kind: 'external' }, children: [] },
    ],
  };
}

function makeTree() {
  return {
    roots: ['root'],
    nodes: [
      { id: 'root', parentId: null, type: 'root', title: '全部工作' },
      { id: 'g:main', parentId: 'root', type: 'group', title: '主线 · 2 个项目', groupKind: 'main', children: ['p:a', 'p:b'] },
      { id: 'g:done', parentId: 'root', type: 'group', title: '已收束 · 1 个项目', groupKind: 'done', children: ['p:c'] },
      { id: 'p:a', parentId: 'g:main', type: 'project', title: '甲项目', children: ['i:a1'] },
      { id: 'p:b', parentId: 'g:main', type: 'project', title: '乙项目', children: [] },
      { id: 'p:c', parentId: 'g:done', type: 'project', title: '丙项目', children: [] },
      { id: 'i:a1', parentId: 'p:a', type: 'iteration', title: '会话备注（2026-10）', children: ['t:1', 't:2'] },
      { id: 't:1', parentId: 'i:a1', type: 'task', title: '任务一', status: 'done', children: [] },
      { id: 't:2', parentId: 'i:a1', type: 'task', title: '任务二', status: 'pending', children: [] },
    ],
  };
}

test('向上生长：根在 y=0，子节点 y 更小（屏幕上方）', () => {
  const layout = buildLayout(makeTree(), new Set(['root', 'g:main', 'p:a', 'i:a1']));
  const by = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(by.get('root').y, 0);
  for (const n of layout.nodes) {
    if (n.parentId == null) continue;
    assert.ok(n.y < by.get(n.parentId).y, n.id + ' 应在父节点上方');
    assert.equal(n.depth, by.get(n.parentId).depth + 1);
  }
});

test('卡片不重叠：任意两个节点的矩形不相交（含不同层）', () => {
  const layout = buildLayout(makeTree(), new Set(['root', 'g:main', 'g:done', 'p:a', 'p:b', 'p:c', 'i:a1']));
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      const overlap = Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h;
      assert.equal(overlap, false, a.id + ' 与 ' + b.id + ' 的卡片重叠');
    }
  }
});

test('展开集合决定可见节点；收起后子树消失', () => {
  const tree = makeTree();
  const closed = buildLayout(tree, new Set());
  assert.deepEqual(closed.nodes.map((n) => n.id), ['root']);
  const groups = buildLayout(tree, new Set(['root']));
  assert.deepEqual(groups.nodes.map((n) => n.id).sort(), ['g:done', 'g:main', 'root'].sort());
  const deep = buildLayout(tree, new Set(['root', 'g:main', 'p:a', 'i:a1']));
  assert.ok(deep.nodes.some((n) => n.id === 't:2'));
  assert.ok(!deep.nodes.some((n) => n.id === 'p:c'), '未展开的 done 分组下不应出现项目');
});

test('连线：正交折线（竖-横-竖），不用曲线', () => {
  const layout = buildLayout(makeTree(), new Set(['root', 'g:main', 'g:done', 'p:a', 'p:b', 'p:c', 'i:a1']));
  assert.equal(layout.links.length, layout.nodes.length - 1);
  for (const l of layout.links) {
    assert.match(l.path, /^M /);
    assert.ok(l.path.includes(' L '), '应是 L 折线：' + l.path);
    assert.ok(!l.path.includes(' C '), '科技树不用曲线：' + l.path);
  }
});

test('兄弟太多时折行：不超过 3 个一行，行内/行间都不重叠', () => {
  const nodes = [
    { id: 'root', parentId: null, type: 'root', title: '全部' },
    { id: 'g', parentId: 'root', type: 'group', title: '组', children: ['a', 'b', 'c', 'd', 'e', 'f', 'g1'] },
  ];
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g1']) nodes.push({ id, parentId: 'g', type: 'project', title: id, children: [] });
  const layout = buildLayout({ roots: ['root'], nodes }, new Set(['root', 'g']));
  const leaves = layout.nodes.filter((n) => n.depth === 2);
  const rows = new Map();
  for (const n of leaves) {
    const key = Math.round(n.y);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(n);
  }
  assert.equal(rows.size, 3, '7 个叶子应折成 3 行');
  for (const arr of rows.values()) assert.ok(arr.length <= 3, '每行最多 3 个');
  for (let i = 0; i < leaves.length; i += 1) {
    for (let j = i + 1; j < leaves.length; j += 1) {
      const a = leaves[i];
      const b = leaves[j];
      assert.equal(Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h, false, a.id + ' 与 ' + b.id + ' 重叠');
    }
  }
});

test('纯函数：不改入参、不消耗 expandedSet；数组与 Set 等价', () => {
  const tree = makeTree();
  const snap = JSON.stringify(tree);
  const exp = new Set(['root', 'g:main']);
  const a = buildLayout(tree, exp);
  assert.equal(JSON.stringify(tree), snap);
  assert.equal(exp.size, 2);
  const b = buildLayout(tree, Array.from(exp));
  assert.deepEqual(a.nodes.map((n) => n.id), b.nodes.map((n) => n.id));
});

test('关系布局：按依赖分层（前置在左、后继在右），PANEL 汇入 agent-link', () => {
  const layout = buildLayeredLayout(makeRelTree());
  assert.equal(layout.links.length, 0, '关系布局不再画父子树边');
  const by = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.ok(by.get('p:comm').x < by.get('p:w4').x, 'COMM 应在 W4 左侧（前置）');
  assert.ok(by.get('p:panel').x < by.get('p:al').x, 'PANEL 应在 agent-link 左侧（前置）');
  assert.ok(by.get('p:al').x < by.get('p:ops').x, 'agent-link 应在 Ops 左侧（前置）');
  const kinds = layout.relationLinks.map((l) => l.kind + ':' + l.from + '>' + l.to);
  assert.ok(kinds.includes('dep:p:comm>p:al'), 'COMM→agent-link 应有实线依赖');
  assert.ok(kinds.includes('dep:p:panel>p:al'), 'PANEL→agent-link 应有依赖边');
  assert.ok(kinds.includes('inh:p:panel>p:al'), 'PANEL→agent-link 应有虚线汇入');
  assert.ok(kinds.includes('dep:p:w4>p:al') && kinds.includes('dep:p:wf>p:al'), 'W4/WF 应汇入 agent-link');
  for (const l of layout.relationLinks) {
    assert.match(l.path, /^M /);
    assert.ok(l.path.includes(' C ') || l.path.includes(' L '), '关系边应有路径段：' + l.path);
  }
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      const overlap = Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h;
      assert.equal(overlap, false, a.id + ' 与 ' + b.id + ' 的卡片重叠');
    }
  }
});

test('关系布局：独立项目在下方且不连线，外援单独成段', () => {
  const layout = buildLayeredLayout(makeRelTree());
  const by = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.ok(by.get('p:disk').y > by.get('p:al').y, '独立项目应放在主干下方');
  assert.ok(by.get('p:aid').x < by.get('p:disk').x, '外援段应在独立段左侧（侧边源头）');
  assert.ok(!layout.relationLinks.some((l) => l.from === 'p:aid' || l.to === 'p:aid'), '无据外援不连线');
  assert.ok(!layout.relationLinks.some((l) => l.from === 'p:disk' || l.to === 'p:disk'), '独立项目无关系边');
});

test('关系布局：同实例才连线，跨实例不画边', () => {
  const nodes = [
    { id: 'agg:a', parentId: null, type: 'group', role: 'instance', instance: 'a', title: '实例A', children: [] },
    { id: 'agg:b', parentId: null, type: 'group', role: 'instance', instance: 'b', title: '实例B', children: [] },
    { id: 'a::p1', parentId: 'agg:a', type: 'project', instance: 'a', title: 'A1', fullTitle: 'A1', children: [] },
    { id: 'a::p2', parentId: 'agg:a', type: 'project', instance: 'a', title: 'A2', fullTitle: 'A2', dependsOnIds: ['a::p1'], children: [] },
    { id: 'b::p1', parentId: 'agg:b', type: 'project', instance: 'b', title: 'B1', fullTitle: 'B1', dependsOnIds: ['a::p1'], children: [] },
  ];
  const layout = buildLayeredLayout({ layoutMode: 'relations', nodes });
  assert.equal(layout.relationLinks.length, 1, '只应保留同实例的 A1→A2');
  assert.equal(layout.relationLinks[0].from, 'a::p1');
  assert.equal(layout.relationLinks[0].to, 'a::p2');
});

test('会话备注在卡片上显示为「会话记录」，不再是看不懂的备注', () => {
  assert.match(displayTitle({ type: 'iteration', title: '会话备注（2026-10）' }, 'i:a1', 12), /^会话记录/);
});

test('项目层卡面显示完整项目名，不沿用缩略 title', () => {
  assert.equal(displayTitle({ type: 'project', projectLayer: true, title: '磁盘卫生', fullTitle: '磁盘卫生（DISK / wsindex）' }, 'p:disk', 32), '磁盘卫生（DISK / wsindex）');
  assert.equal(displayTitle({ type: 'project', title: '磁盘卫生', fullTitle: '磁盘卫生（DISK / wsindex）' }, 'p:disk', 32), '磁盘卫生');
});

test('项目层：20 个真实项目全部可见，状态卡与项目网格不重叠且不画关系边', () => {
  const nodes = [{ id: 'root', parentId: null, type: 'root', title: '全部实例' }];
  for (let i = 0; i < 6; i += 1) nodes.push({ id: 'g' + i, parentId: 'root', type: 'group', instance: 'i' + i, title: '实例 ' + i, children: [], counts: { projects: i === 0 ? 19 : 0, treeProjects: i === 0 ? 19 : 0, sessions: null }, treeUnavailable: i > 1, summary: '项目树不可读 · NO_PANEL（仅可投递）' });
  const projects = [];
  for (let i = 0; i < 20; i += 1) {
    const id = 'p' + i;
    const type = i === 0 ? 'decision' : (i === 1 ? 'stump' : 'project');
    nodes.push({ id, parentId: 'g' + (i % 2), type, instance: 'i' + (i % 2), title: '项目 ' + i, fullTitle: '完整项目名 ' + i, children: [] });
    projects.push({ id, sourceId: id, instance: 'i' + (i % 2), title: '项目 ' + i, fullTitle: '完整项目名 ' + i });
  }
  nodes.push({ id: 'm0', parentId: 'p2', type: 'milestone', instance: 'i0', title: '不应进入项目层', children: [] });
  const tree = { roots: ['root'], nodes, projectLayer: true, projectLayerProjects: projects };
  const layout = buildGrowthProjectLayout(tree);
  assert.equal(layout.nodes.length, 27);
  assert.equal(layout.nodes.filter((n) => projects.some((p) => p.id === n.id)).length, 20);
  assert.ok(!layout.nodes.some((n) => n.type === 'milestone' || n.type === 'fold'));
  assert.equal(layout.relationLinks.length, 0);
  assert.equal(layout.rings.length, 0);
  assert.ok(layout.extent.w <= 1500, '1440 宽可通过适度缩放完整看到项目层');
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      const overlap = Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h;
      assert.equal(overlap, false, a.id + ' 与 ' + b.id + ' 的项目层卡片重叠');
    }
  }
  assert.ok(buildGrowthLayout(tree, null).nodes.some((n) => n.id === 'm0'), '完整支线仍保留技术节点');
});

test('源码约束：无 innerHTML / CDN', () => {
  const src = fs.readFileSync(FILE, 'utf8');
  assert.ok(!/\.innerHTML\s*=/.test(src));
  assert.ok(!/unpkg|jsdelivr|cdnjs/i.test(src));
});

test('搜索索引包含完整项目名，不只缩略 title', () => {
  const src = fs.readFileSync(FILE, 'utf8');
  const compute = src.match(/function computeMatches\(st, query\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(compute, 'computeMatches 必须存在');
  assert.match(compute, /n\.fullTitle/);
});

test('语法：node --check 通过', () => {
  const r = spawnSync(process.execPath, ['--check', FILE], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr || '');
});