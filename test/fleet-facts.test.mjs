import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { buildFleetFacts } from '#ops/fleet-facts.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'server.mjs');
const TASK = 'p:demo/i:1/t:1';

function fixture({ delegation = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-facts-'));
  const treeHome = path.join(home, 'project-tree');
  fs.mkdirSync(treeHome, { recursive: true });
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  const nodes = [
    { id: 'root', type: 'root' },
    { id: 'p:demo', type: 'project', title: 'Demo', parentId: 'root' },
    { id: 'p:demo/i:1', type: 'iteration', title: '活实录', parentId: 'p:demo' },
    {
      id: TASK, type: 'task', title: '任务执行', parentId: 'p:demo/i:1', status: 'done',
      assignee: 'agent-a', createdBy: 'mgr', updatedAt: '2026-11-18T01:00:00Z',
      delivery: { at: '2026-11-18T01:00:00Z', by: 'agent-a', artifact: 'D:/tmp/out.txt' },
      acceptance: { status: 'accepted', at: '2026-11-18T01:05:00Z', by: 'human:owner' },
    },
  ];
  fs.writeFileSync(path.join(treeHome, 'tree.json'), JSON.stringify({ nodes }));
  fs.writeFileSync(path.join(treeHome, 'entries.jsonl'), JSON.stringify({ id: TASK, action: 'add', type: 'task', title: '任务执行' }) + '\n');
  fs.writeFileSync(path.join(home, 'coord.json'), JSON.stringify({
    capabilities: { 'agent-a': { name: 'agent-a', kind: 'qoder', tools: ['coding'], skills: [], live: true, load: 0.2 } },
    claims: {
      [TASK]: { task: TASK, instance: 'agent-a', status: 'delivered', claimedAt: '2026-11-18T00:30:00Z' },
      'p:demo/i:1/t:ghost': { task: 'p:demo/i:1/t:ghost', instance: 'agent-b', status: 'running', claimedAt: '2026-11-18T00:40:00Z' },
    },
  }));
  const messages = [
    { v: 2, seq: 1, from: 'mgr', to: 'agent-a', text: 'go', at: '2026-11-18T00:10:00Z', meta: { task: TASK }, scope: 'agent' },
    { v: 2, seq: 2, from: 'agent-b', to: 'mgr', text: 'ghost', at: '2026-11-18T00:20:00Z', meta: { task: 'p:demo/i:1/t:ghost' }, scope: 'agent' },
  ];
  if (delegation) messages.push({ v: 2, seq: 3, from: 'mgr', to: 'agent-a', text: 'delegate', at: '2026-11-18T00:25:00Z', meta: { kind: 'delegation', parentAgent: 'mgr', childAgent: 'agent-a', task: TASK }, scope: 'agent' });
  fs.writeFileSync(path.join(home, 'mailbox', 'agent-a.jsonl'), messages.filter((m) => m.to === 'agent-a').map((m) => JSON.stringify(m)).join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'mailbox', 'mgr.jsonl'), messages.filter((m) => m.to === 'mgr').map((m) => JSON.stringify(m)).join('\n') + '\n');
  return { home, treeHome };
}

test('fleet-facts：只从真实事实建边，claim/message 指向未知任务可见', () => {
  const { home, treeHome } = fixture();
  try {
    const r = buildFleetFacts({ home, treeHome });
    assert.equal(r.ok, true);
    assert.equal(r.availability.tree, true);
    assert.equal(r.availability.coord, true);
    assert.ok(r.agents.some((a) => a.name === 'agent-a' && a.claimed === 1));
    for (const kind of ['assigned', 'created', 'delivered', 'accepted', 'claim', 'message', 'delegation']) {
      assert.ok(r.edges.some((e) => e.kind === kind), `缺 ${kind} edge`);
    }
    const claim = r.edges.find((e) => e.kind === 'claim' && e.taskId === TASK);
    assert.equal(claim.taskResolved, true);
    assert.match(claim.source.path, /coord\.json$/);
    const ghost = r.edges.find((e) => e.kind === 'claim' && e.taskId.includes('ghost'));
    assert.equal(ghost.taskResolved, false);
    assert.ok(r.unknowns.some((u) => u.kind === 'claim-task' && u.taskId.includes('ghost')));
    assert.ok(r.unknowns.some((u) => u.kind === 'message-task' && u.taskId.includes('ghost')));
    assert.equal(r.parentChild.length, 1);
    assert.equal(r.parentChild[0].from, 'mgr');
    assert.equal(r.parentChild[0].to, 'agent-a');
    assert.match(r.parentChild[0].source.path, /mailbox/);
    assert.equal(typeof r.sourceRevision, 'string');
    const again = buildFleetFacts({ home, treeHome });
    assert.equal(again.sourceRevision, r.sourceRevision);
  } finally { removeTempDir(home); }
});

test('fleet-facts：没有 delegation 证据就不造父子连线', () => {
  const { home, treeHome } = fixture({ delegation: false });
  try {
    const r = buildFleetFacts({ home, treeHome });
    assert.deepEqual(r.parentChild, []);
    assert.ok(r.unknowns.some((u) => u.kind === 'parent-child'));
  } finally { removeTempDir(home); }
});

test('panel /api/fleet-facts：只读 API 返回相同关系与来源', async (t) => {
  const { home } = fixture();
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, [SERVER], { env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 8000);
    proc.stdout.on('data', (d) => { out += d.toString(); if (out.includes('[panel]')) { clearTimeout(timer); resolve(true); } });
    proc.on('error', reject);
  });
  t.after(() => { proc.kill(); removeTempDir(home); });
  assert.equal(ready, true);
  const r = await fetch(`http://127.0.0.1:${port}/api/fleet-facts`).then((x) => x.json());
  assert.equal(r.ok, true);
  assert.ok(r.counts.edges >= 7);
  assert.ok(r.edges.some((e) => e.kind === 'delegation'));
  assert.ok(r.edges.every((e) => e.source && e.source.sourceId));
});