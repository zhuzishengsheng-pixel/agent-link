// 判据：投影可重放——删掉 tree.json，凭 entries + registry 必须重建出同一组节点 id。
// 这条不测字节相等（生成时间会变），只测「结构是否可复现」，这正是"可重放"的含义。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildTree, writeTree, renderOutline } from '#core/tree.mjs';

const HAS_GIT = (() => {
  try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; }
})();
const SKIP = HAS_GIT ? false : '本机没有 git 可执行文件，跳过需要固定落点的用例';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-replay-'));
}

function registry(root) {
  const p = path.join(root, 'registry.md');
  fs.writeFileSync(p, [
    '# 重放测试台账',
    '',
    '| 任务 | 阶段 | 角色 | sessionId | workspace / 根 | 合同 | 产物 | verifier | 更新时间 |',
    '|---|---|---|---|---|---|---|---|---|',
    `| R1 | done | Manager | \`aaaa1111-9cbf\` | \`x\` / \`${root}\` | — | — | — | 2026-10-26T02:50:00+08:00 |`,
    `| R2 | running | Worker | \`bbbb2222-feb2\` | \`y\` / \`${root}\` | — | — | — | 2026-10-26T03:50:00+08:00 |`,
    '',
  ].join('\n'), 'utf8');
  return p;
}

async function buildAt(home, root) {
  const { tree } = await buildTree({
    registryMd: registry(root), repo: root, treeHomeDir: home,
    entriesHome: home, withGit: false,
  });
  return tree;
}

const idsOf = (tree) => (tree.nodes || []).map((n) => n.id).sort();

test('删掉投影再重建：节点 id 集合与计数完全一致', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'entries.jsonl'), [
    JSON.stringify({ v: 1, at: '2026-12-12T00:00:00.000Z', action: 'add', type: 'project', id: 'p:重放', title: '重放项目', provenance: { who: 'workbuddy', source: 'test', at: '2026-12-12T00:00:00.000Z' } }),
    JSON.stringify({ v: 1, at: '2026-12-12T00:00:01.000Z', action: 'add', type: 'iteration', id: 'p:重放/i:甲', parentId: 'p:重放', title: '甲', provenance: { who: 'workbuddy', source: 'test', at: '2026-12-12T00:00:01.000Z' } }),
    JSON.stringify({ v: 1, at: '2026-12-12T00:00:02.000Z', action: 'add', type: 'task', id: 'p:重放/i:甲/t:1', parentId: 'p:重放/i:甲', title: '任务一', status: 'done', provenance: { who: 'workbuddy', source: 'test', at: '2026-12-12T00:00:02.000Z' } }),
    '',
  ].join('\n'), 'utf8');

  const first = await buildAt(home, root);
  const w1 = await writeTree(first, { home, commit: true });
  assert.equal(w1.ok, true, JSON.stringify(w1.git));
  const ids1 = idsOf(first);
  const outline1 = renderOutline(first);

  // 删掉投影与大纲，只留事实源
  fs.rmSync(path.join(home, 'tree.json'));
  fs.rmSync(path.join(home, 'README.md'));

  const second = await buildAt(home, root);
  assert.deepEqual(idsOf(second), ids1, '节点 id 集合必须一致');
  assert.equal(second.counts.total, first.counts.total);
  assert.equal(second.counts.tasks, first.counts.tasks);
  // 快照元信息（生成时间、增量事件流水位）本来就属于"这一次"，不参与可重放比较；正文必须一致。
  const strip = (s) => s.split('\n')
    .filter((l) => !l.startsWith('> 生成时间：') && !l.startsWith('> 增量事件流：'))
    .join('\n');
  assert.equal(strip(renderOutline(second)), strip(outline1), '人读正文同样可重放');
});

test('entries 追加后重建：旧节点不丢、新节点出现（只前进不漂移）', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  const base = {
    v: 1, action: 'add', type: 'task', parentId: 'p:x/i:y', title: 'T',
    provenance: { who: 'workbuddy', source: 'test' },
  };
  fs.writeFileSync(path.join(home, 'entries.jsonl'), [
    JSON.stringify({ ...base, at: '2026-12-12T00:00:00.000Z', id: 'p:x/i:y/t:1', title: '一' }),
    '',
  ].join('\n'), 'utf8');
  const first = await buildAt(home, root);
  const before = new Set(idsOf(first));

  fs.appendFileSync(path.join(home, 'entries.jsonl'), `${JSON.stringify({ ...base, at: '2026-12-12T00:00:01.000Z', id: 'p:x/i:y/t:2', title: '二' })}\n`);
  const second = await buildAt(home, root);
  const after = new Set(idsOf(second));
  for (const id of before) assert.ok(after.has(id), `旧节点丢失：${id}`);
  assert.ok(after.size > before.size, '追加后应出现新节点');
});
