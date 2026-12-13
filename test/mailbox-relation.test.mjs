// 识别契约：一条来信与「我」的关系必须能一眼判定（direct / mentioned / cc），
// 回信地址必须现成（replyTo）。全部只看信封字段，不解析正文、不猜。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relationOf, inbox } from '#delivery/mailbox.mjs';

const ME = 'workbuddy';
const MY_SID = '3f13dcc6-94a7-42e7-891f-791628eb50f9';

test('relation：发给我这个会话 = direct', () => {
  assert.equal(relationOf({ to: ME, toSession: MY_SID, from: 'win-main' }, ME, MY_SID), 'direct');
  assert.equal(relationOf({ to: ME, from: 'win-main' }, ME, MY_SID), 'direct', '无 toSession 的实例级旧信也算给我');
});

test('relation：同实例的另一个会话 = cc（不抢别人的信）', () => {
  assert.equal(relationOf({ to: ME, toSession: 'other-session', from: 'win-main' }, ME, MY_SID), 'cc');
});

test('relation：群聊点名才叫 mentioned，正文带 @ 不算', () => {
  assert.equal(relationOf({ to: 'all', scope: 'group', meta: { mentions: [ME] }, from: 'win-sec' }, ME, MY_SID), 'mentioned');
  assert.equal(relationOf({ to: 'all', scope: 'group', text: `@${ME} 看下`, from: 'win-sec' }, ME, MY_SID), 'cc');
  assert.equal(relationOf({ to: ME, toSession: MY_SID, meta: { mentions: [ME] }, from: 'x' }, ME, MY_SID), 'direct+mentioned');
});

test('inbox：每条消息自带 replyTo、mentionsMe、relation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-rel-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = root;
  try {
    const box = path.join(root, 'mailbox');
    fs.mkdirSync(box, { recursive: true });
    const tag = '3f13dcc6-94a7-42e7-891f-791628eb50f9-385befe18e';
    fs.writeFileSync(path.join(box, `${ME}~${tag}.jsonl`), [
      JSON.stringify({ v: 2, msgId: 'msg_1', seq: 1, from: 'win-main', fromSession: 'sess-main', to: ME, toSession: MY_SID, text: '收货', scope: 'agent', at: '2026-12-13T00:00:01.000Z' }),
      JSON.stringify({ v: 2, msgId: 'msg_2', seq: 2, from: 'win-sec', fromSession: 'sess-sec', to: ME, toSession: MY_SID, text: '群里说 @workbuddy', scope: 'group', meta: { tag: 'PING', mentions: [ME] }, at: '2026-12-13T00:00:02.000Z' }),
      '',
    ].join('\n'), 'utf8');

    const r = inbox({ name: ME, sessionId: MY_SID, since: 0, limit: 10 });
    assert.equal(r.ok, true, JSON.stringify(r.error || {}));
    assert.equal(r.messages.length, 2);

    const [m1, m2] = r.messages;
    assert.deepEqual(m1.replyTo, { to: 'win-main', toSession: 'sess-main' }, '回信地址直接可填');
    assert.equal(m1.relation, 'direct');
    assert.equal(m1.mentionsMe, false);

    assert.equal(m2.relation, 'direct+mentioned');
    assert.equal(m2.mentionsMe, true, 'meta.mentions 显式点名');
    assert.deepEqual(m2.replyTo, { to: 'win-sec', toSession: 'sess-sec' });
  } finally {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
  }
});
