import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-comm-status-'));
const prev = { home: process.env.AGENT_LINK_HOME, tree: process.env.AGENT_LINK_TREE_HOME };
process.env.AGENT_LINK_HOME = home;
process.env.AGENT_LINK_TREE_HOME = path.join(home, 'tree');
const reg = await import('#core/registry.mjs');
const mb = await import('#delivery/mailbox.mjs');
const ledger = await import('#core/delivery-ledger.mjs');
const { createSession } = await import('#protocol/mcp-core.mjs');
const { communicationSelfCheck } = await import('#identity/self-check.mjs');

test.after(() => {
  for (const [key, value] of [['AGENT_LINK_HOME', prev.home], ['AGENT_LINK_TREE_HOME', prev.tree]]) {
    if (value == null) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function sha(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch { return null; }
}

test('通讯自检明确身份、会话、可达性、联系方式和未知项，且完全只读', async () => {
  reg.registerAgent({ name: 'win-sec', sessionId: 'sec-a' });
  reg.registerAgent({ name: 'win-main', sessionId: 'main-a' });
  reg.registerAgent({ name: 'win-main', sessionId: 'main-b' });
  reg.registerAgent({ name: 'offline', sessionId: 'off-a' });
  const session = createSession();
  await session.callTool('link_register', { name: 'win-sec', sessionId: 'sec-a' });
  const sent = await session.callTool('link_send', { to: 'win-main', toSession: 'main-a', text: '状态测试' });
  assert.equal(sent.content[0].text.includes('"ok":true') || sent.content[0].text.includes('"ok": true'), true);
  const before = [sha(path.join(home, 'registry.json')), sha(ledger.ledgerPath()), sha(mb.sessionFileFor('win-main', 'main-a'))];
  const report = await communicationSelfCheck({
    identity: session.identity,
    instances: () => [{ instance: 'win-main' }, { instance: 'offline' }],
    probe: async (name) => name === 'win-main'
      ? { ok: true, pushable: true, attemptable: true, selected: { id: 'bridge' }, routes: [{ id: 'bridge', attemptable: true, verified: true }] }
      : { ok: false, pushable: false, attemptable: false, selected: null, routes: [{ id: 'bridge', attemptable: false, blocked: true }] },
  });
  assert.equal(report.me.name, 'win-sec');
  assert.deepEqual(report.me.registeredSessions, ['sec-a']);
  const main = report.instances.find((r) => r.instance === 'win-main');
  assert.equal(main.reachability, 'reachable');
  assert.equal(main.sessions.length, 2);
  assert.equal(main.recommendedContact.toSessionRequired, true);
  assert.equal(main.recommendedContact.transport, 'mailbox');
  assert.equal(report.instances.find((r) => r.instance === 'offline').reachability, 'unreachable');
  assert.equal(report.recentDelivery[0].state, 'queued');
  assert.ok(report.unknowns.includes('offline: unreachable'));
  assert.deepEqual([sha(path.join(home, 'registry.json')), sha(ledger.ledgerPath()), sha(mb.sessionFileFor('win-main', 'main-a'))], before);
});

test('多会话寻址：各会话 seq 独立，消息不会串箱', async () => {
  reg.registerAgent({ name: 'multi', sessionId: 'a' });
  reg.registerAgent({ name: 'multi', sessionId: 'b' });
  const a = await mb.deliver({ from: 'sender', to: 'multi', toSession: 'a', text: '给A' });
  const b = await mb.deliver({ from: 'sender', to: 'multi', toSession: 'b', text: '给B' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.deliveryState, 'queued');
  assert.equal(a.delivered, false);
  assert.equal(a.message.seq, 1);
  assert.equal(b.message.seq, 1);
  assert.deepEqual(mb.inbox({ name: 'multi', sessionId: 'a' }).messages.map((m) => m.text), ['给A']);
  assert.deepEqual(mb.inbox({ name: 'multi', sessionId: 'b' }).messages.map((m) => m.text), ['给B']);
  const ambiguous = await mb.deliver({ from: 'sender', to: 'multi', text: '不知道给谁' });
  assert.equal(ambiguous.error.code, 'AMBIGUOUS_RECIPIENT');
});

test('已登记实例的未知会话 fail-closed，不入箱也不写 queued 台账', async () => {
  reg.registerAgent({ name: 'known', sessionId: 'real-session' });
  const before = ledger.readEvents({ to: 'known' }).length;
  const r = await mb.deliver({ from: 'sender', to: 'known', toSession: 'ghost-session', text: '不应写入' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'SESSION_NOT_REGISTERED');
  assert.equal(fs.existsSync(mb.sessionFileFor('known', 'ghost-session')), false);
  assert.equal(ledger.readEvents({ to: 'known' }).length, before);
});

test('MCP 会话冲突在写入与 push 前拒绝', async () => {
  reg.registerAgent({ name: 'push-target', sessionId: 'target-session' });
  const session = createSession();
  const mismatch = await session.callTool('link_send', { from: 'sender', to: 'push-target', toSession: 'target-session', session: 'other-session', text: '冲突', push: true });
  assert.equal(JSON.parse(mismatch.content[0].text).error.code, 'SESSION_MISMATCH');
  assert.equal(fs.existsSync(mb.sessionFileFor('push-target', 'target-session')), false);
  assert.equal(JSON.parse(mismatch.content[0].text).push, undefined);
});

test('members 会话进入发现与信箱映射，不再误报未登记或 unmapped', async () => {
  const file = reg.registryPath();
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  registry.instances['member-target'] = {
    kind: 'qoder', source: 'mcp-register', reportedAt: new Date().toISOString(),
    members: {
      'member-agent': {
        sessionId: 'member-session', source: 'mcp-register',
        sessions: { 'member-session': { sessionId: 'member-session', wakeTarget: 'member-wake', updatedAt: '2026-11-26T20:27:19.408Z' } },
      },
    },
  };
  fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
  assert.deepEqual(reg.agentSessions('member-target'), ['member-session']);
  assert.equal(reg.agentSessionEntries('member-target')[0].memberId, 'member-agent');
  assert.equal(reg.resolveRegisteredActor({ name: 'member-target', sessionId: 'member-session', requireSession: true }).ok, true);
  const sent = await mb.deliver({ from: 'sender', to: 'member-target', toSession: 'member-session', text: '成员会话' });
  assert.equal(sent.ok, true);
  const mapped = mb.listSessionMailboxes('member-target');
  assert.equal(mapped.sessions.length, 1);
  assert.equal(mapped.sessions[0].wakeTarget, 'member-wake');
  assert.deepEqual(mapped.unmapped, []);
  const report = await communicationSelfCheck({
    identity: { name: 'member-target', sessionId: 'member-session' },
    instances: () => [{ instance: 'member-target' }],
    probe: async () => ({ ok: true, pushable: true, attemptable: true, selected: { id: 'bridge' }, routes: [{ id: 'bridge', attemptable: true, verified: true }] }),
  });
  assert.deepEqual(report.me.registeredSessions, ['member-session']);
  assert.deepEqual(report.unknowns, []);
});
