import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planTransport, clearHarnessRouterCache } from '#protocol/harness-router.mjs';
import { sendWithFallback } from '#delivery/router.mjs';

function cdpDown() {
  return {
    fetchImpl: async () => { const e = new Error('connect ECONNREFUSED 127.0.0.1:9223'); e.code = 'ECONNREFUSED'; throw e; },
    isProcessRunning: () => false,
    autoStart: false,
  };
}

function configFor(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-router-'));
  const peers = path.join(dir, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify([{ label: 'stub', keyHex: 'ab'.repeat(32) }]));
  return {
    dir,
    config: {
      peersPath: peers,
      instances: { 'win-sec': { kind: 'local-app', port, managementSession: 'sess-1', keyLabel: 'stub', peerLabel: 'peer' } },
    },
  };
}

async function bridgeServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      seen.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steps: ['accepted'] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, port: server.address().port };
}

test('planTransport：Qoder 走 probe，选 bridge；探不通时明确不可用', async (t) => {
  clearHarnessRouterCache();
  const b = await bridgeServer();
  t.after(() => new Promise((resolve) => b.server.close(resolve)));
  try {
    const plan = await planTransport({
      name: 'win-sec',
      instance: { name: 'win-sec', kind: 'local-app', port: b.port },
      config: configFor(b.port).config,
      forceProbe: true,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.manifest.id, 'qoder');
    assert.equal(plan.transport.id, 'bridge');
    assert.equal(plan.probeResult.status, 'ok');
    assert.equal(plan.transport.metadata.adapter, 'qoder-bridge');

    clearHarnessRouterCache();
    const dead = await planTransport({
      name: 'win-sec',
      instance: { name: 'win-sec', kind: 'local-app', port: 9 },
      config: configFor(9).config,
      forceProbe: true,
      probeTimeoutMs: 300,
    });
    assert.equal(dead.ok, false);
    assert.equal(dead.error.code, 'TRANSPORT_UNHEALTHY');
    assert.equal(dead.transport.id, 'bridge');
  } finally {
    clearHarnessRouterCache();
  }
});

test('sendWithFallback：Qoder 先 probe，再经 bridge adapter 投递', async (t) => {
  clearHarnessRouterCache();
  const b = await bridgeServer();
  t.after(() => new Promise((resolve) => b.server.close(resolve)));
  const { config, dir } = configFor(b.port);
  try {
    const r = await sendWithFallback('win-sec', { text: 'hello-router' }, {
      config, instance: { name: 'win-sec', kind: 'local-app', port: b.port },
      fallback: false, forceProbe: true,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.via, 'qoder-bridge');
    assert.equal(r.harness.id, 'qoder');
    assert.equal(r.harness.transport, 'bridge');
    assert.equal(r.harness.probeStatus, 'ok');
    assert.equal(b.seen.length, 1);
    assert.equal(b.seen[0].prompt, 'hello-router');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    clearHarnessRouterCache();
  }
});

test('planTransport：WorkBuddy 网关 unresolved 仍可选，manual/未知只走兜底', async () => {
  clearHarnessRouterCache();
  const wb = await planTransport({
    name: 'workbuddy',
    instance: { name: 'workbuddy', kind: 'room-only' },
    forceProbe: true,
    probeTimeoutMs: 200,
  });
  assert.equal(wb.ok, true);
  assert.equal(wb.manifest.id, 'workbuddy');
  assert.equal(wb.transport.id, 'gateway');
  assert.equal(wb.probeResult.status, 'unresolved');
  assert.deepEqual(wb.candidates.map((c) => c.transport.id), ['gateway', 'cdp'], 'gateway 与 cdp 是投递候选；L1/CLI 不进入');

  const anti = await planTransport({
    name: 'antigravity',
    instance: { name: 'antigravity', kind: 'antigravity' },
    forceProbe: true,
  });
  assert.equal(anti.ok, false);
  assert.equal(anti.error.code, 'NO_PUSH_TRANSPORT');
  assert.equal(anti.manifest.id, 'antigravity');

  const unknown = await planTransport({
    name: 'mystery',
    instance: { name: 'mystery', kind: 'mystery-harness' },
    forceProbe: true,
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'NO_PUSH_TRANSPORT');
  assert.equal(unknown.manifest.id, 'generic-pull');
  clearHarnessRouterCache();
});

test('sendWithFallback：probe 判死时不再盲打 bridge，返回 TRANSPORT_UNHEALTHY', async () => {
  clearHarnessRouterCache();
  const { config, dir } = configFor(9);
  try {
    const r = await sendWithFallback('win-sec', { text: 'x' }, {
      config, instance: { name: 'win-sec', kind: 'local-app', port: 9 },
      fallback: false, forceProbe: true, probeTimeoutMs: 300,
    });
    assert.equal(r.ok, false);
    assert.equal(r.delivered, false);
    assert.equal(r.error.code, 'TRANSPORT_UNHEALTHY');
    assert.equal(r.harness.id, 'qoder');
    assert.equal(r.harness.probeStatus, 'error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    clearHarnessRouterCache();
  }
});

test('sendWithFallback：gateway/cdp 都失败时 CLI 仍不路由', async () => {
  clearHarnessRouterCache();
  let cliCalls = 0;
  const r = await sendWithFallback('workbuddy', { text: 'hi' }, {
    fallback: false,
    forceProbe: true,
    probeTimeoutMs: 100,
    env: {},
    exec: async () => {
      const e = new Error('sidecar data pipe missing');
      e.code = 'NO_CHANNEL';
      e.reason = 'pipe_missing';
      throw e;
    },
    cdp: cdpDown(),
    cliExec: async () => {
      cliCalls += 1;
      return { code: 0, killed: false, stdout: JSON.stringify({ result: 'OK', session_id: 'wb-sess-1' }), stderr: '' };
    },
  });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.deliveryState, 'not_sent');
  assert.notEqual(r.via, 'wb-cli');
  assert.equal(r.error && r.error.code, 'CDP_UNAVAILABLE');
  assert.deepEqual(r.attempts.map((a) => a.transport), ['gateway', 'cdp'], '候选只有 gateway/cdp');
  assert.equal(cliCalls, 0, 'CLI declared-only：不得起进程');
  clearHarnessRouterCache();
});