import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'panel', 'public');
const techFile = path.join(publicDir, 'tree-tech.js');
const { buildLayout, neighborhoodIds, TreeTech } = await import(pathToFileURL(techFile).href);

function treeWithOrphan() {
  return {
    roots: ['root'],
    nodes: [
      { id: 'root', parentId: null, type: 'root', title: '全部', children: ['p:a'] },
      { id: 'p:a', parentId: 'root', type: 'project', title: '甲项目', children: ['i:a'] },
      { id: 'i:a', parentId: 'p:a', type: 'iteration', title: '轮次', children: ['t:a'] },
      { id: 't:a', parentId: 'i:a', type: 'task', title: '任务', children: [] },
      { id: 'orphan', parentId: 'missing-parent', type: 'task', title: '不可达节点', children: [] },
    ],
    quarantine: { count: 1, items: [{ id: 'orphan', originalParentId: 'missing-parent', reason: 'parent-missing' }] },
  };
}

test('quarantine orphan 不进入 root 图，也不被补成根节点', () => {
  const tree = treeWithOrphan();
  const before = JSON.stringify(tree);
  const layout = buildLayout(tree, new Set(['root', 'p:a', 'i:a']));
  assert.ok(layout.nodes.some((n) => n.id === 't:a'));
  assert.ok(!layout.nodes.some((n) => n.id === 'orphan'));
  assert.equal(JSON.stringify(tree), before);

  const noRoots = { ...tree, roots: [] };
  const fallback = buildLayout(noRoots, new Set(['root', 'p:a', 'i:a']));
  assert.ok(!fallback.nodes.some((n) => n.id === 'orphan'));
});

test('聚焦范围只含当前节点、一跳父/子节点和直接关系节点', () => {
  const layout = {
    nodes: [
      { id: 'root', parentId: null },
      { id: 'project', parentId: 'root' },
      { id: 'iteration', parentId: 'project' },
      { id: 'task', parentId: 'iteration' },
      { id: 'sibling', parentId: 'project' },
      { id: 'related', parentId: null },
    ],
    links: [],
    relationLinks: [{ from: 'related', to: 'project', kind: 'dep' }],
  };
  assert.deepEqual([...neighborhoodIds(layout, 'project')].sort(), ['iteration', 'project', 'related', 'root', 'sibling'].sort());
  assert.deepEqual([...neighborhoodIds(layout, 'task')].sort(), ['iteration', 'task'].sort());
  assert.equal(neighborhoodIds(layout, 'missing').size, 0);
});

test('科技树最小缩放为 55%', () => {
  assert.equal(TreeTech.minZoom, 0.55);
});

test('工作台源码契约：列表主视图、语义表格、非模态检查器、安全文本', () => {
  const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf8');
  assert.match(app, /let treeMode = 'list'/);
  assert.doesNotMatch(app, /selectedId\s*=\s*'root'/);
  assert.match(app, /const q = tree\.quarantine \|\| \{ count: null, items: \[\] \}/);
  assert.match(app, /q\.count == null \? '未知' : q\.count/);
  assert.match(app, /el\('table', 'tree-table'\)/);
  assert.match(app, /\.scope = 'col'/);
  assert.match(app, /\.scope = 'row'/);
  assert.match(html, /<dialog id="tree-detail" popover="manual"/);
  assert.doesNotMatch(app, /\.showModal\s*\(/);
  assert.match(app, /\.showPopover\s*\(/);
  assert.match(app, /function treeDetailIsOpen\(drawer\)/);
  assert.match(app, /event\.key === 'Escape' && treeDetailIsOpen\(drawer\)/);
  assert.match(app, /if \(treeDetailIsOpen\(drawer\)\) hideTreeDetail\(drawer\)/);
  assert.match(app, /const nextToggle = findTreeTrigger\(node\.id\)/);
  assert.match(app, /'tree-col-type tree-col-optional'/);
  assert.match(app, /'tree-col-who tree-col-optional'/);
  assert.match(app, /'tree-col-time tree-col-optional'/);
  assert.match(app, /'tree-col-git tree-col-optional'/);
  assert.match(css, /#tree-detail:not\(\[open\]\):not\(:popover-open\)/);
  assert.match(css, /position: sticky; top: 0/);
  assert.match(css, /@container tree-panel/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /#tree-graph \.tt-node, #tree-graph \.tt-box, #tree-graph \.tt-link/);
  for (const source of [app, html, css]) {
    assert.doesNotMatch(source, /\.innerHTML\s*=|(?<![\w.])eval\s*\(|setInterval\s*\(/);
  }
});

test('工作台源码契约：焦点恢复只选被点 trigger 对应的新可见节点', () => {
  const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const triggerSignature = app.match(/function triggerSignature\(node\) \{[\s\S]*?\n\}/)?.[0] || '';
  const findTreeTrigger = app.match(/function findTreeTrigger\(idOrSignature\) \{[\s\S]*?\n\}/)?.[0] || '';
  const closeTreeDetail = app.match(/function closeTreeDetail\(restoreFocus = true\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(triggerSignature, 'triggerSignature 必须存在');
  assert.ok(findTreeTrigger, 'findTreeTrigger 必须存在');
  assert.ok(closeTreeDetail, 'closeTreeDetail 必须存在');
  assert.match(triggerSignature, /className: node\.getAttribute\('class'\) \|\| ''/);
  assert.match(triggerSignature, /role: node\.getAttribute\('role'\) \|\| ''/);
  assert.match(findTreeTrigger, /if \(node\.dataset\.treeId !== signature\.treeId\) continue;/);
  assert.match(findTreeTrigger, /signature\.className != null/);
  assert.match(findTreeTrigger, /signature\.role != null/);
  assert.match(findTreeTrigger, /if \(node\.getClientRects\(\)\.length === 0\) continue;/);
  assert.ok(findTreeTrigger.indexOf('node.dataset.treeId !== signature.treeId') < findTreeTrigger.indexOf('node.getClientRects()'));
  assert.ok(findTreeTrigger.indexOf('node.getClientRects()') < findTreeTrigger.indexOf('return node'));
  assert.match(closeTreeDetail, /const target = findTreeTrigger\(returnTo\);/);
  assert.doesNotMatch(triggerSignature + findTreeTrigger + closeTreeDetail, /setTimeout\s*\(|setInterval\s*\(/);
});

test('工作台源码契约：quarantine 详情缺字段显示未知', () => {
  const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  assert.match(app, /el\('div', null, '原因：' \+ \(node\.quarantine\.reason \?\? '未知'\)\)/);
  assert.match(app, /el\('div', null, '原 parentId：' \+ \(node\.quarantine\.originalParentId \?\? '未知'\)\)/);
  assert.doesNotMatch(app, /node\.quarantine\.originalParentId \|\| 'null'/);
});

test('科技树源码契约：reduce 直接终态，默认聚合总览，resize 聚焦已有范围', () => {
  const src = fs.readFileSync(techFile, 'utf8');
  assert.match(src, /if \(prefersReducedMotion\(\)\) \{[\s\S]*?st\.view = \{ \.\.\.safe \}/);
  assert.match(src, /new ResizeObserver\(\(\) => \{[\s\S]*?revealBounds\(st\)/);
  const fitView = src.match(/function fitView\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(fitView, /layoutMode === 'relations' && !st\.focusId && !st\.selectedId\) focusOverview\(st\)/);
  assert.match(fitView, /else focusNeighborhood\(/);
  assert.doesNotMatch(src, /const MIN_K = 0\.1/);
});

test('科技树源码契约：关闭详情同步清除选择态与临时聚焦类', () => {
  const src = fs.readFileSync(techFile, 'utf8');
  const selectNode = src.match(/function selectNode\(st, g\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(selectNode, /st\.appSelected = st\.selectedId/);
  assert.match(src, /if \(st\.selectedId == null && relationMode\) applyFocus\(st, null\)/);
});

test('工作台口径契约：头部、实例组与折计卡共用同一计数函数', () => {
  const project = fs.readFileSync(path.join(root, 'client', 'public', 'project.js'), 'utf8');
  const tech = fs.readFileSync(techFile, 'utf8');
  const counter = project.match(/function countObjects\(nodes, declaredSessions = null\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(counter, 'countObjects 必须存在');
  assert.match(counter, /node\.type === 'project' \|\| node\.derivedProject/);
  assert.match(counter, /node\.treeProject\) counts\.treeProjects/);
  assert.match(counter, /node\.sessionId\) counts\.sessionRefs/);
  assert.match(counter, /declaredSessions != null\) counts\.sessions/);
  assert.match(project, /g\.counts = countObjects\(own, declared\)/);
  assert.match(project, /const counts = countObjects\(nodes\)/);
  assert.match(project, /counts: countObjects\(folded\)/);
  assert.match(project, /treeProjects: '各实例 entry\.tree\.nodes/);
  assert.match(project, /projectLayer, projectLayerProjects/);
  assert.match(project, /sessions: aggEntries\(\)\.length > sessionIndexMissing\.length/);
  assert.match(project, /^\s+countObjects,$/m);
  const layered = tech.match(/export function buildLayeredLayout\(treeData, expandedSet, opts = \{\}\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(layered, /typeof opts\.countObjects === 'function' \? opts\.countObjects : countTreeObjects/);
  assert.match(tech, /const counts = countObjects\(kids\)/);
  assert.match(tech, /m\.counts = kind === 'foldsess' \? \{ sessions: counts\.sessions \} : \{ projects: counts\.projects \}/);
  assert.match(tech, /'data-tree-id': n\.id/);
});

test('语法：app.js 与 tree-tech.js 的 node --check 通过', () => {
  for (const file of [path.join(publicDir, 'app.js'), techFile]) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || file);
  }
});
