import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'server.mjs');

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
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, port }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

function openSse(port, onEvent) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { accept: 'text/event-stream' } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let at;
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const event = (block.match(/^event: (.+)$/m) || [])[1] || 'message';
          const id = (block.match(/^id: (.+)$/m) || [])[1] || null;
          const dataLine = block.split(/\r?\n/).find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          try { onEvent({ event, id, data: JSON.parse(dataLine.slice(6)) }); } catch { /* skip malformed */ }
        }
      });
      resolve({ req, res });
    });
    req.on('error', reject);
  });
}

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const v = predicate();
      if (v) return resolve(v);
      if (Date.now() - started >= timeoutMs) return reject(new Error('timeout'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

test('SSE：初始快照带 sourceRevision/id；新消息推新 revision；重连拿当前快照', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sse-revision-'));
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  const { proc, port } = await startPanel(home);
  const open = [];
  t.after(() => { for (const x of open) { try { x.req.destroy(); } catch {} } proc.kill(); removeTempDir(home); });
  const events = [];
  const a = await openSse(port, (e) => events.push(e));
  open.push(a);
  const first = await waitFor(() => events.find((e) => e.event === 'index'));
  assert.ok(first.id && first.id.startsWith('rev-'));
  assert.ok(first.data.sourceRevision);
  const oldRevision = first.data.sourceRevision;

  fs.writeFileSync(path.join(home, 'mailbox', 'alpha.jsonl'), JSON.stringify({
    v: 2, msgId: 'sse-1', seq: 1, from: 'alpha', to: 'beta', text: 'hello', at: new Date().toISOString(), scope: 'agent',
  }) + '\n');
  const next = await waitFor(() => events.find((e) => e.event === 'index' && e.data.sourceRevision !== oldRevision));
  assert.notEqual(next.data.sourceRevision, oldRevision);
  assert.ok(next.id.startsWith('rev-'));

  a.req.destroy();
  const bEvents = [];
  const b = await openSse(port, (e) => bEvents.push(e));
  open.push(b);
  const reconnect = await waitFor(() => bEvents.find((e) => e.event === 'index'));
  assert.equal(reconnect.data.sourceRevision, next.data.sourceRevision);
  assert.equal(reconnect.data.messageCount, 1);
});