import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGrowthLayout, subtreeIds, isGrowthBranchRoot } from '../panel/public/tree-tech.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const techFile = path.join(root, 'panel', 'public', 'tree-tech.js');
const cssFile = path.join(root, 'panel', 'public', 'tree.css');
const src = fs.readFileSync(techFile, 'utf8');
const css = fs.readFileSync(cssFile, 'utf8');

function growthTree() {
  return {
    roots: ['root'], layoutMode: 'growth',
    nodes: [
      { id: 'root', parentId: null, type: 'root', title: '愿景', children: ['a', 'b'] },
      { id: 'a', parentId: 'root', type: 'project', title: '支线 A', children: ['a1'] },
      { id: 'a1', parentId: 'a', type: 'milestone', title: '叶 A1', children: ['a2'] },
      { id: 'a2', parentId: 'a1', type: 'deliverable', title: '叶 A2', children: [] },
      { id: 'b', parentId: 'root', type: 'project', title: '支线 B', children: ['b1'] },
      { id: 'b1', parentId: 'b', type: 'milestone', title: '叶 B1', children: [] },
    ],
  };
}

test('D9-1 支线独立保留递归子树，偏移只作用于该支线', () => {
  const base = buildGrowthLayout(growthTree());
  const moved = buildGrowthLayout(growthTree(), null, { branchOffsets: new Map([['a', { x: 180, y: 0 }]]) });
  assert.deepEqual([...subtreeIds(base, 'a')].sort(), ['a', 'a1', 'a2']);
  const before = new Map(base.nodes.map((n) => [n.id, n]));
  const after = new Map(moved.nodes.map((n) => [n.id, n]));
  assert.equal(after.get('a').x, before.get('a').x + 180);
  assert.equal(after.get('a2').x, before.get('a2').x + 180);
  assert.equal(after.get('b').x, before.get('b').x);
  assert.equal(after.get('root').x, before.get('root').x);
});

test('D9-2 仅独立支线框提供专用拖拽手柄，主指针起手', () => {
  for (const type of ['project', 'decision', 'milestone', 'deliverable']) assert.equal(isGrowthBranchRoot({ type }), true, type);
  for (const type of ['root', 'group', 'fold', 'stump', 'label']) assert.equal(isGrowthBranchRoot({ type }), false, type);
  const focus = src.match(/function focusNeighborhood\(st, id\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(focus, /if \(growthMode && !isGrowthBranchRoot\(st\.layoutById\.get\(targetId\)\)\) \{[\s\S]*?st\.branchRootId = null;[\s\S]*?applyFocus\(st, null\);[\s\S]*?updateBranchFrame\(st\);[\s\S]*?return;/);
  const frame = src.match(/function updateBranchFrame\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(frame, /const id = st\.branchRootId/);
  assert.match(frame, /tt-branch-handle/);
  assert.match(frame, /if \(e\.pointerType === 'mouse' && e\.button !== 0\) return;/);
  assert.match(frame, /handle\.setPointerCapture\(e\.pointerId\)/);
  assert.match(frame, /st\.root\.classList\.add\('tt-growth-sync'\)/);
  assert.match(frame, /handle\.addEventListener\('lostpointercapture'/);
  assert.ok(!/addEventListener\('pointerdown'.*tt-box/s.test(frame));
});

test('D9-3 抬起、取消与失焦都结束拖拽，拖拽不触发节点点击', () => {
  assert.match(src, /window\.addEventListener\('pointerup',[\s\S]*?finishGrowthDrag\(st(?:, true)?\)/);
  assert.match(src, /window\.addEventListener\('pointercancel',[\s\S]*?finishGrowthDrag\(st(?:, true)?\)/);
  assert.match(src, /window\.addEventListener\('blur', \(\) => finishGrowthDrag\(st\)\)/);
  assert.match(src, /st\.suppress = true;[\s\S]*?setTimeout\(\(\) => \{ st\.suppress = false; \}, 30\)/);
  assert.match(src, /growthClickGuard = \{ x: drag\.lastX, y: drag\.lastY/);
  assert.match(src, /el\.addEventListener\('click',[\s\S]*?growthClickGuard[\s\S]*?stopImmediatePropagation\(\)[\s\S]*?\}, true\)/);
  assert.match(src, /el\.addEventListener\('click',[\s\S]*?if \(st\.suppress\) return;/);
  assert.equal((src.match(/render\(st\.container, st\.treeData, \{ \.\.\.st\.opts, selectedId: st\.selectedId \}\);/g) || []).length, 2);
});

test('D9-4 坐标只写命名空间视图态，全局复位清空 offsets 与持久态', () => {
  assert.match(src, /const GROWTH_VIEW_KEY = 'agent-link-tree-growth-view-v1'/);
  const save = src.match(/function saveGrowthView\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(save, /treeKey: growthViewKey\(st\.treeData\)/);
  assert.match(save, /offsets, view: st\.view/);
  assert.doesNotMatch(save, /treeKey: st\.treeKey/);
  assert.match(src, /st\.growthSaved && st\.growthSaved\.treeKey === key/);
  const active = src.match(/function activeGrowthOffsets\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(active, /const id = st\.branchRootId/);
  assert.match(active, /new Map\(\[\[id, offset\]\]\)/);
  assert.match(src, /branchOffsets: activeGrowthOffsets\(st\)/);
  const reset = src.match(/function resetGrowthOffsets\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(reset, /st\.growthOffsets = new Map\(\)/);
  assert.match(reset, /localStorage\.removeItem\(GROWTH_VIEW_KEY\)/);
  assert.match(reset, /selectedId: null/);
  const overview = src.match(/function focusGrowthOverview\(st, fitAll\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(overview, /resetGrowthOffsets\(st\)/);
});

test('D9-5 相机使用 easeOut 220ms，reduce 时瞬时到位', () => {
  const focus = src.match(/function focusNeighborhood\(st, id\) \{[\s\S]*?\n\}/)?.[0] || '';
  const focusNodes = src.match(/function focusNodes\(st\) \{[\s\S]*?\n\}/)?.[0] || '';
  const overview = src.match(/function focusGrowthOverview\(st, fitAll\) \{[\s\S]*?\n\}/)?.[0] || '';
  const animate = src.match(/function animateView\(st, target, ms\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(src, /const GROWTH_ISOLATE_MAX_K = Math\.min\(1\.6, MAX_K\)/);
  assert.match(focus, /const maxK = growthMode \? \(scope\.size <= 1 \? 1 : GROWTH_ISOLATE_MAX_K\) : MAX_K;/);
  assert.match(focus, /clamp\(Math\.min\(availW \/ bounds\.bw, availH \/ bounds\.bh\), MIN_K, maxK\)/);
  assert.match(focus, /if \(!growthMode\) \{[\s\S]*?let ancestor = st\.layoutById\.get\(targetId\)/);
  assert.match(focusNodes, /const id = st\.branchRootId;/);
  assert.doesNotMatch(focusNodes, /st\.selectedId \|\| st\.focusId \|\| st\.branchRootId/);
  assert.match(focus, /animateView\(st, target, 220\)/);
  assert.match(overview, /animateView\(st, target, 220\)/);
  assert.match(animate, /const e = easeOut\(t\)/);
  assert.match(animate, /if \(t < 1 && frames < 180\)/);
  assert.match(animate, /if \(prefersReducedMotion\(\)\) \{[\s\S]*?st\.view = \{ \.\.\.safe \}/);
});

test('D9-6 无关节点与边保留 DOM，0.2s 淡出且禁用指针', () => {
  assert.match(src, /el\.g\.classList\.toggle\('tt-unrelated'/);
  assert.match(src, /link\.el\.classList\.toggle\('tt-unrelated'/);
  assert.match(src, /rec\.el\.classList\.toggle\('tt-unrelated'/);
  assert.match(css, /\.tt-node \{ transition: transform \.22s[^}]+opacity \.2s ease; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.tt-svg\.tt-growth-sync \.tt-node \{ transition: opacity \.2s ease; \}\s*\}/);
  assert.match(src, /st\.root\.classList\.remove\('tt-growth-sync'\)/);
  assert.match(css, /\.tt-rel \{[\s\S]*?transition: opacity \.2s ease/);
  assert.match(css, /\.tt-node\.tt-unrelated, \.tt-link\.tt-unrelated \{ opacity: 0 !important; pointer-events: none; \}/);
  assert.match(css, /\.tt-rel\.tt-unrelated \{ opacity: 0 !important; pointer-events: none; \}/);
});

test('D9-7 新边按全长描线，380ms 指定缓动归零', () => {
  assert.match(src, /const len = el\.getTotalLength\(\)/);
  assert.match(src, /el\.style\.strokeDasharray = String\(len\)/);
  assert.match(src, /el\.style\.strokeDashoffset = String\(len\)/);
  assert.match(src, /el\.style\.transition = 'stroke-dashoffset 380ms cubic-bezier\(\.22,\.85,\.25,1\)'/);
  assert.match(src, /requestAnimationFrame\(\(\) => \{ el\.style\.strokeDashoffset = '0'; \}\)/);
});
