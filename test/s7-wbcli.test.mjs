import test from 'node:test';
import assert from 'node:assert/strict';
import { sendViaCli } from '../adapters/wb-cli.mjs';

const fake = (payload) => async () => payload;

test('WorkBuddy CLI 适配器（登录前的行为必须明确）', async (t) => {
  await t.test('未登录 → AUTH_REQUIRED，带一次性登录指引', async () => {
    const r = await sendViaCli('hi', {}, { exec: fake({ code: 1, killed: false, stdout: '', stderr: 'Authentication required. Please use /login command to sign in to your account' }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'AUTH_REQUIRED');
    assert.match(r.next, /login/);
  });

  await t.test('正常返回 → 取到回复与会话 id', async () => {
    const r = await sendViaCli('hi', {}, { exec: fake({ code: 0, killed: false, stdout: JSON.stringify({ result: 'OK', session_id: 'abc-123' }), stderr: '' }) });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'wb-cli');
    assert.equal(r.reply, 'OK');
    assert.equal(r.sessionId, 'abc-123');
  });

  await t.test('非 JSON 输出 → 原样作为回复', async () => {
    const r = await sendViaCli('hi', {}, { exec: fake({ code: 0, killed: false, stdout: 'plain answer', stderr: '' }) });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'plain answer');
  });

  await t.test('超时 → TIMEOUT', async () => {
    const r = await sendViaCli('hi', { timeoutMs: 10 }, { exec: fake({ code: null, killed: true, stdout: '', stderr: '' }) });
    assert.equal(r.code, 'TIMEOUT');
  });

  await t.test('空正文 → BLOCKED', async () => {
    const r = await sendViaCli('   ');
    assert.equal(r.code, 'BLOCKED');
  });
});
