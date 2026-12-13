import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveToken } from './token.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CC_WORK = path.resolve(HERE, '..', '..');
const HOME_CONFIG = path.join(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'), 'bridge-config.json');
const LEGACY_CONFIG = path.join(CC_WORK, 'reverse-20261101', 'bridge-config.json');

export const DEFAULT_CONFIG = process.env.AGENT_LINK_CONFIG
  || (fs.existsSync(HOME_CONFIG) ? HOME_CONFIG : LEGACY_CONFIG);

export function loadConfig(configPath = DEFAULT_CONFIG) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

export const MODES = ['queue', 'steer', 'interrupt'];

// 当前的插件要求 prompt 非空（main.cjs 的 missing_prompt 400），所以"只停不带话"在插件侧不存在。
// 这里用一个显式占位句，并把降级事实写进返回值，不假装它是纯停止。
export const STOP_PLACEHOLDER = '（仅停止：不要执行任何新指令，直接结束本轮。）';

function codeOf(error) {
  const s = String((error && error.message) || error);
  if (/APP_PLUGIN_SESSION_ARCHIVED/i.test(s)) return 'ARCHIVED';
  if (/NOT_FOUND|does not host|no such session|unknown session/i.test(s)) return 'SESSION_GONE';
  if (/timeout|timed out|aborted|AbortError|TimeoutError/i.test(s)) return 'TIMEOUT';
  if (s.startsWith('unknown instance')) return 'NO_INSTANCE';
  if (/no_push_channel|room-only/i.test(s)) return 'NO_CHANNEL';
  if (/missing_sessionId|missing_prompt|bad_json|invalid mode/i.test(s)) return 'BLOCKED';
  if (/ECONNREFUSED|fetch failed|socket|ENOTFOUND|EADDRNOTAVAIL/i.test(s)) return 'NO_CHANNEL';
  return 'BLOCKED';
}

function fail(error, next) {
  const code = codeOf(error);
  const out = { ok: false, delivered: false, via: null, mode: null, receipt: null,
    error: { code, message: String((error && error.message) || error), next: next || null } };
  return out;
}

function pushable(config, name) {
  const inst = config.instances[name];
  if (!inst) throw new Error(`unknown instance: ${name}`);
  if (inst.kind === 'room-only' || inst.port === null || inst.port === undefined) {
    throw new Error(`no_push_channel: ${name} (kind=${inst.kind}, port=${String(inst.port)})`);
  }
  return inst;
}

async function call(inst, route, body, token, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const url = `http://127.0.0.1:${inst.port}${route}`;
  const r = await fetchImpl(url, {
    method: route === '/health' ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-bridge-token': token, 'x-request-id': body && body.requestId || '' },
    body: route === '/health' ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 原样带出 */ }
  return { status: r.status, json, text };
}

export function listInstances(config = loadConfig()) {
  return Object.entries(config.instances).map(([name, i]) => ({
    instance: name, kind: i.kind, port: i.port ?? null,
    managementSession: i.managementSession ?? null,
    pushable: i.kind !== 'room-only' && i.port !== null && i.port !== undefined,
  }));
}

export async function health(name, opts = {}) {
  const config = opts.config || loadConfig(opts.configPath);
  const inst = pushable(config, name);
  const started = Date.now();
  try {
    const r = await call(inst, '/health', null, '', opts);
    if (r.status !== 200) return fail(new Error(`health ${name} HTTP ${r.status}`), '检查该实例是否在跑、插件是否加载');
    return { ok: true, instance: name, port: inst.port, ms: Date.now() - started, health: r.json };
  } catch (e) {
    return fail(e, '该实例的通道没起来：确认应用在运行、桥插件已加载');
  }
}

export async function send(name, { sessionId, text, mode = 'queue', requestId } = {}, opts = {}) {
  if (!MODES.includes(mode)) return fail(new Error(`invalid mode: ${mode}`), 'mode 只能是 queue / steer / interrupt');
  if (mode === 'interrupt') return interrupt(name, { sessionId, requestId }, opts);
  const config = opts.config || loadConfig(opts.configPath);
  let inst;
  try { inst = pushable(config, name); } catch (e) { return fail(e, '在 registry 里确认实例名；room-only 实例不能直推'); }
  const target = sessionId || inst.managementSession;
  if (!target) return fail(new Error(`unknown instance: no session for ${name}`), '显式传 --session');
  const prompt = String(text ?? '');
  if (!prompt) return fail(new Error('missing_prompt'), 'queue / steer 必须带 --text；只想停请用 --mode interrupt');
  const body = { sessionId: target, prompt, requestId: requestId || `link-${mode}-${Date.now()}`, interrupt: mode === 'steer' };
  const started = Date.now();
  try {
    const token = deriveToken(config, name);
    const r = await call(inst, '/inject', body, token, opts);
    if (r.status !== 200 || !r.json || r.json.ok === false) {
      const msg = (r.json && (r.json.error || r.json.message)) || `inject HTTP ${r.status}: ${String(r.text).slice(0, 120)}`;
      return fail(new Error(msg), /NOT_FOUND|does not host/.test(msg) ? '这个会话不在该实例上；用目标实例自己的桥' : '看桥日志；必要时改用房间兜底');
    }
    const steps = r.json.steps || null;
    const deduped = Array.isArray(steps) && steps.includes('deduped');
    return { ok: true, delivered: !deduped, deduped, via: 'qoder-bridge', mode, receipt: { session: target, steps }, ms: Date.now() - started, error: null };
  } catch (e) {
    return fail(e, '通道不通：先 link health，再决定是否走房间兜底');
  }
}

export async function interrupt(name, { sessionId, requestId } = {}, opts = {}) {
  const config = opts.config || loadConfig(opts.configPath);
  let inst;
  try { inst = pushable(config, name); } catch (e) { return fail(e, 'room-only 实例不能被叫停'); }
  const target = sessionId || inst.managementSession;
  if (!target) return fail(new Error(`unknown instance: no session for ${name}`), '显式传 --session');
  const body = { sessionId: target, prompt: STOP_PLACEHOLDER, requestId: requestId || `link-interrupt-${Date.now()}`, interrupt: true };
  try {
    const token = deriveToken(config, name);
    const r = await call(inst, '/inject', body, token, opts);
    if (r.status !== 200 || !r.json || r.json.ok === false) {
      const msg = (r.json && (r.json.error || r.json.message)) || `interrupt HTTP ${r.status}`;
      return fail(new Error(msg), /NOT_FOUND|does not host/.test(msg) ? '这个会话不在该实例上' : '确认目标会话此刻确实在跑');
    }
    return {
      ok: true, delivered: true, via: 'qoder-bridge', mode: 'interrupt', degraded: true,
      note: '插件要求 prompt 非空：实际是"停止 + 一句占位指令"，不是纯停止；占位句已要求它立即结束本轮',
      receipt: { session: target, steps: r.json.steps || null },
      error: null,
    };
  } catch (e) {
    return fail(e, '通道不通时，打断无法跨机生效');
  }
}
