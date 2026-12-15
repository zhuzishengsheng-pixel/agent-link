// 行动契约：只有「谁做、做什么、什么算完」齐了的消息才算待办。
// 这里把规则钉成测试——以后谁想放宽，先看这组断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { intentOf, isActionable, isPendingFor, deliver, inbox, INTENTS } from '#delivery/mailbox.mjs';

const ME = 'workbuddy';
const SID = 'sess-1';

test('intent：显式优先，其次按 tag 推断，都没有就是 fyi', () => {
  assert.equal(intentOf({ meta: { intent: 'action' } }), 'action');
  assert.equal(intentOf({ intent: 'ASK' }), 'ask', '大小写归一');
  assert.equal(intentOf({ meta: { tag: 'ACTION' } }), 'action');
  assert.equal(intentOf({ meta: { tag: 'REPLY' } }), 'reply');
  assert.equal(intentOf({ meta: { tag: 'TEST' } }), 'test');
  assert.equal(intentOf({ meta: { tag: '随便写的' } }), 'fyi', '不认识的标签不猜成待办');
  assert.equal(intentOf({}), 'fyi');
  assert.equal(intentOf({ meta: { intent: '不存在的类型' } }), 'fyi', '非法值不崩、不当待办');
});

test('actionable：action / ask / report 值得打断，其余不打断', () => {
  for (const i of INTENTS) {
    // report = 执行结果/回执：要读一遍确认（fyi/ack 才是纯告知）。
    const want = i === 'action' || i === 'ask' || i === 'report';
    assert.equal(isActionable({ meta: { intent: i } }), want, i);
  }
});

test('pending：自发自收 / 没指会话 / 指了别会话 / 非 action 都不算待办', () => {
  const base = { from: 'win-sec', to: ME, toSession: SID, meta: { intent: 'action' } };
  assert.equal(isPendingFor(base, ME), true, '别人指着我这个会话下达行动');

  assert.equal(isPendingFor({ ...base, from: ME }, ME), false, '自发自收不是待办');
  assert.equal(isPendingFor({ ...base, toSession: null }, ME), false, '没指会话就不知道该谁做');
  assert.equal(isPendingFor({ ...base, toSession: 'sess-2' }, ME, SID), false, '指了别的会话不是我的');
  assert.equal(isPendingFor({ ...base, meta: { intent: 'fyi' } }, ME), false, '告知不算待办');
  assert.equal(isPendingFor({ ...base, meta: { intent: 'test' } }, ME), false, '自测不算待办');
});

test('deliver：action 缺 expectedAction/doneWhen 直接拒，不投递', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-act-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = root;
  try {
    const noAction = await deliver({ from: 'a', to: ME, toSession: SID, text: '干活', meta: { intent: 'action' } });
    assert.equal(noAction.ok, false);
    assert.equal(noAction.error.code, 'INTENT_INCOMPLETE');

    const noDone = await deliver({ from: 'a', to: ME, toSession: SID, text: '干活', meta: { intent: 'action', expectedAction: '修好 X' } });
    assert.equal(noDone.ok, false);
    assert.equal(noDone.error.code, 'INTENT_INCOMPLETE', '没有验收条件同样拒');

    const ok = await deliver({
      from: 'a', to: ME, toSession: SID, text: '修好 X',
      meta: { intent: 'action', expectedAction: '修好 X', doneWhen: 'X 的单测通过' },
    });
    assert.equal(ok.ok, true, JSON.stringify(ok.error || {}));

    const bad = await deliver({ from: 'a', to: ME, toSession: SID, text: 'x', meta: { intent: '瞎写' } });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'BAD_INPUT', '非法 intent 不静默降级');

    // 隔离 home：test 信必须能写。测试要验证的就是「投递→读取→提醒」这条真链路，
    // 用 mock 替身测不出来；隔离的是数据目录，不是行为。
    const t = await deliver({ from: 'a', to: ME, toSession: SID, text: '自测', meta: { intent: 'test' } });
    assert.equal(t.ok, true, JSON.stringify(t.error || {}));

    // 生产 home：在写盘之前就拒，不污染真实信箱与未读计数。
    process.env.AGENT_LINK_HOME = path.join(os.homedir(), '.agent-link');
    const prod = await deliver({ from: 'a', to: ME, toSession: SID, text: '自测', meta: { intent: 'test' } });
    assert.equal(prod.ok, false);
    assert.equal(prod.error.code, 'TEST_MAIL_REJECTED', '生产目录必须拒');
  } finally {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
  }
});

test('inbox：未读数与待办数分开报', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-inb-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = root;
  try {
    await deliver({ from: 'a', to: ME, toSession: SID, text: '告知', meta: { intent: 'fyi' } });
    await deliver({ from: 'b', to: ME, toSession: SID, text: '回执', meta: { intent: 'ack' } });
    await deliver({ from: 'c', to: ME, toSession: SID, text: '修 Z', meta: { intent: 'action', expectedAction: '修 Z', doneWhen: 'Z 通过' } });

    const r = inbox({ name: ME, sessionId: SID, since: 0, limit: 10 });
    assert.equal(r.ok, true, JSON.stringify(r.error || {}));
    assert.equal(r.unread, 3, '未读是全部新消息');
    assert.equal(r.pending, 1, '待办只有那条 action');
  } finally {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
  }
});
