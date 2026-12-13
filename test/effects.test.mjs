import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-runner-'));
const prevHome = process.env.AGENT_LINK_HOME;
const prevTree = process.env.AGENT_LINK_TREE_HOME;
process.env.AGENT_LINK_HOME = path.join(root, 'home');
process.env.AGENT_LINK_TREE_HOME = path.join(root, 'tree');
fs.mkdirSync(process.env.AGENT_LINK_HOME, { recursive: true });
fs.mkdirSync(process.env.AGENT_LINK_TREE_HOME, { recursive: true });
// 不碰真实桥：空配置会让 link_interrupt 明确失败，测试只验证重试/停滞，不发任何外部请求。
fs.writeFileSync(path.join(process.env.AGENT_LINK_HOME, 'bridge-config.json'), JSON.stringify({ instances: {} }));

const { deliver, readAckCursor } = await import('#delivery/mailbox.mjs');
const {
  enqueueEffect, enqueueApprovedEffect, claimDueEffect, appendEffectCompletion,
  recoverExpiredEffects, readEffects, effectByApproval, effectSummary, effectsProjectionPath,
} = await import('#ops/effects.mjs');
const { executeEffect, flush } = await import('#ops/effect-runner.mjs');
const { gate, decideApproval } = await import('#protocol/action-tier.mjs');

test.after(() => {
  if (prevHome === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  if (prevTree === undefined) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevTree;
  fs.rmSync(root, { recursive: true, force: true });
});

test('effects：同一 approvalId 只入队一次；auto 被领取并执行 link_ack', async () => {
  await deliver({ from: 'alice', to: 'bob', text: 'one' });
  const a = await enqueueEffect({ approvalId: 'apv_auto_1', verb: 'link_ack', args: { name: 'bob', upTo: 1 }, mode: 'auto' });
  assert.equal(a.ok, true);
  assert.equal(a.duplicate, false);
  assert.equal(a.effect.state, 'queued');
  const b = await enqueueEffect({ approvalId: 'apv_auto_1', verb: 'link_ack', args: { name: 'bob', upTo: 1 }, mode: 'auto' });
  assert.equal(b.duplicate, true);
  assert.equal(b.effect.effectId, a.effect.effectId);

  const claimed = await claimDueEffect();
  assert.equal(claimed.ok, true);
  assert.equal(claimed.effect.state, 'running');
  assert.equal(claimed.effect.attempts, 1);
  const out = await executeEffect(claimed.effect);
  assert.equal(out.ok, true);
  const done = await appendEffectCompletion({ effectId: claimed.effect.effectId, state: 'done', result: out, attempts: claimed.effect.attempts });
  assert.equal(done.ok, true);
  assert.equal(readAckCursor('bob'), 1);
  const got = effectByApproval({ approvalId: 'apv_auto_1' });
  assert.equal(got.state, 'done');
  assert.equal(got.result.ok, true);
  assert.equal(effectSummary().counts.done >= 1, true);
});

test('effects：resume/notify/manual 初始状态正确，runner 不会领取', async () => {
  const resume = await enqueueEffect({ approvalId: 'apv_resume_1', verb: 'link_interrupt', args: { instance: 'x' }, mode: 'resume' });
  const notify = await enqueueEffect({ approvalId: 'apv_notify_1', verb: 'deploy.install', args: {}, mode: 'notify' });
  const manual = await enqueueEffect({ approvalId: 'apv_manual_1', verb: 'deploy.install', args: {}, mode: 'manual' });
  assert.equal(resume.effect.state, 'awaiting_retry');
  assert.equal(notify.effect.state, 'notified');
  assert.equal(manual.effect.state, 'manual');
  const claimed = await claimDueEffect();
  assert.equal(claimed.effect, null, '非 queued 的 effect 不该被领取');
});

test('effects：runner 崩溃后的 running 租约会重新排队', async () => {
  const e = await enqueueEffect({ approvalId: 'apv_crash_1', verb: 'link_ack', args: { name: 'bob', upTo: 1 }, mode: 'auto' });
  const claimed = await claimDueEffect({ effectId: e.effect.effectId });
  assert.equal(claimed.effect.effectId, e.effect.effectId);
  assert.equal(claimed.effect.state, 'running');
  const rec = await recoverExpiredEffects({ now: Date.now() + 120000 });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, 1);
  const after = readEffects({ approvalId: 'apv_crash_1' }).effects[0];
  assert.equal(after.state, 'queued');
  assert.equal(after.error.code, 'LEASE_EXPIRED');
});

test('effects：失败会重试；达到上限后 stalled 可见', async () => {
  const e = await enqueueEffect({ approvalId: 'apv_retry_1', verb: 'link_interrupt', args: { instance: 'nowhere' }, mode: 'auto' });
  const claimed = await claimDueEffect({ effectId: e.effect.effectId });
  assert.equal(claimed.effect.effectId, e.effect.effectId);
  const out = await executeEffect(claimed.effect);
  assert.equal(out.ok, false);
  await appendEffectCompletion({ effectId: e.effect.effectId, state: 'retry', error: out.error, retryMs: 60000, attempts: 1 });
  let cur = effectByApproval({ approvalId: 'apv_retry_1' });
  assert.equal(cur.state, 'queued');
  assert.equal(cur.error.code !== undefined, true);
  await appendEffectCompletion({ effectId: e.effect.effectId, state: 'stalled', error: { code: 'MAX_ATTEMPTS', message: '上限' }, attempts: 5 });
  cur = effectByApproval({ approvalId: 'apv_retry_1' });
  assert.equal(cur.state, 'stalled');
  assert.equal(effectSummary().counts.stalled >= 1, true);
  const raw = fs.readFileSync(effectsProjectionPath(), 'utf8');
  assert.match(raw, /"state": "stalled"/);
});

test('effects：flush 走完整链路，批准后的 link_ack 真正推进游标', async () => {
  await deliver({ from: 'alice', to: 'carol', text: 'two' });
  const enq = await enqueueApprovedEffect({
    approvalId: 'apv_flush_1', status: 'approved', verb: 'link_ack',
    args: { name: 'carol', upTo: 1 }, who: 'link-cli', requester: 'link-cli', mode: 'auto',
  });
  assert.equal(enq.ok, true);
  const r = await flush('test');
  assert.equal(r.ok, true);
  assert.ok(r.results.some((x) => x.ok && x.effectId === enq.effect.effectId));
  assert.equal(readAckCursor('carol'), 1);
  assert.equal(effectByApproval({ approvalId: 'apv_flush_1' }).state, 'done');
});

test('effects：未知动词不自动执行，标为 permanent 失败', async () => {
  const out = await executeEffect({ effectId: 'eff_unknown', verb: 'mystery.action', args: {} });
  assert.equal(out.ok, false);
  assert.equal(out.permanent, true);
  assert.equal(out.error.code, 'UNSUPPORTED_VERB');
});

test('审批接线：CLI 请求 link_interrupt → auto 入队；effect done 后重试返回 ALREADY_EXECUTED', async () => {
  const first = await gate({
    verb: 'link_interrupt', args: { instance: 'nowhere', session: 's1' }, who: 'link-cli',
    exec: async () => { throw new Error('must not execute before approval'); },
  });
  assert.equal(first.error.code, 'NEEDS_APPROVAL');
  assert.equal(first.approval.mode, 'auto');
  const d = await decideApproval({ approvalId: first.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(d.ok, true);
  assert.equal(d.effect.ok, true);
  assert.equal(d.effect.effect.mode, 'auto');
  assert.equal(d.effect.effect.state, 'queued');
  await appendEffectCompletion({ effectId: d.effect.effect.effectId, state: 'done', result: { ok: true, interrupted: 's1' }, attempts: 1 });

  let calls = 0;
  const retry = await gate({
    verb: 'link_interrupt', args: { instance: 'nowhere', session: 's1' }, who: 'link-cli', approvalId: first.approvalId,
    exec: async () => { calls += 1; return { ok: true }; },
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.alreadyExecuted, true);
  assert.equal(calls, 0, 'effect 已 done，不能再执行 exec');
  assert.equal(retry.result.interrupted, 's1');
});

test('审批接线：活跃会话请求 → resume 等待重试；重试执行一次后 effect done', async () => {
  const first = await gate({
    verb: 'link_interrupt', args: { instance: 'nowhere', session: 's2' }, who: 'agent-live',
    exec: async () => ({ ok: true }),
  });
  assert.equal(first.error.code, 'NEEDS_APPROVAL');
  assert.equal(first.approval.mode, 'resume');
  const d = await decideApproval({ approvalId: first.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(d.effect.effect.state, 'awaiting_retry');
  let calls = 0;
  const retry = await gate({
    verb: 'link_interrupt', args: { instance: 'nowhere', session: 's2' }, who: 'agent-live', approvalId: first.approvalId,
    exec: async () => { calls += 1; return { ok: true, interrupted: 's2' }; },
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.executed, true);
  assert.equal(calls, 1);
  const eff = effectByApproval({ approvalId: first.approvalId });
  assert.equal(eff.state, 'done');
  assert.equal(eff.result.interrupted, 's2');
});