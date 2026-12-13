const DEFAULT_URL = process.env.CHATNUT_URL || 'http://127.0.0.1:8000/mcp/';
export const DEFAULT_ROOM = process.env.AGENT_LINK_ROOM || '8a5c545f-dff0-484b-bdea-fd339dc43b99';

function fail(code, message, next) {
  return { ok: false, code, message, next };
}

async function rpc(sid, payload, { url, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const r = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sid ? { 'mcp-session-id': sid } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  const line = text.split('\n').find((l) => l.startsWith('data:')) || `data: ${text}`;
  let json = null;
  try { json = JSON.parse(line.slice(5).trim()); } catch { /* 非 JSON 原样带出 */ }
  return { status: r.status, sid: r.headers.get('mcp-session-id'), json, text };
}

const KNOWN_OPTS = new Set(['text', 'sender', 'room', 'url', 'fetchImpl', 'timeoutMs']);

export async function postMessage(options = {}) {
  // 参数名写错时必须报错，不许静默回落到默认地址（11-07 真事故：#1274 误写进真房）
  const unknown = Object.keys(options).filter((k) => !KNOWN_OPTS.has(k));
  if (unknown.length) return fail('BLOCKED', `unknown option: ${unknown.join(',')}`, `可用参数：${[...KNOWN_OPTS].join(' / ')}`);
  const { text, sender = 'win-sec', room = DEFAULT_ROOM, url = DEFAULT_URL, fetchImpl, timeoutMs } = options;
  const started = Date.now();
  try {
    const init = await rpc(null, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-link', version: '1' } },
    }, { url, fetchImpl, timeoutMs });
    if (init.status !== 200 || !init.sid) {
      return fail('NO_CHANNEL', `initialize 没拿到 session（http ${init.status}）`, '确认 ChatNut 8000 在跑');
    }
    await rpc(init.sid, { jsonrpc: '2.0', method: 'notifications/initialized' }, { url, fetchImpl, timeoutMs });

    const res = await rpc(init.sid, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'post_message', arguments: { room_id: room, sender, content: text } },
    }, { url, fetchImpl, timeoutMs });

    const result = res.json && res.json.result;
    let id = result && result.structuredContent && (result.structuredContent.id ?? result.structuredContent.message_id);
    if (id == null && result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string') {
      try { const j = JSON.parse(result.content[0].text); id = j.id ?? j.message_id; } catch { /* 非 JSON */ }
    }
    if (id == null) return fail('BLOCKED', 'post_message 没返回 id', '看原始返回；不要拿"没报错"当已写入');
    return { ok: true, id, room, ms: Date.now() - started };
  } catch (e) {
    return fail('NO_CHANNEL', String((e && e.message) || e).slice(0, 200), 'ChatNut 8000 是否在跑');
  }
}
