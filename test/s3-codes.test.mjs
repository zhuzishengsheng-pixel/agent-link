import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { send, interrupt, STOP_PLACEHOLDER } from '../adapters/qoder-bridge.mjs';

function startServer(handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => handler(req, res, raw));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

function configFor(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-s3-'));
  const peers = path.join(dir, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify([{ label: 'stub', keyHex: 'ab'.repeat(32) }]));
  const cfgPath = path.join(dir, 'bridge-config.json');
  const cfg = {
    peersPath: peers,
    instances: { stub: { kind: 'local-app', port, managementSession: 'sess-1', keyLabel: 'stub', peerLabel: 'peer' } },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  return cfg;
}

test('S3 六个错误码与投递语义', async (t) => {
  let mode = 'ok';
  const received = [];
  const { server, port } = await startServer((req, res, raw) => {
    const body = JSON.parse(raw || '{}');
    received.push(body);
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (mode === 'gone') return json(502, { ok: false, error: 'NOT_FOUND: this install does not host session sess-1' });
    if (mode === 'archived') return json(502, { ok: false, error: 'APP_PLUGIN_SESSION_ARCHIVED' });
    if (mode === 'slow') return setTimeout(() => json(200, { ok: true, steps: ['continued'] }), 600);
    if (mode === 'deduped') return json(200, { ok: true, steps: ['deduped'] });
    return json(200, { ok: true, steps: body.interrupt ? ['interrupted', 'continued'] : ['continued'] });
  });
  t.after(() => new Promise((r) => server.close(r)));
  const config = configFor(port);

  await t.test('会话不在该实例 → SESSION_GONE，且带下一步', async () => {
    mode = 'gone';
    const r = await send('stub', { text: 'x', mode: 'queue' }, { config });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'SESSION_GONE');
    assert.ok(r.error.next);
  });

  await t.test('已归档 → ARCHIVED', async () => {
    mode = 'archived';
    const r = await send('stub', { text: 'x', mode: 'queue' }, { config });
    assert.equal(r.error.code, 'ARCHIVED');
  });

  await t.test('超时 → TIMEOUT（不是 NO_CHANNEL）', async () => {
    mode = 'slow';
    const r = await send('stub', { text: 'x', mode: 'queue' }, { config, timeoutMs: 150 });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'TIMEOUT');
  });

  await t.test('重复 requestId → deduped，不算已投递', async () => {
    mode = 'deduped';
    const r = await send('stub', { text: 'x', mode: 'queue' }, { config });
    assert.equal(r.ok, true);
    assert.equal(r.deduped, true);
    assert.equal(r.delivered, false);
  });

  await t.test('queue 必须带正文 → BLOCKED', async () => {
    mode = 'ok';
    const r = await send('stub', { text: '', mode: 'queue' }, { config });
    assert.equal(r.error.code, 'BLOCKED');
  });

  await t.test('非法 mode → BLOCKED', async () => {
    const r = await send('stub', { text: 'x', mode: 'yell' }, { config });
    assert.equal(r.error.code, 'BLOCKED');
  });

  await t.test('steer：先打断再带正文', async () => {
    mode = 'ok';
    await send('stub', { text: '改方向', mode: 'steer' }, { config });
    assert.equal(received.at(-1).interrupt, true);
    assert.equal(received.at(-1).prompt, '改方向');
  });

  await t.test('interrupt：用占位句，并如实标注降级', async () => {
    mode = 'ok';
    const r = await interrupt('stub', { sessionId: 'sess-1' }, { config });
    assert.equal(r.ok, true);
    assert.equal(r.degraded, true);
    assert.match(r.note, /占位/);
    assert.equal(received.at(-1).prompt, STOP_PLACEHOLDER);
    assert.equal(received.at(-1).interrupt, true);
  });
});
