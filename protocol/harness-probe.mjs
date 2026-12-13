// harness-probe.mjs —— 按 manifest 做只读探测。不执行任意命令、不发消息、不唤醒会话。
// 探测失败只报告 status/error，不把“没探到”写成“没有”，也不替调用方猜入口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizeManifest } from '#protocol/harness-contract.mjs';

const DEFAULT_TIMEOUT_MS = 3000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const PROBE_HARD_FAIL = new Set(['missing', 'unresolved', 'blocked', 'error', 'http-error']);

function expand(value, env) {
  if (typeof value !== 'string') return value;
  let out = value;
  if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) out = path.join(os.homedir(), out.slice(1));
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
    const k = a || b;
    return env && env[k] != null ? String(env[k]) : '';
  });
  return out;
}
function isLoopbackHost(host) {
  return LOOPBACK.has(String(host || '').toLowerCase());
}
function safeUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch { return String(raw); }
}
function fail(status, message, code = null) {
  return { status, ok: false, error: code ? { code, message } : null, message };
}
function ok(status, detail = {}) {
  return { status, ok: true, ...detail };
}

function probeHttp(transport, { env = process.env, instance = {}, urlOverride = null, portOverride = null, allowRemote = false, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const ep = transport.endpoint || {};
  const probe = transport.probe || {};
  const instanceUrl = instance && instance.url ? String(instance.url) : null;
  let url = urlOverride || instanceUrl || (ep.url ? expand(ep.url, env) : null);
  if (!url) {
    const host = expand(ep.host || '127.0.0.1', env);
    const port = portOverride || instance.port || ep.port || (ep.portEnv && env[ep.portEnv] ? Number(env[ep.portEnv]) : null);
    const p = expand(probe.path || ep.path || '/health', env);
    if (!port || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
      return fail('unresolved', '没有可用的 port/url：给 --port/--url，或在环境中设置 endpoint.portEnv', 'ENDPOINT_UNRESOLVED');
    }
    url = `http://${host}:${Number(port)}${p.startsWith('/') ? p : `/${p}`}`;
  }
  let u;
  try { u = new URL(url); } catch (e) { return fail('unresolved', `URL 不合法：${String((e && e.message) || e).slice(0, 160)}`, 'BAD_URL'); }
  if (!allowRemote && !isLoopbackHost(u.hostname)) {
    return fail('blocked', `默认只探回环地址；远端探测要显式 allowRemote。host=${u.hostname}`, 'REMOTE_BLOCKED');
  }
  const started = Date.now();
  return Promise.resolve(fetchImpl(u.toString(), {
    method: 'GET',
    redirect: 'manual',
    headers: { accept: 'application/json, text/plain, */*' },
    signal: AbortSignal.timeout(Math.max(200, Number(probe.timeoutMs || timeoutMs) || DEFAULT_TIMEOUT_MS)),
  })).then((r) => {
    const ms = Date.now() - started;
    const http = r.status;
    if (http >= 200 && http < 400) return ok('ok', { http, ms, url: safeUrl(u.toString()) });
    if (http === 401 || http === 403) return { status: 'reachable-auth', ok: true, http, ms, url: safeUrl(u.toString()), message: '端口活着，但探测没有凭据' };
    return { status: 'http-error', ok: false, http, ms, url: safeUrl(u.toString()), error: { code: 'HTTP_STATUS', message: `HTTP ${http}` } };
  }).catch((e) => fail('error', String((e && e.message) || e).slice(0, 200), 'PROBE_FAILED'));
}

function probeFile(transport, { env = process.env, cwd = process.cwd() } = {}) {
  const probe = transport.probe || {};
  const raw = probe.target || probe.path;
  if (!raw) return fail('unresolved', 'file probe 需要 probe.target 或 probe.path', 'FILE_TARGET_MISSING');
  const target = path.resolve(cwd, expand(raw, env));
  try {
    const st = fs.statSync(target);
    return ok('ok', { target, kind: st.isDirectory() ? 'directory' : 'file', bytes: st.isDirectory() ? null : st.size, mtime: st.mtime.toISOString() });
  } catch (e) {
    if (e && e.code === 'ENOENT') return fail('missing', `路径不存在：${target}`, 'FILE_MISSING');
    return fail('error', String((e && e.message) || e).slice(0, 200), 'FILE_PROBE_FAILED');
  }
}

function probeCommand(transport, { env = process.env, cwd = process.cwd() } = {}) {
  const probe = transport.probe || {};
  const cmd = transport.command || {};
  const raw = probe.target || cmd.bin;
  if (!raw) return fail('unresolved', 'command probe 需要 command.bin 或 probe.target', 'COMMAND_MISSING');
  const bin = expand(raw, env);
  if (path.isAbsolute(bin)) {
    try {
      const st = fs.statSync(bin);
      return st.isFile() ? ok('ok', { bin, resolved: bin, kind: 'file' }) : fail('missing', `不是文件：${bin}`, 'COMMAND_MISSING');
    } catch { return fail('missing', `可执行文件不存在：${bin}`, 'COMMAND_MISSING'); }
  }
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(finder, [bin], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 3000 });
  const first = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || null;
  if (r.status === 0 && first) return ok('ok', { bin, resolved: first, kind: 'path' });
  return fail('missing', `在 PATH 里找不到：${bin}`, 'COMMAND_MISSING');
}

function defaultProbeKind(t) {
  if (t.probe && t.probe.kind) return t.probe.kind;
  if (t.type === 'cli') return 'command';
  if (t.type === 'http-inject' || t.type === 'http-api' || t.type === 'mcp') return 'http';
  return 'none';
}

/**
 * 探测一个 transport。默认只探回环；不会执行 command.args，也不会发投递/唤醒请求。
 * 返回 { transportId, type, status, ok, ... }，永不抛。
 */
export async function probeTransport(transport, opts = {}) {
  const t = transport || {};
  const kind = defaultProbeKind(t);
  let r;
  try {
    if (t.type === 'manual') r = { status: 'manual', ok: true, message: 'manifest 明确标为 manual，没有自动入口' };
    else if (kind === 'none') r = { status: 'unknown', ok: false, message: '未声明安全探测方式' };
    else if (kind === 'http') r = await probeHttp(t, opts);
    else if (kind === 'file') r = probeFile(t, opts);
    else if (kind === 'command') r = probeCommand(t, opts);
    else r = fail('unresolved', `未知 probe.kind：${kind}`, 'BAD_PROBE_KIND');
  } catch (e) {
    r = fail('error', String((e && e.message) || e).slice(0, 200), 'PROBE_FAILED');
  }
  return { transportId: t.id || null, type: t.type || null, ...r };
}

/**
 * 探测一个 harness 的全部 transport（可用 transportIds 过滤）。
 * summary 区分 available / partial / unavailable / unprobeable；不把 manual/unknown 当成功入口。
 */
export async function probeHarness(manifest, opts = {}) {
  const n = manifest && manifest.capabilitySet ? { ok: true, manifest } : normalizeManifest(manifest);
  if (!n.ok) return { ok: false, manifestId: manifest && manifest.id || null, status: 'invalid', error: { code: 'INVALID_MANIFEST', errors: n.errors }, results: [], summary: { total: 0, available: 0, manual: 0, unknown: 0, hardFail: 0 } };
  const m = n.manifest;
  const only = Array.isArray(opts.transportIds) && opts.transportIds.length ? new Set(opts.transportIds) : null;
  const list = only ? m.transports.filter((t) => only.has(t.id)) : m.transports;
  const results = [];
  for (const t of list) results.push(await probeTransport(t, opts));
  const available = results.filter((r) => r.ok && (r.status === 'ok' || r.status === 'reachable-auth')).length;
  const manual = results.filter((r) => r.status === 'manual').length;
  const unknown = results.filter((r) => r.status === 'unknown').length;
  const hardFail = results.filter((r) => PROBE_HARD_FAIL.has(r.status)).length;
  const status = available > 0 ? (hardFail > 0 ? 'partial' : 'available')
    : hardFail > 0 ? 'unavailable'
      : manual === results.length ? 'manual'
        : 'unprobeable';
  return {
    ok: hardFail === 0,
    manifestId: m.id,
    displayName: m.displayName,
    verification: m.verification,
    status,
    available: available > 0,
    results,
    summary: { total: results.length, available, manual, unknown, hardFail },
  };
}

export async function probeAll(manifests, opts = {}) {
  const rows = [];
  for (const m of manifests || []) rows.push(await probeHarness(m, opts));
  return { ok: rows.every((r) => r.ok), total: rows.length, rows };
}

export default { probeTransport, probeHarness, probeAll };