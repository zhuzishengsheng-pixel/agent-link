import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';

const prev = {
  home: process.env.AGENT_LINK_HOME,
  tree: process.env.AGENT_LINK_TREE_HOME,
  repo: process.env.AGENT_LINK_REPO,
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-task-truth-'));
process.env.AGENT_LINK_HOME = path.join(root, 'home');
process.env.AGENT_LINK_TREE_HOME = path.join(root, 'home', 'project-tree');
process.env.AGENT_LINK_REPO = path.join(root, 'repo');
fs.mkdirSync(process.env.AGENT_LINK_TREE_HOME, { recursive: true });
fs.mkdirSync(process.env.AGENT_LINK_REPO, { recursive: true });
const s = await import('#core/tree-store.mjs');
const { entriesPath, buildTree, writeTree } = await import('#core/tree.mjs');

test.after(() => {
  for (const [k, v] of Object.entries(prev)) {
    const name = k === 'home' ? 'AGENT_LINK_HOME' : k === 'tree' ? 'AGENT_LINK_TREE_HOME' : 'AGENT_LINK_REPO';
    if (v === undefined) delete process.env[name]; else process.env[name] = v;
  }
  removeTempDir(root);
});

test('done 不等于 accepted；artifact 缺失拒绝验收；human 验收无文件可过', async () => {
  const p = await s.createProjectEntry({ name: '验收项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const t = await s.addTaskEntry({ project: '验收项目', title: '交产物', createdBy: 'tester' });
  const task = t.task.id;
  const artifact = path.join(root, 'out.txt');
  fs.writeFileSync(artifact, 'artifact');
  const d = await s.deliverTaskEntry({ project: '验收项目', task, artifact, by: 'owner' });
  assert.equal(d.ok, true);
  assert.equal(d.task.status, 'done');
  assert.equal(d.task.completed, false, '交付后仍未验收');
  let list = await s.listTasksFromTree({ project: '验收项目' });
  assert.equal(list.tasks[0].completed, false);
  assert.equal(list.tasks[0].delivery.by, 'owner');
  const a = await s.acceptTaskEntry({ project: '验收项目', task, decision: 'accept', evidence: { kind: 'human', note: '人工看过' }, by: 'human:tester' });
  assert.equal(a.ok, true);
  assert.equal(a.task.acceptance.status, 'accepted');
  assert.equal(a.task.completed, true);
  list = await s.listTasksFromTree({ project: '验收项目' });
  assert.equal(list.tasks[0].completed, true);
});

test('未交付不能验收；artifact 证据不存在拒绝验收', async () => {
  const p = await s.createProjectEntry({ name: '拒绝项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const t = await s.addTaskEntry({ project: '拒绝项目', title: '先不交付', createdBy: 'tester' });
  const early = await s.acceptTaskEntry({ project: '拒绝项目', task: t.task.id, decision: 'accept', evidence: { kind: 'human' }, by: 'human:tester' });
  assert.equal(early.ok, false);
  assert.equal(early.error.code, 'NOT_DELIVERED');

  const t2 = await s.addTaskEntry({ project: '拒绝项目', title: '缺文件', createdBy: 'tester' });
  await s.deliverTaskEntry({ project: '拒绝项目', task: t2.task.id, artifact: path.join(root, 'missing.bin'), by: 'owner' });
  const bad = await s.acceptTaskEntry({
    project: '拒绝项目', task: t2.task.id, decision: 'accept',
    evidence: { kind: 'artifact', ref: path.join(root, 'missing.bin') }, by: 'human:tester',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'EVIDENCE_MISSING');
});

test('历史 done 没有 delivery/acceptance 时标 legacyDone，不冒充已验收', async () => {
  const p = await s.createProjectEntry({ name: '历史项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const t = await s.addTaskEntry({ project: '历史项目', title: '旧账', createdBy: 'tester' });
  const id = t.task.id;
  const parentId = t.task.parentId;
  fs.appendFileSync(entriesPath(process.env.AGENT_LINK_TREE_HOME), JSON.stringify({
    id, parentId, type: 'task', title: '旧账', status: 'done', action: 'update',
    at: new Date().toISOString(), artifacts: [], provenance: { source: 'agent', who: 'old', text: '旧版直接 done' },
  }) + '\n');
  const built = await buildTree({ withGit: false, entriesHome: process.env.AGENT_LINK_TREE_HOME, treeHomeDir: process.env.AGENT_LINK_TREE_HOME });
  await writeTree(built.tree, { home: process.env.AGENT_LINK_TREE_HOME, commit: false });
  const list = await s.listTasksFromTree({ project: '历史项目' });
  const row = list.tasks.find((x) => x.id === id);
  assert.equal(row.status, 'done');
  assert.equal(row.completed, false);
  assert.equal(row.legacyDone, true);

  const archived = await s.archiveLegacyTasks({ by: 'human:test', note: '测试归档' });
  assert.equal(archived.ok, true);
  assert.ok(archived.archived >= 1);
  const after = await s.listTasksFromTree({ project: '历史项目' });
  const archivedRow = after.tasks.find((x) => x.id === id);
  assert.equal(archivedRow.legacyDone, false);
  assert.equal(archivedRow.legacyArchived, true);
  assert.equal(archivedRow.completed, false, '归档不能冒充验收');

  const reviewed = await s.reviewLegacyTask({ task: id, by: 'human:test', evidence: { kind: 'human', note: '抽查过' } });
  assert.equal(reviewed.ok, true);
  const reviewedRow = (await s.listTasksFromTree({ project: '历史项目' })).tasks.find((x) => x.id === id);
  assert.equal(reviewedRow.legacyReviewed, true);
  assert.equal(reviewedRow.completed, false, '已核不等于验收');
});