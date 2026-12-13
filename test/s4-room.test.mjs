import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { postMessage } from '../adapters/room.mjs';
import { sendWithFallback } from '#delivery/router.mjs';

function startMcp({ withSession = true, id = 42 } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw || '{}'); } catch { /* 非 JSON */ }
      const json = (code, obj, headers = {}) => {
        res.writeHead(code, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(obj));
      };
      if (body && body.method === 'initialize') {
        return json(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } }, withSession ? { 'mcp-session-id': 'sid-test' } : {});
      }
      if (body && body.method === 'notifications/initialized') { res.writeHead(200); return res.end(''); }
      if (body && body.method === 'tools/call') {
        seen.push(body.params.arguments);
        return json(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ id }) }] } });
      }
      res.writeHead(404); res.end('{}');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, seen, port: server.address().port })));
}

function configFor(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-s4-'));
  const peers = path.join(dir, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify([{ label: 'stub', keyHex: 'ab'.repeat(32) }]));
  return {
    peersPath: peers,
    instances: { stub: { kind: 'local-app', port, managementSession: 'sess-1', keyLabel: 'stub', peerLabel: 'peer' } },
  };
}

test('S4 房间兜底与亮红', async (t) => {
  const { server, seen, port } = await startMcp();
  t.after(() => new Promise((r) => server.close(r)));
  const roomUrl = `http://127.0.0.1:${port}/mcp/`;

  await t.test('直接写房间：拿到 id 才算写入', async () => {
    const r = await postMessage({ text: 'hello', url: roomUrl });
    assert.equal(r.ok, true);
    assert.equal(r.id, 42);
    assert.equal(seen.at(-1).content, 'hello');
  });

  await t.test('主通道死 → 写房间 + delivered=false + next 带房号', async () => {
    const cfg = configFor(9); // 9 端口没人听
    const r = await sendWithFallback('stub', { text: '原始正文' }, { config: cfg, roomUrl });
    assert.equal(r.ok, false);
    assert.equal(r.delivered, false, '绝不能把写房当送达');
    assert.equal(r.fallback.posted, true);
    assert.equal(r.fallback.messageId, 42);
    assert.match(r.error.next, /房间 #42/);
    const roomText = seen.at(-1).content;
    assert.match(roomText, /^\[BLOCK\] task=link/);
    assert.match(roomText, /原始正文/);
  });

  await t.test('房间也写不进去 → 明确报房间失败', async () => {
    const cfg = configFor(9);
    const r = await sendWithFallback('stub', { text: 'x' }, { config: cfg, roomUrl: 'http://127.0.0.1:9/mcp/' });
    assert.equal(r.delivered, false);
    assert.equal(r.fallback.posted, false);
    assert.match(r.error.next, /房间也写不进去/);
  });

  await t.test('参数名写错 → 直接报错，不许静默打到默认地址', async () => {
    const r = await postMessage({ text: 'x', roomUrl: 'http://127.0.0.1:1/mcp/' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BLOCKED');
    assert.match(r.message, /unknown option/);
  });

  await t.test('session 握手失败 → NO_CHANNEL', async () => {
    const bad = await startMcp({ withSession: false });
    try {
      const r = await postMessage({ text: 'x', url: `http://127.0.0.1:${bad.port}/mcp/` });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'NO_CHANNEL');
    } finally {
      await new Promise((res) => bad.server.close(res));
    }
  });
});
