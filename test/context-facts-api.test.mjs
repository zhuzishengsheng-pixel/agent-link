import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'server.mjs');
const TASK = 'p:demo/i:1/t:1';

function startPanel(home) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [SERVER], {
      env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 8000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, base: `http://127.0.0.1:${port}` }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'context-facts-api-'));
  const tree = path.join(home, 'project-tree');
  fs.mkdirSync(tree, { recursive: true });
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  const nodes = [
    { id: 'root', type: 'root' },
    { id: 'p:demo', type: 'project', title: 'Demo', parentId: 'root' },
    { id: 'p:demo/i:1', type: 'iteration', title: '活实录', parentId: 'p:demo' },
    { id: TASK, type: 'task', title: '任务执行', parentId: 'p:demo/i:1', status: 'done', updatedAt: '2026-11-18T01:00:00Z' },
  ];
  fs.writeFileSync(path.join(tree, 'tree.json'), JSON.stringify({ nodes }));
  fs.writeFileSync(path.join(tree, 'entries.jsonl'), JSON.stringify({ id: TASK, action: 'add', type: 'task', title: '任务执行' }) + '\n');
  fs.writeFileSync(path.join(home, 'mailbox', 'mgr.jsonl'), JSON.stringify({
    v: 2, seq: 1, from: 'mgr', to: 'agent-a', text: 'go', at: '2026-11-18T00:10:00Z', meta: { task: TASK }, scope: 'agent',
  }) + '\n');
  return home;
}

test('panel /api/context-facts：摘要与详情只读返回', async (t) => {
  const home = fixture();
  const { proc, base } = await startPanel(home);
  t.after(() => { proc.kill(); removeTempDir(home); });
  const list = await fetch(`${base}/api/context-facts`).then((r) => r.json());
  assert.equal(list.ok, true);
  assert.equal(list.available, true);
  assert.equal(list.counts.tasks, 1);
  assert.equal(list.tasks[0].messageCount, 1);
  assert.ok(list.sourceRevision);
  assert.equal(list.projection.rebuildable, true);
  const detail = await fetch(`${base}/api/context-facts?task=${encodeURIComponent(TASK)}`).then((r) => r.json());
  assert.equal(detail.ok, true);
  assert.equal(detail.task.taskId, TASK);
  assert.equal(detail.task.messages[0].text, 'go');
  const missing = await fetch(`${base}/api/context-facts?task=${encodeURIComponent('p:demo/i:1/t:nope')}`);
  assert.equal(missing.status, 404);
  const body = await missing.json();
  assert.equal(body.error.code, 'TASK_NOT_FOUND');
});