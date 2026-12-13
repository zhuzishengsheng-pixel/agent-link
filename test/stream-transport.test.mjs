import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { streamEndpoint, openTransportStream } from '#delivery/router.mjs';

function transport(endpoint, capabilities = ['deliver', 'stream']) {
  return { id: 'mock-stream', type: 'http-api', capabilities, endpoint };
}

function serve(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/events` });
    });
  });
}

function close(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('streamEndpoint：能力/入口校验不猜不连', () => {
  const noCap = streamEndpoint(transport({ url: 'http://127.0.0.1:1/events' }, ['deliver']));
  assert.equal(noCap.ok, false);
  assert.equal(noCap.error.code, 'NO_STREAM_CAPABILITY');

  const noEp = streamEndpoint(transport(null));
  assert.equal(noEp.ok, false);
  assert.equal(noEp.error.code, 'NO_ENDPOINT');

  const byUrl = streamEndpoint(transport({ url: 'http://127.0.0.1:18890/api/tree/events' }));
  assert.equal(byUrl.ok, true);
  assert.match(byUrl.url, /^http:\/\/127\.0\.0\.1:18890\/api\/tree\/events$/);

  const byEnv = streamEndpoint(transport({ host: '127.0.0.1', portEnv: 'MOCK_STREAM_PORT', path: '/sse' }), { env: { MOCK_STREAM_PORT: '4321' } });
  assert.equal(byEnv.ok, true);
  assert.match(byEnv.url, /^http:\/\/127\.0\.0\.1:4321\/sse$/);

  const badProto = streamEndpoint(transport({ url: 'ftp://127.0.0.1/x' }));
  assert.equal(badProto.ok, false);
  assert.equal(badProto.error.code, 'NO_ENDPOINT');
});

test('openTransportStream：正常事件流按 SSE 解析', async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: ping\ndata: one\n\n');
    res.write('id: 7\ndata: two\ndata: three\n\n');
    res.end();
  });
  try {
    const r = await openTransportStream(transport({ url }), { timeoutMs: 3000, maxEvents: 10 });
    assert.equal(r.ok, true);
    assert.equal(r.ended, 'end');
    assert.equal(r.events.length, 2);
    assert.deepEqual(r.events[0], { event: 'ping', id: null, data: 'one' });
    assert.deepEqual(r.events[1], { event: null, id: '7', data: 'two\nthree' });
  } finally {
    await close(server);
  }
});

test('openTransportStream：maxEvents 有界截断', async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < 5; i += 1) res.write(`data: ${i}\n\n`);
    // 不 end：验证客户端到上限后主动取消
  });
  try {
    const r = await openTransportStream(transport({ url }), { timeoutMs: 3000, maxEvents: 2 });
    assert.equal(r.ok, true);
    assert.equal(r.events.length, 2);
    assert.equal(r.truncated, true);
    assert.equal(r.ended, 'max-events');
  } finally {
    await close(server);
  }
});

test('openTransportStream：非 200 与非 SSE 都是结构化错误', async () => {
  const s1 = await serve((req, res) => { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('nope'); });
  try {
    const r = await openTransportStream(transport({ url: s1.url }), { timeoutMs: 2000 });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'HTTP_STATUS');
    assert.equal(r.status, 503);
  } finally { await close(s1.server); }

  const s2 = await serve((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  try {
    const r = await openTransportStream(transport({ url: s2.url }), { timeoutMs: 2000 });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BAD_CONTENT_TYPE');
  } finally { await close(s2.server); }
});

test('openTransportStream：超时零事件 → TIMEOUT；已有事件 → ok+ended=timeout', async () => {
  const silent = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // 保持连接，不发事件
  });
  try {
    const r = await openTransportStream(transport({ url: silent.url }), { timeoutMs: 150 });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'TIMEOUT');
  } finally { await close(silent.server); }

  const partial = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    // 之后保持连接直到客户端超时
  });
  try {
    const r = await openTransportStream(transport({ url: partial.url }), { timeoutMs: 150, maxEvents: 10 });
    assert.equal(r.ok, true);
    assert.equal(r.events.length, 1);
    assert.equal(r.ended, 'timeout');
    assert.equal(r.truncated, true);
    assert.equal(r.warning.code, 'TIMEOUT');
  } finally { await close(partial.server); }
});
