import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildContextFacts, getContextFactTask } from '#ops/context-facts.mjs';

const TASK = 'p:demo/i:1/t:1';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-facts-'));
  const tree = path.join(home, 'project-tree');
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.mkdirSync(tree, { recursive: true });
  const nodes = [
    { id: 'root', type: 'root', title: 'root' },
    { id: 'p:demo', type: 'project', title: 'Demo', parentId: 'root' },
    { id: 'p:demo/i:1', type: 'iteration', title: '活实录', parentId: 'p:demo' },
    {
      id: TASK, type: 'task', title: '任务执行', parentId: 'p:demo/i:1', status: 'done',
      assignee: 'agent-a', createdBy: 'mgr', createdAt: '2026-11-18T00:00:00.000Z', updatedAt: '2026-11-18T01:00:00.000Z',
      artifacts: [{ path: 'D:/tmp/out.txt', exists: true, bytes: 3, sha256: 'abc' }],
      delivery: { at: '2026-11-18T01:00:00.000Z', by: 'agent-a', artifact: 'D:/tmp/out.txt' },
      acceptance: { status: 'accepted', at: '2026-11-18T01:05:00.000Z', by: 'human:owner', note: '人工验收' },
      history: [{ action: 'add', at: '2026-11-18T00:00:00.000Z', who: 'mgr' }],
    },
  ];
  fs.writeFileSync(path.join(tree, 'tree.json'), JSON.stringify({ nodes, counts: { tasks: 1 } }, null, 2));
  const entries = [
    { id: TASK, action: 'add', type: 'task', title: '任务执行', status: 'pending', who: 'mgr', at: '2026-11-18T00:00:00.000Z' },
    { id: TASK, action: 'update', type: 'task', title: '任务执行', status: 'done', who: 'agent-a', at: '2026-11-18T01:00:00.000Z' },
  ];
  fs.writeFileSync(path.join(tree, 'entries.jsonl'), entries.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const m1 = { v: 2, msgId: 'm1', seq: 1, from: 'mgr', to: 'agent-a', text: 'please do it', at: '2026-11-18T00:10:00.000Z', meta: { task: TASK }, scope: 'agent' };
  const m2 = { v: 2, msgId: 'm2', seq: 2, from: 'agent-a', to: 'mgr', text: 'done', at: '2026-11-18T01:01:00.000Z', meta: { taskId: TASK }, scope: 'agent' };
  fs.writeFileSync(path.join(home, 'mailbox', 'mgr.jsonl'), [m1, m2].map((x) => JSON.stringify(x)).join('\n') + '\n');
  return { home, tree };
}

test('context-facts：任务摘要 + 显式挂接消息 + 可重建 revision', () => {
  const { home, tree } = fixture();
  try {
    const a = buildContextFacts({ home, treeHome: tree });
    assert.equal(a.ok, true);
    assert.equal(a.available, true);
    assert.equal(a.counts.tasks, 1);
    assert.equal(a.counts.linkedMessages, 2);
    assert.equal(a.counts.badFrames, 0);
    assert.equal(a.tasks[0].taskId, TASK);
    assert.equal(a.tasks[0].projectTitle, 'Demo');
    assert.equal(a.tasks[0].iterationTitle, '活实录');
    assert.equal(a.tasks[0].messageCount, 2);
    assert.equal(a.tasks[0].historyCount, 2);
    assert.equal(a.tasks[0].delivery.by, 'agent-a');
    assert.equal(a.tasks[0].acceptance.note, '人工验收');

    const b = buildContextFacts({ home, treeHome: tree });
    assert.equal(b.sourceRevision, a.sourceRevision);
    assert.deepEqual(b.tasks, a.tasks);

    const detail = getContextFactTask({ home, treeHome: tree, taskId: TASK });
    assert.equal(detail.ok, true);
    assert.equal(detail.task.history.length, 2);
    assert.equal(detail.task.messages.length, 2);
    assert.equal(detail.task.messages[0].text, 'please do it');
    assert.equal(detail.task.artifacts.length, 1);
    assert.equal(detail.task.acceptance.status, 'accepted');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('context-facts：新增消息会改变 sourceRevision；坏行明确标 rejected', () => {
  const { home, tree } = fixture();
  try {
    const before = buildContextFacts({ home, treeHome: tree });
    fs.appendFileSync(path.join(home, 'mailbox', 'mgr.jsonl'), JSON.stringify({
      v: 2, msgId: 'm3', seq: 3, from: 'mgr', to: 'agent-a', text: 'follow up', at: '2026-11-18T02:00:00.000Z', meta: { nodeId: TASK }, scope: 'agent',
    }) + '\n{not-json}\n');
    const after = buildContextFacts({ home, treeHome: tree });
    assert.notEqual(after.sourceRevision, before.sourceRevision);
    assert.equal(after.tasks[0].messageCount, 3);
    assert.equal(after.counts.badFrames, 1);
    assert.ok(after.rejected.some((x) => x.kind === 'mailbox' && x.line === 4));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('context-facts：树未建时如实返回 available=false，不编 task', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-facts-empty-'));
  try {
    const r = buildContextFacts({ home, treeHome: path.join(home, 'missing-tree') });
    assert.equal(r.ok, true);
    assert.equal(r.available, false);
    assert.equal(r.reason, 'tree-not-built');
    assert.deepEqual(r.tasks, []);
    const d = getContextFactTask({ home, treeHome: path.join(home, 'missing-tree'), taskId: TASK });
    assert.equal(d.ok, false);
    assert.equal(d.error.code, 'TASK_NOT_FOUND');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('context-facts：未知任务不返回假详情', () => {
  const { home, tree } = fixture();
  try {
    const r = getContextFactTask({ home, treeHome: tree, taskId: 'p:demo/i:1/t:nope' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'TASK_NOT_FOUND');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('context-facts：上限可复现，超限明确 truncated，不无限持有消息', () => {
  const { home, tree } = fixture();
  try {
    const r = buildContextFacts({ home, treeHome: tree, limits: { maxMailboxRecords: 1, maxDetailMessages: 1, maxHistory: 1 } });
    assert.equal(r.limits.maxMailboxRecords, 1);
    assert.equal(r.truncated.mailbox, true);
    assert.equal(r.tasks[0].messageCount, 1);
    const d = getContextFactTask({ home, treeHome: tree, taskId: TASK, limits: { maxMailboxRecords: 2, maxDetailMessages: 1, maxHistory: 1 } });
    assert.equal(d.task.messages.length, 1);
    assert.equal(d.task.messagesCapped, true);
    assert.equal(d.task.history.length, 1);
    assert.equal(d.task.historyCapped, true);
    const again = buildContextFacts({ home, treeHome: tree, limits: { maxMailboxRecords: 1, maxDetailMessages: 1, maxHistory: 1 } });
    assert.equal(again.sourceRevision, r.sourceRevision);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

