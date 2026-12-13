// verify.mjs 的契约测试：只测可纯测的部分（选远端 / 解析计数 / 汇总 / 直接 HTTP 探测），
// 不在这里跑 `node verify.mjs` 本体（那会递归跑整套测试）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  pickRemoteTarget, summarize, parseTestSummary, probeRemoteTarget,
} from '#ops/verify.mjs';

const CFG = {
  default: 'linux',
  instances: {
    local: { label: '本机', transport: 'local', panel: { host: '127.0.0.1', port: 18890 }, hub: { host: '127.0.0.1', port: 18891 } },
    linux: {
      label: 'Linux 远端', transport: 'ssh', ssh: { target: 'oldzhusheng' },
      remote: { panelPort: 8790, hubPort: 8791 }, note: '权威',
    },
  },
};

test('pickRemoteTarget：默认取 default 的远端项；本机-only 时如实 SKIP', () => {
  const t = pickRemoteTarget(CFG, undefined, undefined);
  assert.equal(t.kind, 'ssh');
  assert.equal(t.name, 'linux');
  assert.equal(t.target, 'oldzhusheng');
  assert.equal(t.hubPort, 8791);
  assert.equal(t.panelPort, 8790);
  assert.equal(t.note, '权威');

  const localDefault = { default: 'local', instances: CFG.instances };
  const fallback = pickRemoteTarget(localDefault, undefined, undefined);
  assert.equal(fallback.kind, 'ssh', 'default 指本机时要退回表里的 ssh 实例');
  assert.equal(fallback.name, 'linux');

  const onlyLocal = { default: 'local', instances: { local: CFG.instances.local } };
  const skipped = pickRemoteTarget(onlyLocal, undefined, undefined);
  assert.equal(skipped.kind, 'skip');
  assert.match(skipped.reason, /没配远端/);
});

test('pickRemoteTarget：env 可关、可点名、可直给 URL', () => {
  assert.equal(pickRemoteTarget(CFG, 'off').kind, 'skip');
  assert.equal(pickRemoteTarget(CFG, 'none').kind, 'skip');
  const missing = pickRemoteTarget(CFG, 'nope');
  assert.equal(missing.kind, 'error');
  assert.match(missing.reason, /实例不存在/);

  const url = pickRemoteTarget(CFG, 'http://10.0.0.5:8790');
  assert.equal(url.kind, 'http');
  assert.equal(url.host, '10.0.0.5');
  assert.equal(url.panelPort, 8790);
  assert.equal(url.hubPort, null, '只给 panel 地址时 hub 端口未知');

  const url2 = pickRemoteTarget(CFG, 'https://10.0.0.5', '9443');
  assert.equal(url2.panelPort, 443);
  assert.equal(url2.hubPort, 9443);

  const badUrl = pickRemoteTarget(CFG, 'http://');
  assert.equal(badUrl.kind, 'error');
});

test('summarize / parseTestSummary：全绿 0、有 FAIL 非 0，计数解析两种 reporter 都认', () => {
  const s1 = summarize([{ status: 'PASS' }, { status: 'SKIP' }]);
  assert.equal(s1.ok, true);
  assert.equal(s1.exitCode, 0);
  assert.deepEqual([s1.pass, s1.fail, s1.skip], [1, 0, 1]);

  const s2 = summarize([{ status: 'PASS' }, { status: 'FAIL' }]);
  assert.equal(s2.ok, false);
  assert.equal(s2.exitCode, 1);

  const spec = 'ℹ tests 150\nℹ pass 148\nℹ fail 2\nℹ skipped 1\nℹ duration_ms 13488.4\n';
  assert.deepEqual(parseTestSummary(spec), { tests: 150, pass: 148, fail: 2, skipped: 1, durationMs: 13488.4 });
  const tap = '# tests 7\n# pass 7\n# fail 0\n# skipped 0\n';
  assert.deepEqual(parseTestSummary(tap), { tests: 7, pass: 7, fail: 0, skipped: 0, durationMs: null });
});

function listenOnce(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

test('probeRemoteTarget(http)：hub/panel 双探；连不上就 FAIL 不抛', async (t) => {
  const { srv, port } = await listenOnce((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, server: { name: 'agent-link', version: '1.3' }, sessions: 2, home: '/home/x/.agent-link' }));
      return;
    }
    if (req.url === '/api/tree') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ generatedAt: '2026-11-11T00:00:00.000Z', counts: { total: 5, projects: 1, iterations: 1, tasks: 3 }, nodes: [{ id: 'root' }, { id: 'p:x' }] }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  t.after(() => srv.close());

  const checks = await probeRemoteTarget({ kind: 'http', name: 'fake', host: '127.0.0.1', hubPort: port, panelPort: port });
  assert.equal(checks.length, 2);
  assert.equal(checks[0].status, 'PASS');
  assert.equal(checks[0].detail.http, 200);
  assert.equal(checks[0].detail.health.sessions, 2);
  assert.equal(checks[1].status, 'PASS');
  assert.equal(checks[1].detail.counts.tasks, 3);
  assert.equal(checks[1].detail.nodes, 2);

  // 关掉后同端口必须 FAIL（不是抛异常）
  await new Promise((r) => srv.close(r));
  const down = await probeRemoteTarget({ kind: 'http', name: 'fake', host: '127.0.0.1', hubPort: port, panelPort: port }, { timeoutMs: 1200 });
  assert.equal(down.length, 2);
  assert.ok(down.every((c) => c.status === 'FAIL'), JSON.stringify(down));
  assert.match(down[0].reason, /HTTP 0/);
});

test('probeRemoteTarget：env 只给 panel 时 hub 标 SKIP（区分没配与挂了）', async (t) => {
  const { srv, port } = await listenOnce((req, res) => {
    res.writeHead(req.url === '/api/tree' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ counts: { total: 0 }, nodes: [] }));
  });
  t.after(() => srv.close());
  const checks = await probeRemoteTarget({ kind: 'http', name: 'env', host: '127.0.0.1', hubPort: null, panelPort: port });
  assert.equal(checks[0].status, 'SKIP');
  assert.match(checks[0].reason, /hub 端口/);
  assert.equal(checks[1].status, 'PASS');
});