// 读侧新鲜度契约：读入口必须说清「这是哪一次快照」，并在项目 HEAD 与仓库当前 HEAD 不一致时标过期。
// 判据全部可机检，且遵循 B4：取不到就 unknown，绝不用时间或文件名猜。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectFreshness, treeFreshness, resetFreshnessCache } from '#core/tree-freshness.mjs';
import { listProjectsFromTree, listTasksFromTree } from '#core/tree-store.mjs';
import { recordingState, runningState } from '#identity/self-check.mjs';

const HAS_GIT = (() => {
  try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; }
})();
const SKIP = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

const project = (over = {}) => ({ type: 'project', id: 'p:x', title: 'X', ...over });

test('单个项目：recordedHead 与当前 HEAD 一致 → fresh', () => {
  const p = project({ gitPath: 'C:/repo', git: { head: 'aaa' } });
  const f = projectFreshness(p, { resolveHead: () => ({ state: 'known', head: 'aaa' }) });
  assert.equal(f.state, 'fresh');
  assert.equal(f.recordedHead, 'aaa');
  assert.equal(f.currentHead, 'aaa');
});

test('单个项目：HEAD 前进 → stale（这是"视图过期"的唯一判据）', () => {
  const p = project({ gitPath: 'C:/repo', git: { head: 'aaa' } });
  const f = projectFreshness(p, { resolveHead: () => ({ state: 'known', head: 'bbb' }) });
  assert.equal(f.state, 'stale');
  assert.equal(f.recordedHead, 'aaa');
  assert.equal(f.currentHead, 'bbb');
});

test('单个项目：拿不到 HEAD 就 unknown，不判 stale（不猜）', () => {
  const p = project({ gitPath: 'C:/repo', git: { head: 'aaa' } });
  const f = projectFreshness(p, { resolveHead: () => ({ state: 'unknown', head: null, reason: 'not-a-repo' }) });
  assert.equal(f.state, 'unknown');
  assert.equal(f.reason, 'not-a-repo');

  assert.equal(projectFreshness(project({ git: { head: 'aaa' } })).state, 'unknown', '没有 repo 路径 → unknown');
  assert.equal(projectFreshness(project({ gitPath: 'C:/repo' })).state, 'unknown', '没有记录 HEAD → unknown');
});

test('整树：snapshotAgeMs 可算，stale 三态正确', () => {
  const tree = {
    generatedAt: '2026-12-12T00:00:00.000Z',
    nodes: [
      project({ id: 'p:a', gitPath: 'a', git: { head: '1' } }),
      project({ id: 'p:b', gitPath: 'b', git: { head: '2' } }),
      project({ id: 'p:c', git: { head: '3' } }),
    ],
  };
  const now = Date.parse('2026-12-12T00:00:10.000Z');
  const stale = treeFreshness(tree, {
    now,
    resolveHead: (repo) => (repo === 'a' ? { state: 'known', head: '9' } : { state: 'known', head: '2' }),
  });
  assert.equal(stale.snapshotAt, '2026-12-12T00:00:00.000Z');
  assert.equal(stale.snapshotAgeMs, 10000);
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.staleProjects, ['p:a']);
  assert.deepEqual(stale.unknownProjects, ['p:c']);

  const fresh = treeFreshness(tree, {
    now,
    resolveHead: (repo) => ({ state: 'known', head: repo === 'a' ? '1' : '2' }),
  });
  assert.equal(fresh.stale, false);

  const allUnknown = treeFreshness({ generatedAt: tree.generatedAt, nodes: [project({ id: 'p:c' })] }, { now });
  assert.equal(allUnknown.stale, null, '一个都判定不出来 → null，不冒充 fresh');
});

test('读入口真的带 snapshotAt 与项目级 freshness', { skip: SKIP }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-fresh-'));
  const home = path.join(root, 'tree');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const g = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  g(['init']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g(['add', '-A']);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'one']);
  const realHead = g(['rev-parse', 'HEAD']).stdout.trim();
  assert.ok(realHead);

  const tree = {
    version: 1,
    generatedAt: '2026-12-12T00:00:00.000Z',
    entries: { lines: 3, folded: 3 },
    counts: { total: 3, projects: 2 },
    nodes: [
      { id: 'root', type: 'root', children: ['p:a', 'p:b'] },
      { id: 'p:a', type: 'project', title: '有仓库的项目', parentId: 'root', children: [], gitPath: repo, git: { head: 'deadbeef' } },
      { id: 'p:b', type: 'project', title: '没仓库的项目', parentId: 'root', children: [], git: null },
    ],
  };
  fs.writeFileSync(path.join(home, 'tree.json'), `${JSON.stringify(tree, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(home, 'entries.jsonl'), '{"a":1}\n{"a":2}\n{"a":3}\n', 'utf8');

  const prevEnv = process.env.AGENT_LINK_TREE_HOME;
  process.env.AGENT_LINK_TREE_HOME = home;
  resetFreshnessCache();
  try {
    const list = await listProjectsFromTree();
    assert.equal(list.ok, true, JSON.stringify(list.error || {}));
    assert.equal(list.snapshotAt, tree.generatedAt, '读入口必须带快照时间');
    assert.ok(Number.isInteger(list.snapshotAgeMs) && list.snapshotAgeMs >= 0);
    assert.equal(list.stale, true);
    assert.deepEqual(list.staleProjects, ['p:a']);
    const a = list.projects.find((p) => p.id === 'p:a');
    assert.equal(a.freshness.state, 'stale');
    assert.equal(a.freshness.recordedHead, 'deadbeef');
    assert.equal(a.freshness.currentHead, realHead);
    const b = list.projects.find((p) => p.id === 'p:b');
    assert.equal(b.freshness.state, 'unknown');

    const tasks = await listTasksFromTree({ project: 'p:a' });
    assert.equal(tasks.ok, true, JSON.stringify(tasks.error || {}));
    assert.equal(tasks.snapshotAt, tree.generatedAt);
    assert.equal(tasks.freshness.state, 'stale');
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_LINK_TREE_HOME;
    else process.env.AGENT_LINK_TREE_HOME = prevEnv;
    resetFreshnessCache();
  }
});

test('记账机制：代码 HEAD 前进但 entries 没增 → unrecorded（自检据此判红）', { skip: SKIP }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-rec-'));
  const home = path.join(root, 'tree');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const g = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  g(['init']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  g(['add', '-A']);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'one']);
  const head1 = g(['rev-parse', 'HEAD']).stdout.trim();

  fs.writeFileSync(path.join(home, 'entries.jsonl'), '{"a":1}\n{"a":2}\n', 'utf8');
  const tree = (head, lines) => ({ repo: { path: repo, git: { head } }, entries: { lines } });

  // 一致：head 没动、行数没动 → 不算缺口
  const same = recordingState(tree(head1, 2), home);
  assert.equal(same.state, 'known');
  assert.equal(same.unrecorded, false);

  // 代码前进、entries 没增 → 有劳动未记账
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  g(['add', '-A']);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'two']);
  const head2 = g(['rev-parse', 'HEAD']).stdout.trim();
  assert.notEqual(head2, head1);
  const gap = recordingState(tree(head1, 2), home);
  assert.equal(gap.state, 'known');
  assert.equal(gap.unrecorded, true);
  assert.equal(gap.currentHead, head2);
  assert.match(String(gap.note), /有劳动未记账/);

  // entries 增了 → 认为已记录（缺口消失）
  fs.appendFileSync(path.join(home, 'entries.jsonl'), '{"a":3}\n');
  assert.equal(recordingState(tree(head1, 2), home).unrecorded, false);

  // 读不到 entries → unmeasurable，不判红
  fs.rmSync(path.join(home, 'entries.jsonl'));
  assert.equal(recordingState(tree(head1, 2), home).state, 'unknown');
});

test('开工/收工配对：running 超 72h 提醒、超 720h 判红，不改任何状态', () => {
  const now = Date.parse('2026-12-13T00:00:00.000Z');
  const at = (h) => new Date(now - h * 3600000).toISOString();
  const tree = {
    nodes: [
      { id: 't:1', type: 'task', status: 'running', updatedAt: at(1) },
      { id: 't:2', type: 'task', status: 'running', updatedAt: at(100) },
      { id: 't:3', type: 'task', status: 'running', updatedAt: at(1000) },
      { id: 't:4', type: 'task', status: 'done', updatedAt: at(5000) },
    ],
  };
  const s = runningState(tree, { now });
  assert.equal(s.count, 3);
  assert.equal(s.staleCount, 2, '100h 与 1000h 都超过 72h');
  assert.equal(s.criticalCount, 1, '只有 1000h 超过 720h');
  assert.deepEqual(s.items.map((i) => i.id), ['t:3'], 'critical 优先列出');
  assert.match(s.note, /没收口/);

  const clean = runningState({ nodes: [{ id: 't:9', type: 'task', status: 'running', updatedAt: at(2) }] }, { now });
  assert.equal(clean.staleCount, 0);
  assert.equal(clean.note, null);
  assert.equal(runningState(null).state, 'unknown');
});
