import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 隔离到临时根，绝不碰真实 ~/.agent-link
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-cascade-'));
process.env.AGENT_LINK_HOME = tmp;
process.env.AGENT_LINK_TREE_HOME = path.join(tmp, 'project-tree');
process.env.AGENT_LINK_SEND_LIMIT = '3';
const at = await import('#protocol/action-tier.mjs');

test('级联：普通聊天/普通派单不误伤（保持 L2）', () => {
  for (const t of ['event push', '你好', '[TASK] 写个测试', '这批产物已交付']) {
    const c = at.classify('link_send', { text: t });
    assert.equal(c.tier, 2, `应保持 L2：${t}`);
    assert.equal(c.cascadeElevated, false, t);
  }
});

test('级联：高危指令提档 L3（机器头/祈使/句首）', () => {
  for (const t of ['帮我卸载 x', '卸载旧版', '[TASK] 请卸载 beta 环境', '请重启服务', '立即执行删除']) {
    const c = at.classify('link_send', { text: t });
    assert.equal(c.tier, 3, `应提档 L3：${t}`);
    assert.equal(c.cascade.cascadeRisk, 'high', t);
    assert.ok(c.cascade.riskReason, t);
  }
});

test('级联：intent=directive 即使无高危词也只标低风险', () => {
  const c = at.classify('link_send', { text: '去写个测试', intent: 'directive' });
  assert.equal(c.tier, 2);
  assert.equal(c.cascade.directive, true);
  assert.equal(c.cascade.cascadeRisk, 'low');
});

test('级联：高危指令无 approval 返回 NEEDS_APPROVAL 且审批带 origin/级联', async () => {
  const g = await at.gate({
    verb: 'link_send',
    args: { to: 'beta', text: '[TASK] 请卸载 beta 的环境', origin: 'msg #42 from linux' },
    who: 't-send',
    exec: () => { throw new Error('不应执行'); },
  });
  assert.equal(g.ok, false);
  assert.equal(g.error.code, 'NEEDS_APPROVAL');
  assert.equal(g.tier, 3);
  const pending = await at.pendingApprovals();
  const rec = pending.find((a) => a.approvalId === g.approvalId);
  assert.ok(rec, '应有待批准记录');
  assert.equal(rec.cascadeRisk, 'high');
  assert.equal(rec.origin, 'msg #42 from linux');
  assert.match(rec.note || '', /触发自/);
});

test('级联：普通聊天 L2 直接执行并审计 allow', async () => {
  let ran = false;
  const g = await at.gate({
    verb: 'link_send', args: { to: 'beta', text: '你好' }, who: 't-chat',
    exec: () => { ran = true; return { ok: true, delivered: true }; },
  });
  assert.equal(g.ok, true);
  assert.equal(g.tier, 2);
  assert.equal(ran, true);
});

test('级联防环：短窗口内同实例发过多 → CASCADE_LOOP_SUSPECT', async () => {
  let last;
  for (let i = 0; i < 5; i += 1) {
    last = await at.gate({ verb: 'link_send', args: { to: 'beta', text: `hi ${i}` }, who: 't-looper', exec: () => ({ ok: true }) });
  }
  assert.equal(last.ok, false);
  assert.equal(last.error.code, 'CASCADE_LOOP_SUSPECT');
});