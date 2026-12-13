import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listSources, sourceStatus, sourceSummary } from '#tree/sources.mjs';
import { appendSourceEvent, readSourceEvents, sourceEventsPath } from '#tree/source-events.mjs';

function seedHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-sources-'));
  const run = path.join(home, 'run');
  const log = path.join(home, 'log');
  const tree = path.join(home, 'project-tree');
  for (const d of [run, log, path.join(home, 'mailbox'), tree]) fs.mkdirSync(d, { recursive: true });
  const touch = (p, text = '') => fs.writeFileSync(p, text);
  touch(path.join(home, 'mailbox', 'alpha.jsonl'), JSON.stringify({ seq: 1, msgId: 'm1', from: 'alpha', to: 'beta', text: 'hi' }) + '\n');
  touch(path.join(tree, 'audit.jsonl'), JSON.stringify({ approvalId: 'a1', action: 'request' }) + '\n');
  touch(path.join(tree, 'approvals.json'), JSON.stringify({ pending: [] }) + '\n');
  touch(path.join(run, 'human-actions.jsonl'), JSON.stringify({ seq: 1, action: 'pause' }) + '\n');
  touch(path.join(tree, 'entries.jsonl'), JSON.stringify({ id: 't1', action: 'add' }) + '\n');
  touch(path.join(run, 'resume-plan.json'), JSON.stringify({ planId: 'p1', steps: [] }) + '\n');
  touch(path.join(log, 'bridge-watch-audit.jsonl'), JSON.stringify({ at: 'x', action: 'noop', port: 1 }) + '\n');
  touch(path.join(log, 'source-events.jsonl'), '');
  return { home, tree, run, log };
}

function pidfile(home, name, pid = process.pid) {
  fs.writeFileSync(path.join(home, 'run', `${name}.pid`), JSON.stringify({ pid }) + '\n');
}

const procs = [
  { pid: process.pid, cmd: 'node mail-waker.mjs' },
  { pid: process.pid, cmd: 'node resume-watch.mjs' },
  { pid: process.pid, cmd: 'node bridge-watch.mjs' },
  { pid: process.pid, cmd: 'node effect-runner.mjs' },
];

test('sources：九类现有源都有 descriptor，字段可供诊断', () => {
  const { home, tree } = seedHome();
  try {
    const rows = listSources({ home, treeHome: tree });
    assert.equal(rows.length, 9);
    assert.deepEqual(rows.map((r) => r.sourceId), ['mailbox', 'approval', 'control', 'task', 'timer', 'bridge', 'delivery', 'coord', 'file-events']);
    for (const r of rows) {
      assert.ok(r.kind && r.path && r.dedupeKey && r.consumer && r.cursor);
      assert.equal(typeof r.oneActiveConsumer, 'boolean');
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('sources：存活、stale、duplicate-consumer、missing 都能如实报', () => {
  const { home, tree } = seedHome();
  try {
    for (const n of ['mail-waker', 'panel', 'resume-watch', 'bridge-watch']) pidfile(home, n);
    let r = sourceStatus({ home, treeHome: tree, processes: procs });
    assert.equal(r.ok, true, JSON.stringify(r.sources.map((s) => [s.sourceId, s.status, s.reason])));
    // delivery/coord/file-events 是库内源，未初始化时只能是 missing，不应判失败。
    assert.ok(r.sources.every((s) => ['ok', 'missing'].includes(s.status)));

    fs.unlinkSync(path.join(home, 'run', 'mail-waker.pid'));
    r = sourceStatus({ home, treeHome: tree, processes: procs });
    assert.equal(r.sources.find((s) => s.sourceId === 'mailbox').status, 'stale');
    assert.equal(r.ok, false);

    pidfile(home, 'mail-waker');
    r = sourceStatus({ home, treeHome: tree, processes: [...procs, { pid: process.pid + 1, cmd: 'node mail-waker.mjs' }] });
    assert.equal(r.sources.find((s) => s.sourceId === 'mailbox').status, 'duplicate-consumer');
    assert.equal(r.sources.find((s) => s.sourceId === 'mailbox').consumer.count, 2);

    fs.rmSync(path.join(home, 'mailbox'), { recursive: true, force: true });
    r = sourceStatus({ home, treeHome: tree, processes: procs });
    assert.equal(r.sources.find((s) => s.sourceId === 'mailbox').status, 'missing');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('sources：sourceSummary 是轻量概览，不改文件', () => {
  const { home, tree } = seedHome();
  try {
    for (const n of ['mail-waker', 'panel', 'resume-watch', 'bridge-watch']) pidfile(home, n);
    const before = fs.readFileSync(path.join(tree, 'entries.jsonl'), 'utf8');
    const s = sourceSummary({ home, treeHome: tree });
    assert.equal(s.ok, true);
    assert.equal(s.total, 9);
    assert.deepEqual(s.stale, []);
    assert.equal(fs.readFileSync(path.join(tree, 'entries.jsonl'), 'utf8'), before);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('source-events：append-only、去重、since 过滤、坏行可见', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-events-'));
  try {
    const a = await appendSourceEvent({ home, sourceId: 'approval', kind: 'approved', dedupeKey: 'apv-1', subject: 'a1', payload: { approvalId: 'a1' } });
    assert.equal(a.ok, true);
    assert.equal(a.duplicate, false);
    assert.equal(a.event.seq, 1);
    const again = await appendSourceEvent({ home, sourceId: 'approval', kind: 'approved', dedupeKey: 'apv-1', subject: 'a1' });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(again.event.eventId, a.event.eventId);

    const b = await appendSourceEvent({ home, sourceId: 'timer', kind: 'due', dedupeKey: 'p1:1', subject: 'p1' });
    assert.equal(b.ok, true);
    assert.equal(b.event.seq, 2);

    let r = readSourceEvents({ home });
    assert.equal(r.ok, true);
    assert.equal(r.total, 2);
    assert.equal(r.badFrames, 0);
    r = readSourceEvents({ home, sourceId: 'approval' });
    assert.equal(r.total, 1);
    assert.equal(r.events[0].kind, 'approved');
    r = readSourceEvents({ home, since: 1 });
    assert.equal(r.total, 1);
    assert.equal(r.events[0].sourceId, 'timer');

    fs.appendFileSync(sourceEventsPath(home), '{not-json}\n');
    r = readSourceEvents({ home });
    assert.equal(r.badFrames, 1);
    assert.equal(r.total, 2);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});