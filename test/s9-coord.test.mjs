import test from 'node:test';
import assert from 'node:assert/strict';
import { sendWithFallback, ensureCoord } from '#delivery/router.mjs';
import { _clearCache } from '../adapters/wb-gateway.mjs';

const SID = 'sess-1';

function captureFetch() {
  const posts = [];
  const fn = async (url, init = {}) => {
    if (url.endsWith('/api/v1/sessions/live')) {
      return { status: 200, json: async () => ({ data: { sessionId: SID, writerOccupied: false } }) };
    }
    if (url.includes('/reply') && init.method === 'POST') {
      posts.push(JSON.parse(init.body));
      return { status: 200, json: async () => ({ delivered: true }), text: async () => '' };
    }
    throw new Error('unexpected url ' + url);
  };
  return { fn, posts };
}

const fakeDiscover = async () => ({ host: '127.0.0.1', port: 63529, password: 'pw' });

test('ensureCoord 前缀（幂等）', async (t) => {
  await t.test('普通正文加 [COORD]', () => assert.equal(ensureCoord('hi'), '[COORD] hi'));
  await t.test('已带 [COORD] 不重复', () => assert.equal(ensureCoord('[COORD] hi'), '[COORD] hi'));
  await t.test('已带 【协调】 不重复', () => assert.equal(ensureCoord('【协调】hi'), '【协调】hi'));
  await t.test('空正文也加前缀', () => assert.equal(ensureCoord(''), '[COORD] '));
});

test('router 网关分支默认带 [COORD]（单播到 workbuddy）', async (t) => {
  t.afterEach(() => _clearCache());

  await t.test('默认：发往 workbuddy 的正文带 [COORD]', async () => {
    _clearCache();
    const { fn, posts } = captureFetch();
    const r = await sendWithFallback('workbuddy', { text: 'hi' }, { fallback: false, fetchImpl: fn, exec: fakeDiscover });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'wb-gateway');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text, '[COORD] hi');
  });

  await t.test('coord:false 关闭前缀', async () => {
    _clearCache();
    const { fn, posts } = captureFetch();
    await sendWithFallback('workbuddy', { text: 'hi' }, { fallback: false, coord: false, fetchImpl: fn, exec: fakeDiscover });
    assert.equal(posts[0].text, 'hi');
  });

  await t.test('正文已带标记不双重前缀', async () => {
    _clearCache();
    const { fn, posts } = captureFetch();
    await sendWithFallback('workbuddy', { text: '[COORD] already' }, { fallback: false, fetchImpl: fn, exec: fakeDiscover });
    assert.equal(posts[0].text, '[COORD] already');
  });
});
