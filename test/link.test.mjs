import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listInstances, health, send, interrupt } from '../adapters/qoder-bridge.mjs';

function makeStub() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, plugin: 'local.session-bridge' })); }
      if (req.url === '/inject') {
        const body = JSON.parse(raw || '{}');
        seen.push({ token: req.headers['x-bridge-token'], body });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, steps: body.prompt ? ['continued'] : ['interrupted'] }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
  return { server, seen };
}

function makeConfig(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-'));
  const peers = path.join(dir, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify([{ label: 'stub', keyHex: 'ab'.repeat(32) }]));
  const cfgPath = path.join(dir, 'bridge-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    peersPath: peers,
    instances: {
      stub: { kind: 'local-app', port, managementSession: 'sess-1', keyLabel: 'stub', peerLabel: 'peer' },
      roomy: { kind: 'room-only', port: null, managementSession: null },
    },
  }));
  return cfgPath;
}

test('S1 动词面：投递语义与错误码', async (t) => {
  const { server, seen } = makeStub();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const configPath = makeConfig(port);
  t.after(() => new Promise((r) => server.close(r)));

  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  await t.test('list 标出可推送与只读参与者', () => {
    const rows = listInstances(cfg);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.instance === 'stub').pushable, true);
    assert.equal(rows.find((r) => r.instance === 'roomy').pushable, false);
  });

  await t.test('health 通', async () => {
    const r = await health('stub', { config: cfg });
    assert.equal(r.ok, true);
    assert.equal(r.port, port);
  });

  await t.test('queue 不打断', async () => {
    const r = await send('stub', { sessionId: 'sess-1', text: 'hi', mode: 'queue' }, { config: cfg });
    assert.equal(r.ok, true);
    assert.equal(r.delivered, true);
    assert.equal(seen.at(-1).body.interrupt, false);
    assert.equal(seen.at(-1).body.prompt, 'hi');
    assert.ok(seen.at(-1).token, '必须带鉴权 token');
  });

  await t.test('steer 打断并带正文', async () => {
    await send('stub', { sessionId: 'sess-1', text: '改方向', mode: 'steer' }, { config: cfg });
    assert.equal(seen.at(-1).body.interrupt, true);
    assert.equal(seen.at(-1).body.prompt, '改方向');
  });

  await t.test('interrupt 用占位句（插件要求 prompt 非空，如实标降级）', async () => {
    const r = await interrupt('stub', { sessionId: 'sess-1' }, { config: cfg });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'interrupt');
    assert.equal(r.degraded, true);
    assert.equal(seen.at(-1).body.interrupt, true);
    assert.ok(seen.at(-1).body.prompt.length > 0);
  });

  await t.test('room-only 实例：NO_CHANNEL 且带下一步', async () => {
    const r = await send('roomy', { text: 'x' }, { config: cfg });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'NO_CHANNEL');
    assert.ok(r.error.next);
  });

  await t.test('未知实例：NO_INSTANCE', async () => {
    const r = await send('nope', { text: 'x' }, { config: cfg });
    assert.equal(r.error.code, 'NO_INSTANCE');
  });

  await t.test('通道死了：NO_CHANNEL 而不是假成功', async () => {
    const r = await health('stub', { config: cfg, timeoutMs: 500, fetchImpl: () => { throw new Error('fetch failed'); } });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'NO_CHANNEL');
    assert.ok(r.error.next);
  });
});
