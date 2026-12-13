import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeTransport, probeHarness, probeAll } from '#protocol/harness-probe.mjs';
import { loadHarnessManifests } from '#protocol/harness-registry.mjs';

function manifest(transports) {
  return { schema: 'agent-link-harness-v1', id: 'probe-demo', displayName: 'Probe demo', transports };
}

test('probe：HTTP 只读探测（200/401/404）与默认回环限制', async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    if (req.url === '/auth') { res.writeHead(401); res.end('auth'); return; }
    res.writeHead(404); res.end('no');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  t.after(() => new Promise((resolve) => srv.close(resolve)));

  const m = manifest([{ id: 'http', type: 'http-api', capabilities: ['discover'], endpoint: { host: '127.0.0.1', port }, probe: { kind: 'http', path: '/health' } }]);
  const r = await probeHarness(m);
  assert.equal(r.ok, true);
  assert.equal(r.status, 'available');
  assert.equal(r.results[0].status, 'ok');
  assert.equal(r.results[0].http, 200);

  const auth = await probeTransport({ id: 'auth', type: 'http-api', capabilities: ['discover'], endpoint: { host: '127.0.0.1', port }, probe: { kind: 'http', path: '/auth' } });
  assert.equal(auth.status, 'reachable-auth');
  assert.equal(auth.ok, true);

  const bad = await probeTransport({ id: 'bad', type: 'http-api', capabilities: ['discover'], endpoint: { host: '127.0.0.1', port }, probe: { kind: 'http', path: '/nope' } });
  assert.equal(bad.status, 'http-error');
  assert.equal(bad.ok, false);

  const remote = await probeTransport({ id: 'remote', type: 'http-api', capabilities: ['discover'], endpoint: { url: 'http://example.com/health' }, probe: { kind: 'http', path: '/health' } });
  assert.equal(remote.status, 'blocked');
  assert.equal(remote.ok, false);
});

test('probe：缺 port/url 如实 unresolved，不猜端口', async () => {
  const r = await probeTransport({ id: 'x', type: 'http-inject', capabilities: ['discover'], endpoint: { host: '127.0.0.1', portEnv: 'NO_SUCH_PORT_ENV' }, probe: { kind: 'http', path: '/health' } });
  assert.equal(r.status, 'unresolved');
  assert.equal(r.error.code, 'ENDPOINT_UNRESOLVED');
});

test('probe：文件探测只 stat；CLI 探测只解析可执行文件，不执行 args', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-probe-'));
  const file = path.join(dir, 'present.txt');
  fs.writeFileSync(file, 'ok');
  try {
    const f = await probeTransport({ id: 'file', type: 'file-pull', capabilities: ['deliver'], probe: { kind: 'file', target: file } });
    assert.equal(f.status, 'ok');
    assert.equal(f.kind, 'file');
    const missing = await probeTransport({ id: 'file2', type: 'file-pull', capabilities: ['deliver'], probe: { kind: 'file', target: path.join(dir, 'missing.txt') } });
    assert.equal(missing.status, 'missing');

    const cmd = await probeTransport({ id: 'cli', type: 'cli', capabilities: ['deliver'], command: { bin: process.execPath, args: ['--version'] } });
    assert.equal(cmd.status, 'ok');
    assert.equal(cmd.kind, 'file');
    const noCmd = await probeTransport({ id: 'cli2', type: 'cli', capabilities: ['deliver'], command: { bin: path.join(dir, 'no-such-bin') } });
    assert.equal(noCmd.status, 'missing');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('probe：manual harness 不冒充可用；过滤 transport 生效', async () => {
  const loaded = loadHarnessManifests();
  assert.equal(loaded.ok, true);
  const anti = loaded.manifests.find((m) => m.id === 'antigravity');
  const r = await probeHarness(anti);
  assert.equal(r.ok, true);
  assert.equal(r.available, false);
  assert.equal(r.status, 'manual');
  assert.equal(r.results[0].status, 'manual');

  const q = loaded.manifests.find((m) => m.id === 'qoder');
  const only = await probeHarness(q, { transportIds: ['mailbox'] });
  assert.equal(only.results.length, 1);
  assert.equal(only.results[0].transportId, 'mailbox');
  assert.equal(only.results[0].status, 'unknown');
});

test('probeAll：不把未验证 harness 混成 available', async () => {
  const loaded = loadHarnessManifests();
  const all = await probeAll(loaded.manifests, { timeoutMs: 300 });
  const anti = all.rows.find((r) => r.manifestId === 'antigravity');
  assert.equal(anti.available, false);
  assert.equal(anti.status, 'manual');
  const fixture = all.rows.find((r) => r.manifestId === 'generic-codex');
  assert.equal(fixture.available, false);
  assert.equal(fixture.status, 'unprobeable');
  assert.equal(all.total, 7);
});