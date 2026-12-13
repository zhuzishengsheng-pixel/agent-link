import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-test-'));
const prevHome = process.env.AGENT_LINK_HOME;
process.env.AGENT_LINK_HOME = tmp;
const coord = await import('#core/coord.mjs');

test('capability 登记 + 心跳新鲜度', async () => {
  const r = await coord.setCapability('a', { tools: ['video'], live: true, load: 0.2 });
  assert.equal(r.ok, true);
  await coord.setCapability('b', { tools: ['video'], live: true, load: 0.8 });
  await coord.setCapability('c', { tools: ['audio'], live: false, load: 0 });
  const list = coord.listCapabilities();
  assert.equal(list.capabilities.length, 3);
  assert.ok(list.capabilities.every((c) => c.fresh));
});

test('suggestOwner：live+能力+低负载优先', async () => {
  const r = coord.suggestOwner({ capability: 'video' });
  assert.equal(r.owner, 'a');
  const audio = coord.suggestOwner({ capability: 'audio' });
  assert.equal(audio.owner, 'c');
});

test('claim 冲突：心跳新鲜的他人认领不静默抢', async () => {
  const c1 = await coord.claimTask('t1', { instance: 'a' });
  assert.equal(c1.ok, true);
  const c2 = await coord.claimTask('t1', { instance: 'b' });
  assert.equal(c2.ok, false);
  assert.equal(c2.error.code, 'CLAIM_CONFLICT');
  const hb = await coord.heartbeatTask('t1', { instance: 'b', epoch: c1.claim.epoch });
  assert.equal(hb.ok, false);
  assert.equal(hb.error.code, 'NOT_OWNER');
  const stale = await coord.heartbeatTask('t1', { instance: 'a', epoch: 'wrong-epoch' });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'STALE_EPOCH');
});

test('同实例不同会话：一样排队，不静默抢；同会话重入放行', async () => {
  const first = await coord.claimTask('t3', { instance: 'w', sessionId: 's1', project: 'p:demo' });
  assert.equal(first.ok, true);
  const other = await coord.claimTask('t3', { instance: 'w', sessionId: 's2', project: 'p:demo' });
  assert.equal(other.ok, false);
  assert.equal(other.error.code, 'CLAIM_CONFLICT');
  assert.match(other.error.message, /w\/s1/);
  const hbOther = await coord.heartbeatTask('t3', { instance: 'w', sessionId: 's2' });
  assert.equal(hbOther.ok, false);
  assert.equal(hbOther.error.code, 'NOT_OWNER');
  const again = await coord.claimTask('t3', { instance: 'w', sessionId: 's1', project: 'p:demo' });
  assert.equal(again.ok, true, '同实例同会话的重入应放行');
});

test('coordStatus 按项目可见当前占用', async () => {
  const st = coord.coordStatus();
  const row = st.owned.find((o) => o.task === 't3');
  assert.ok(row, '有效租约应出现在 owned');
  assert.equal(row.instance, 'w');
  assert.equal(row.sessionId, 's1');
  assert.equal(row.project, 'p:demo');
  assert.equal(row.status, 'running');
});

test('项目级占用：他人认领能挡住写、释放后恢复', async () => {
  const c1 = await coord.claimNode('p:demo', { instance: 'w', sessionId: 's1' });
  assert.equal(c1.ok, true);
  assert.equal(c1.claim.kind, 'project');

  const other = await coord.claimNode('p:demo', { instance: 'w', sessionId: 's2' });
  assert.equal(other.ok, false);
  assert.equal(other.error.code, 'CLAIM_CONFLICT');

  const gateOther = coord.nodeGate({ nodeId: 'p:demo', instance: 'w', sessionId: 's2' });
  assert.equal(gateOther.ok, false);
  assert.equal(gateOther.error.code, 'NODE_BUSY');
  assert.equal(gateOther.owner.sessionId, 's1');

  const gateMine = coord.nodeGate({ nodeId: 'p:demo', instance: 'w', sessionId: 's1' });
  assert.equal(gateMine.ok, true, 'owner 自己写应放行');

  const gateFree = coord.nodeGate({ nodeId: 'p:untouched', instance: 'w', sessionId: 's2' });
  assert.equal(gateFree.ok, true, '没人认领的项目应放行');

  const badRelease = await coord.releaseNode('p:demo', { instance: 'w', sessionId: 's2' });
  assert.equal(badRelease.ok, false);
  assert.equal(badRelease.error.code, 'NOT_OWNER');

  const rel = await coord.releaseNode('p:demo', { instance: 'w', sessionId: 's1' });
  assert.equal(rel.ok, true);
  assert.equal(rel.released, true);

  const after = coord.nodeGate({ nodeId: 'p:demo', instance: 'w', sessionId: 's2' });
  assert.equal(after.ok, true, '释放后应恢复可用');
});

test('交付/验收：deliver 不是 accepted，accept 才 accepted', async () => {
  const c = await coord.claimTask('t2', { instance: 'a' });
  assert.equal(c.ok, true);
  const d = await coord.deliverTask('t2', { instance: 'a', epoch: c.claim.epoch, artifact: '/x.mp4' });
  assert.equal(d.ok, true);
  assert.equal(d.claim.status, 'delivered');
  const a = await coord.acceptTask('t2', { instance: 'a', epoch: c.claim.epoch, by: 'human:test' });
  assert.equal(a.ok, true);
  assert.equal(a.claim.status, 'accepted');
  const ev = coord.readEvents(0, 500);
  assert.ok(ev.events.some((e) => e.type === 'claim'));
  assert.ok(ev.events.some((e) => e.type === 'deliver'));
  assert.ok(ev.events.some((e) => e.type === 'accept'));
  assert.equal(ev.hasMore, false, '一页取完就不该还有');
  assert.equal(ev.nextSince, ev.totalLines, '游标只推进到实际扫过的行数');
  const inc = coord.readEvents(ev.nextSince, 10);
  assert.equal(inc.events.length, 0);
  assert.equal(inc.staleCursor, false, '游标正好在末尾不算过期，不该触发重放');
  assert.equal(inc.nextSince, ev.nextSince, '无新事件时游标不动');
});

after(() => {
  if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});