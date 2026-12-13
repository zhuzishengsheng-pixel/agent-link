import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prevHome = process.env.AGENT_LINK_HOME;
const prevTree = process.env.AGENT_LINK_TREE_HOME;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-effects-'));
process.env.AGENT_LINK_HOME = path.join(root, 'home');
process.env.AGENT_LINK_TREE_HOME = path.join(root, 'tree');
fs.mkdirSync(process.env.AGENT_LINK_HOME, { recursive: true });
fs.mkdirSync(process.env.AGENT_LINK_TREE_HOME, { recursive: true });
// Keep the test on the mailbox fallback; never send to the real 479xx bridge.
fs.writeFileSync(path.join(process.env.AGENT_LINK_HOME, 'bridge-config.json'), JSON.stringify({ instances: {} }));

const { gate, decideApproval } = await import('#protocol/action-tier.mjs');
const { notifyApprovalDecision, notifyDecidedUnnotified } = await import('#ops/approval-effects.mjs');
const { readMailbox } = await import('#delivery/mailbox.mjs');

test.after(() => {
  if (prevHome === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  if (prevTree === undefined) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevTree;
  fs.rmSync(root, { recursive: true, force: true });
});

test('批准后把决定写成目标信箱消息（稳定 msgId）', async () => {
  const g = await gate({
    verb: 'link_interrupt',
    args: { instance: 'target-agent', session: 's-1' },
    who: 'requester',
    exec: async () => ({ ok: true }),
  });
  assert.equal(g.error.code, 'NEEDS_APPROVAL');
  assert.equal(g.approval.target, 'target-agent');
  assert.equal(g.approval.replyTo, 'requester');
  const d = await decideApproval({ approvalId: g.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(d.ok, true);
  const n = await notifyApprovalDecision(d.approval);
  assert.equal(n.ok, true);
  assert.equal(n.target, 'requester', '审批结果应回给请求方，不是动作目标');
  const mb = readMailbox('requester');
  assert.equal(mb.ok, true);
  assert.equal(mb.records.length, 1);
  assert.equal(mb.records[0].msgId, n.msgId);
  assert.match(mb.records[0].text, /\[AL\] approval .* approved/);
  assert.match(mb.records[0].text, new RegExp(d.approvalId));
});

test('批准后 effect 文件丢失：面板启动补回缺失的 effect', async () => {
  const g = await gate({
    verb: 'link_interrupt',
    args: { instance: 'target-agent', session: 's-2' },
    who: 'requester',
    exec: async () => ({ ok: true }),
  });
  assert.equal(g.error.code, 'NEEDS_APPROVAL');
  const d = await decideApproval({ approvalId: g.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(d.ok, true);
  assert.equal(d.effect.ok, true);
  // 模拟“批准已落盘，但进程在 enqueue 前退出”：effect 日志不在。
  fs.rmSync(path.join(process.env.AGENT_LINK_HOME, 'run', 'effects.jsonl'), { force: true });
  fs.rmSync(path.join(process.env.AGENT_LINK_HOME, 'run', 'effects.json'), { force: true });
  const back = await notifyDecidedUnnotified();
  assert.equal(back.ok, true);
  const restored = back.results.find((x) => x && x.effect && x.effect.ok);
  assert.ok(restored, '应补回缺失的 effect');
  assert.equal(restored.effect.effect.approvalId, g.approvalId);
});

test('重复通知同一决定不追加第二条', async () => {
  const old = { approvalId: 'apv_old_1', status: 'approved', verb: 'link_ack', summary: 'name=win-main' };
  const a = await notifyApprovalDecision(old);
  const b = await notifyApprovalDecision(old);
  assert.equal(a.ok, true);
  assert.equal(b.skipped, 'already-notified');
  const mb = readMailbox('win-main');
  assert.equal(mb.records.filter((m) => m.msgId === a.msgId).length, 1);
});