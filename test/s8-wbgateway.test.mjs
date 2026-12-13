import test from 'node:test';
import assert from 'node:assert/strict';
import { sendViaGateway, discoverGateway, _clearCache } from '../adapters/wb-gateway.mjs';

const GW = { host: '127.0.0.1', port: 63529, password: 'test-pw' };
const SID = '650cfe22-4af3-4b17-89c3-50c96894b680';
const BANNER = '  CodeBuddy Code HTTP Server\n\n  Endpoint    http://127.0.0.1:63529\n  Password    test-pw\n';

function fakeFetch({ liveStatus = 200, replyStatus = 200, delivered = true } = {}) {
  return async (url, init = {}) => {
    if (url.endsWith('/api/v1/sessions/live')) {
      return { status: liveStatus, json: async () => ({ data: { sessionId: SID, writerOccupied: false } }) };
    }
    if (url.includes('/reply') && init.method === 'POST') {
      return { status: replyStatus, json: async () => ({ delivered }), text: async () => JSON.stringify({ delivered }) };
    }
    throw new Error('unexpected url ' + url);
  };
}

test('WorkBuddy 会话注入适配器（sidecar 管道发现）', async (t) => {
  t.afterEach(() => _clearCache());

  await t.test('discoverGateway 从管道 banner 提取端口和口令并缓存', async () => {
    _clearCache();
    let calls = 0;
    const _listPipes = () => ['workbuddy-abc-sidecar-data-sess1-xyz'];
    const _readPipe = async () => { calls++; return BANNER; };
    const a = await discoverGateway({ _listPipes, _readPipe });
    const b = await discoverGateway({ _listPipes, _readPipe });
    assert.equal(a.port, 63529);
    assert.equal(a.password, 'test-pw');
    assert.equal(b.port, 63529);
    assert.equal(calls, 1);
  });

  await t.test('discoverGateway 无管道 able NO_CHANNEL', async () => {
    _clearCache();
    const _listPipes = () => ['some-other-pipe'];
    await assert.rejects(() => discoverGateway({ _listPipes }), (e) => e.code === 'NO_CHANNEL');
  });

  await t.test('discoverGateway 管道无有效 banner able NO_CHANNEL', async () => {
    _clearCache();
    const _listPipes = () => ['workbuddy-abc-sidecar-data-sess1-xyz'];
    const _readPipe = async () => 'garbage output';
    await assert.rejects(() => discoverGateway({ _listPipes, _readPipe }), (e) => e.code === 'NO_CHANNEL');
  });

  await t.test('正常投递 able delivered + sessionId', async () => {
    const r = await sendViaGateway('hi', { _gw: GW, fetchImpl: fakeFetch() });
    assert.equal(r.ok, true);
    assert.equal(r.delivered, true);
    assert.equal(r.via, 'wb-gateway');
    assert.equal(r.sessionId, SID);
  });

  await t.test('空正文 able BLOCKED', async () => {
    const r = await sendViaGateway('   ', { _gw: GW, fetchImpl: fakeFetch() });
    assert.equal(r.code, 'BLOCKED');
  });

  await t.test('发现失败 able sendViaGateway 返回 NO_CHANNEL', async () => {
    _clearCache();
    const discover = async () => { const e = new Error('no pipe'); e.code = 'NO_CHANNEL'; throw e; };
    const r = await sendViaGateway('hi', { discover, fetchImpl: fakeFetch() });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NO_CHANNEL');
  });

  await t.test('端口失效 able 重新发现并重试成功', async () => {
    _clearCache();
    let discovered = 0;
    const discover = async () => { discovered++; return { ...GW, port: 63529 + discovered }; };
    let postCalls = 0;
    const fetchImpl = async (url, init = {}) => {
      if (url.endsWith('/sessions/live')) return { status: 200, json: async () => ({ data: { sessionId: SID } }) };
      if (init.method === 'POST') { postCalls++; if (postCalls === 1) throw new Error('connect ECONNREFUSED'); return { status: 200, json: async () => ({ delivered: true }), text: async () => '' }; }
      throw new Error('unexpected ' + url);
    };
    const r = await sendViaGateway('hi', { discover, fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(r.rediscovered, true);
    assert.ok(discovered >= 2);
  });

  await t.test('409 不是活会话 able BLOCKED 带 next', async () => {
    const r = await sendViaGateway('hi', { _gw: GW, sessionId: 'wrong-id', fetchImpl: fakeFetch({ replyStatus: 409 }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BLOCKED');
    assert.ok(r.next);
  });

  await t.test('指定 sessionId 跳过 live 查询', async () => {
    let liveCalled = false;
    const fetchImpl = async (url, init = {}) => {
      if (url.endsWith('/sessions/live')) { liveCalled = true; return { status: 200, json: async () => ({ data: { sessionId: SID } }) }; }
      if (init.method === 'POST') return { status: 200, json: async () => ({ delivered: true }), text: async () => '' };
      throw new Error('unexpected ' + url);
    };
    const r = await sendViaGateway('hi', { _gw: GW, sessionId: SID, fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(liveCalled, false);
  });
});
