import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const prev = {
  home: process.env.AGENT_LINK_HOME,
  tree: process.env.AGENT_LINK_TREE_HOME,
  config: process.env.AGENT_LINK_CONFIG,
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-loop-'));
const home = path.join(root, 'home');
const tree = path.join(root, 'tree');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(tree, { recursive: true });
process.env.AGENT_LINK_HOME = home;
process.env.AGENT_LINK_TREE_HOME = tree;

const received = [];
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, plugin: 'local.session-bridge' }));
    return;
  }
  if (req.url === '/inject') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steps: ['continued'], requestId: JSON.parse(body).requestId }));
    });
    return;
  }
  res.writeHead(404); res.end('{}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const peers = path.join(root, 'peers.json');
fs.writeFileSync(peers, JSON.stringify([{ label: 'probe-peer', keyHex: '11'.repeat(32) }]));
const cfg = path.join(root, 'bridge-config.json');
fs.writeFileSync(cfg, JSON.stringify({
  peersPath: peers,
  instances: {
    'probe-peer': { kind: 'local-app', port, managementSession: 's1', keyLabel: 'probe-peer', peerLabel: 'probe-client' },
  },
}));
process.env.AGENT_LINK_CONFIG = cfg;

const { gate, decideApproval } = await import('#protocol/action-tier.mjs');
const { notifyApprovalDecision } = await import('#ops/approval-effects.mjs');

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const [k, v] of Object.entries(prev)) {
    const name = k === 'home' ? 'AGENT_LINK_HOME' : k === 'tree' ? 'AGENT_LINK_TREE_HOME' : 'AGENT_LINK_CONFIG';
    if (v === undefined) delete process.env[name]; else process.env[name] = v;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('完整闭环：请求→批准→桥收到批准事件→带 approvalId 重试成功', async () => {
  let executed = 0;
  const args = { instance: 'probe-peer', session: 's1' };
  const first = await gate({
    verb: 'link_interrupt', args, who: 'probe-peer',
    exec: async () => { executed += 1; return { ok: true }; },
  });
  assert.equal(first.error.code, 'NEEDS_APPROVAL');
  assert.equal(executed, 0, '未批准前不得执行');

  const decided = await decideApproval({ approvalId: first.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(decided.ok, true);
  const notice = await notifyApprovalDecision(decided.approval);
  assert.equal(notice.ok, true);
  assert.equal(notice.via, 'bridge');
  assert.equal(received.length, 1);
  assert.match(received[0].prompt, /\[AL\] approval .* approved/);

  const retry = await gate({
    verb: 'link_interrupt', args: { ...args }, who: 'probe-peer',
    approvalId: first.approvalId,
    exec: async () => { executed += 1; return { ok: true }; },
  });
  assert.equal(retry.ok, true);
  assert.equal(executed, 1, '批准后带 approvalId 重试才执行');
});