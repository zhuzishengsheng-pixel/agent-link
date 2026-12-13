#!/usr/bin/env node
// Agent-link MCP 传输口（Streamable HTTP）。跨机 harness（如 Linux 的 Qoder）按 URL 接进同一个 hub。
// 身份按 mcp-session-id 隔离：每个客户端各自 initialize/register，互不串身份。
// 只绑 127.0.0.1；跨机经 SSH 隧道落到本机回环，与 ChatNut 同形，不裸暴露公网。
import http from 'node:http';
import crypto from 'node:crypto';
import { SERVER, createSession, handleRpc } from '#protocol/mcp-core.mjs';
import { buildStatus } from '#protocol/build-info.mjs';
import { homeDir } from '#core/registry.mjs';

const HOST = process.env.AGENT_LINK_MCP_HOST || '127.0.0.1';
const REQUESTED_PORT = Number(process.env.AGENT_LINK_MCP_PORT || 8791);
const ENDPOINT = '/mcp/';
const MAX_BODY = 1 << 20; // 1 MiB

const sessions = new Map(); // sid -> { session, createdAt }
let boundPort = REQUESTED_PORT;

function configSnippet() {
  return { type: 'streamable-http', url: `http://${HOST}:${boundPort}${ENDPOINT}` };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject({ code: 413, msg: 'body too large' }); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject({ code: 400, msg: 'invalid JSON' }); } });
    req.on('error', () => reject({ code: 400, msg: 'read error' }));
  });
}

function json(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

// 以 SSE 回一条 message 事件再收流——与 ChatNut 同形，Qoder 客户端已知能读。
function sseMessages(res, objs, extraHeaders = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', ...extraHeaders });
  for (const o of objs) res.write(`event: message\ndata: ${JSON.stringify(o)}\n\n`);
  res.end();
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${HOST}:${boundPort}`);
  const p = u.pathname;

  if (p === '/health' && req.method === 'GET') {
    // home 是本进程实际用的数据目录：service.mjs 靠它断言 hub/panel 是否共用一个 AGENT_LINK_HOME。
    // build：一条 curl 就能看出这个进程加载的是哪版代码；stale 说明改了没重启。
    return json(res, 200, { ok: true, server: SERVER, transport: 'streamable-http', endpoint: ENDPOINT, sessions: sessions.size, home: homeDir(), build: buildStatus() });
  }

  if (p !== ENDPOINT && p !== '/mcp') return json(res, 404, { error: 'not found' });

  const sid = req.headers['mcp-session-id'];

  if (req.method === 'GET') {
    // 服务端主动推送流：本 hub 无主动推送，开着 idle 即可（link_wait 走 POST 阻塞响应）。
    if (!sid || !sessions.has(sid)) return json(res, 400, { error: 'missing or unknown mcp-session-id' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': idle\n\n');
    return;
  }

  if (req.method === 'DELETE') {
    if (sid) sessions.delete(sid);
    return json(res, 200, { ok: true });
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });

  let body;
  try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: e.msg }); }

  const msgs = Array.isArray(body) ? body : [body];
  const isInit = msgs.some((m) => m && m.method === 'initialize');
  let entry;
  let outSid = sid;
  if (isInit) {
    outSid = crypto.randomUUID();
    entry = { session: createSession({ configSnippet: configSnippet() }), createdAt: Date.now() };
    sessions.set(outSid, entry);
  } else {
    entry = sid && sessions.get(sid);
    if (!entry) return json(res, 400, { ok: false, error: 'missing or unknown mcp-session-id; initialize first' });
  }

  const headers = isInit ? { 'mcp-session-id': outSid } : {};
  const responses = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const resp = await handleRpc(entry.session, m);
    if (resp) responses.push(resp);
  }
  if (responses.length === 0) { res.writeHead(202, headers); return res.end(); }
  return sseMessages(res, responses, headers);
});

server.listen(REQUESTED_PORT, HOST, () => {
  boundPort = server.address().port;
  process.stdout.write(`[agent-link-mcp] streamable-http http://${HOST}:${boundPort}${ENDPOINT} home=${homeDir()}\n`);
});