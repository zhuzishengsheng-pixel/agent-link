#!/usr/bin/env node
// 隔离自测：假 MCP hub（Streamable HTTP + SSE）+ 假 wb。不依赖 WorkBuddy。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const core = require('../shared/core.js');

const EVIDENCE = path.join(HERE, '..', '..', '..', 'evidence', '20261114-wb-extension');
const RESULT = path.join(EVIDENCE, 'selftest-result.json');

function startFakeHub(state) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end('{}'); return; }
      const respond = (obj, extra = {}) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', ...extra });
        res.end(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
      };
      if (msg.method === 'initialize') {
        return respond({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-hub' } } }, { 'mcp-session-id': state.sid });
      }
      if (msg.method === 'tools/call') {
        const { name, arguments: args = {} } = msg.params || {};
        if (name === 'link_register') {
          state.registered = args.name;
          return respond({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, name: args.name }) }] } });
        }
        if (name === 'link_wait') {
          const since = Number(args.since) || 0;
          const fresh = state.inbox.filter((m) => m.id > since);
          const messages = fresh.slice(0, 50);
          return respond({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, name: args.name, messages, nextSince: messages.length ? messages[messages.length - 1].id : since, timedOut: !messages.length }) }] } });
        }
        if (name === 'link_send') {
          state.outbox.push({ to: args.to, from: args.from, text: args.text, at: Date.now() });
          return respond({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, delivered: true }) }] } });
        }
        return respond({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'unknown tool' }) }] } });
      }
      respond({ jsonrpc: '2.0', id: msg.id, result: {} });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function makeFakeWb(state) {
  const handlers = new Map();
  const wb = {
    conversations: {
      sendPrompt: (cid, blocks, opts) => {
        state.sends.push({ cid, blocks, opts });
        setTimeout(() => {
          const h = handlers.get('wb:conversation:timelineEvent');
          if (!h) return;
          const payload1 = { conversationId: cid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from ' } } };
          const payload2 = { conversationId: cid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WB' } } };
          const done = { conversationId: cid, update: { sessionUpdate: 'session_end_turn' } };
          h(payload1); h(payload2); h(done);
        }, 20);
        return Promise.resolve({ accepted: true });
      },
      requestEntries: () => Promise.resolve({ entries: [] }),
      get: () => Promise.resolve({}),
      list: () => Promise.resolve([])
    },
    on: (event, handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    }
  };
  return wb;
}

async function run() {
  const t0 = Date.now();
  const results = [];
  const check = (name, cond, detail) => {
    results.push({ name, pass: !!cond, detail: detail ?? null });
    console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : ''));
  };

  check('parseEnvelope 前缀解析', (() => {
    const a = core.parseEnvelope('[wb:abc123] 你好');
    const b = core.parseEnvelope('裸文本', { conversationId: 'meta-id' });
    return a.conversationId === 'abc123' && a.prompt === '你好' && b.conversationId === 'meta-id' && b.prompt === '裸文本';
  })());

  const hubState = { sid: 'fake-session-1', inbox: [], outbox: [], registered: null };
  const server = await startFakeHub(hubState);
  const port = server.address().port;

  const wbState = { sends: [] };
  const wb = makeFakeWb(wbState);
  const persisted = [];
  const bridge = core.createBridge({
    wb,
    config: { hubUrl: `http://127.0.0.1:${port}/mcp/`, agentName: 'workbuddy-wb', pollTimeoutMs: 300, replyTimeoutMs: 3000, replyIdleMs: 200 },
    state: { cursor: 0 },
    persist: (s) => persisted.push({ ...s }),
    log: () => {}
  });

  hubState.inbox.push({ id: 1, from: 'qoder-main', to: 'workbuddy-wb', text: '[wb:conv-42] 请回答：一加一等于几？', at: new Date().toISOString(), meta: null });

  await bridge.start();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && hubState.outbox.length === 0) await new Promise((r) => setTimeout(r, 50));
  await bridge.stop();
  server.close();

  check('hub 收到注册', hubState.registered === 'workbuddy-wb', String(hubState.registered));
  check('注入到目标会话', wbState.sends.length === 1 && wbState.sends[0].cid === 'conv-42' && wbState.sends[0].blocks[0].text.includes('一加一'), JSON.stringify(wbState.sends[0] || null));
  check('回复回传发件人', hubState.outbox.length >= 1 && hubState.outbox[0].to === 'qoder-main' && hubState.outbox[0].text.includes('[wb:conv-42] Hello from WB'), JSON.stringify(hubState.outbox[0] || null));
  check('游标推进并持久化', persisted.length > 0 && persisted[persisted.length - 1].cursor === 1, JSON.stringify(persisted));

  // 权限缺失场景：fake wb 没有 sendPrompt，应回错误而非崩溃
  const hub2 = { sid: 'fake-session-2', inbox: [{ id: 1, from: 'qoder-main', to: 'workbuddy-wb', text: '[wb:conv-9] hi', at: new Date().toISOString(), meta: null }], outbox: [], registered: null };
  const server2 = await startFakeHub(hub2);
  const wb2 = { on: () => () => {}, conversations: {} };
  const bridge2 = core.createBridge({
    wb: wb2,
    config: { hubUrl: `http://127.0.0.1:${server2.address().port}/mcp/`, agentName: 'workbuddy-wb', pollTimeoutMs: 300, replyTimeoutMs: 500 },
    state: { cursor: 0 },
    persist: () => {},
    log: () => {}
  });
  await bridge2.start();
  const d2 = Date.now() + 3000;
  while (Date.now() < d2 && hub2.outbox.length === 0) await new Promise((r) => setTimeout(r, 50));
  await bridge2.stop();
  server2.close();
  check('权限缺失时回错误消息', hub2.outbox.length >= 1 && hub2.outbox[0].text.includes('处理失败'), JSON.stringify(hub2.outbox[0] || null));

  const summary = { at: new Date().toISOString(), tookMs: Date.now() - t0, pass: results.filter((r) => r.pass).length, fail: results.filter((r) => !r.pass).length, results };
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(RESULT, JSON.stringify(summary, null, 2) + '\n');
  console.log(`\n${summary.pass} passed, ${summary.fail} failed -> ${RESULT}`);
  process.exit(summary.fail ? 1 : 0);
}

run().catch((err) => { console.error('SELFTEST ERROR', err); process.exit(2); });