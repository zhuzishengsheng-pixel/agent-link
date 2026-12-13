import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prev = {
  home: process.env.AGENT_LINK_HOME,
  tree: process.env.AGENT_LINK_TREE_HOME,
  ttl: process.env.AGENT_LINK_APPROVAL_TTL_MS,
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-v2-'));
process.env.AGENT_LINK_HOME = path.join(root, 'home');
process.env.AGENT_LINK_TREE_HOME = path.join(root, 'tree');
fs.mkdirSync(process.env.AGENT_LINK_TREE_HOME, { recursive: true });
const { gate, listApprovals, decideApproval } = await import('#protocol/action-tier.mjs');

function restore() {
  for (const [k, v] of Object.entries(prev)) {
    const name = k === 'home' ? 'AGENT_LINK_HOME' : k === 'tree' ? 'AGENT_LINK_TREE_HOME' : 'AGENT_LINK_APPROVAL_TTL_MS';
    if (v === undefined) delete process.env[name]; else process.env[name] = v;
  }
  fs.rmSync(root, { recursive: true, force: true });
}

test.after(restore);

test('同一个待批准动作重复发起只保留一条，重复批准幂等', async () => {
  const args = { instance: 'demo', session: 's1' };
  const r1 = await gate({ verb: 'link_interrupt', args, who: 'agent-a', exec: async () => ({ ok: true }) });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'NEEDS_APPROVAL');
  const r2 = await gate({ verb: 'link_interrupt', args, who: 'agent-a', exec: async () => ({ ok: true }) });
  assert.equal(r2.error.code, 'NEEDS_APPROVAL');
  assert.equal(r2.approvalId, r1.approvalId, '同参数同策略应复用 pending');
  const list = await listApprovals({ pendingOnly: true });
  assert.equal(list.pending.length, 1);
  const a = await decideApproval({ approvalId: r1.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(a.ok, true);
  const again = await decideApproval({ approvalId: r1.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(again.ok, true);
  assert.equal(again.unchanged, true);
});

test('过期 pending 不再出现在待批准列表', async () => {
  process.env.AGENT_LINK_APPROVAL_TTL_MS = '5';
  const r = await gate({ verb: 'link_interrupt', args: { instance: 'expired' }, who: 'agent-b', exec: async () => ({ ok: true }) });
  assert.equal(r.error.code, 'NEEDS_APPROVAL');
  await new Promise((resolve) => setTimeout(resolve, 25));
  const list = await listApprovals({ pendingOnly: true });
  assert.equal(list.pending.some((x) => x.approvalId === r.approvalId), false);
});