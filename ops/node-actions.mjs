// node-actions.mjs —— 项目节点的只读快捷动作注册表。
// 配置只允许 {id,title,impl,match,timeoutMs}；impl 必须映射到本文件内白名单 handler，
// 不接受命令字符串、不执行 shell。所有动作默认只读。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 本模块已搬进子目录：HERE 仍表示仓库根（config/、wb-extension/ 都在根）
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CONFIG = path.join(HERE, 'config', 'node-actions.json');
const CC_WORK = path.resolve(HERE, '..');
const DEFAULT_WSINDEX_HOME = path.join(CC_WORK, 'handover', 'wsindex');
function configPath() { return process.env.AGENT_LINK_NODE_ACTIONS || DEFAULT_CONFIG; }
function wsindexHome() { return process.env.AGENT_LINK_WSINDEX_HOME || DEFAULT_WSINDEX_HOME; }
const MAX_BYTES = 16384;

function clip(s, n = MAX_BYTES) {
  const text = String(s == null ? '' : s);
  return text.length <= n ? text : text.slice(0, n) + '…';
}

function insideHome(p, home = wsindexHome()) {
  const root = path.resolve(String(home));
  const abs = path.resolve(String(p || ''));
  const rel = path.relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readJson(p, { allowHome = null } = {}) {
  try {
    if (allowHome && !insideHome(p, allowHome)) return { ok: false, error: 'outside-home' };
    return { ok: true, json: JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
  }
}

function latestReceipt(home = wsindexHome()) {
  // 先看 last_status.receipt（必须在本 home 内），否则扫 runs/*/receipt.json 取 mtime 最新。
  const runs = path.join(home, 'runs');
  let best = null;
  try {
    for (const name of fs.readdirSync(runs)) {
      const p = path.join(runs, name, 'receipt.json');
      try {
        const st = fs.statSync(p);
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs };
      } catch { /* 没有 receipt */ }
    }
  } catch { /* runs 不存在 */ }
  return best;
}

function diskInfo(root = 'D:/') {
  try {
    const st = fs.statfsSync(root);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    return {
      path: root,
      totalBytes: total,
      freeBytes: free,
      usedPercent: total > 0 ? Math.round((1 - free / total) * 1000) / 10 : null,
    };
  } catch (e) {
    return { path: root, error: String((e && e.message) || e).slice(0, 120) };
  }
}

function pickReceipt(json) {
  if (!json || typeof json !== 'object') return null;
  const keys = ['run_id', 'status', 'started', 'finished', 'files', 'bytes', 'excluded_files', 'dupe_groups', 'refs_rows', 'duration_ms', 'readonly', 'changed_files', 'pruned'];
  const out = {};
  for (const k of keys) if (json[k] !== undefined) out[k] = json[k];
  return out;
}

async function wsindexStatus() {
  const statusPath = path.join(wsindexHome(), 'last_status.json');
  const status = readJson(statusPath);
  if (!status.ok) {
    return {
      ok: false,
      error: { code: 'NO_STATUS', message: '读不到 wsindex last_status.json：' + status.error, next: '确认 CC_work/handover/wsindex/last_status.json 存在，或先跑一次 wsindex daily' },
    };
  }
  const s = status.json || {};
  let receipt = null;
  let receiptPath = null;
  if (s.receipt && insideHome(s.receipt)) {
    const r = readJson(s.receipt);
    if (r.ok) { receipt = pickReceipt(r.json); receiptPath = s.receipt; }
  }
  if (!receipt) {
    const latest = latestReceipt();
    if (latest) {
      const r = readJson(latest.path);
      if (r.ok) { receipt = pickReceipt(r.json); receiptPath = latest.path; }
    }
  }
  const disk = diskInfo('D:/');
  const summary = [
    'wsindex ' + (s.status || '?') + ' @ ' + (s.ts || '?'),
    'run=' + (s.run_id || '?'),
    'files=' + (s.files ?? '?') + ' / bytes=' + (s.bytes ?? '?'),
    'dupes=' + (s.dupe_groups ?? '?') + ' / refs=' + (s.refs_rows ?? '?'),
    disk.error ? 'D: 容量未知（' + disk.error + '）' : 'D: 剩余 ' + (disk.freeBytes / 1024 ** 3).toFixed(1) + 'G / 共 ' + (disk.totalBytes / 1024 ** 3).toFixed(1) + 'G（用 ' + disk.usedPercent + '%）',
  ].join(' · ');
  return {
    ok: true,
    summary: clip(summary),
    data: {
      status: pickReceipt(s) || { status: s.status, ts: s.ts, run_id: s.run_id, files: s.files, bytes: s.bytes, dupe_groups: s.dupe_groups, refs_rows: s.refs_rows, readonly: s.readonly },
      receipt,
      receiptPath,
      disk,
      home: wsindexHome(),
    },
  };
}

const HANDLERS = { wsindexStatus };

function loadConfig() {
  try {
    const arr = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function matches(action, node) {
  if (!node) return false;
  const m = action.match || {};
  if (m.nodeId && String(node.id) === String(m.nodeId)) return true;
  if (m.nodeIdPrefix && String(node.id || '').startsWith(String(m.nodeIdPrefix))) return true;
  if (m.titleRe) {
    try { return new RegExp(String(m.titleRe)).test(String(node.title || '')); } catch { return false; }
  }
  return false;
}

/** 给节点列出可执行动作（不含 impl）。 */
export function actionsForNode(node) {
  return loadConfig()
    .filter((a) => a && a.id && HANDLERS[a.impl] && matches(a, node))
    .map((a) => ({ id: a.id, title: a.title || a.id, timeoutMs: Number(a.timeoutMs) || 5000 }));
}

/** 执行动作；超时/未知动作返回结构化错误，不抛。 */
export async function runAction(actionId, { node } = {}) {
  const action = loadConfig().find((a) => a && a.id === actionId && HANDLERS[a.impl]);
  if (!action) return { ok: false, error: { code: 'UNKNOWN_ACTION', message: '未注册的动作：' + actionId, next: 'GET /api/console?node= 看该节点可用动作' } };
  if (node && !matches(action, node)) return { ok: false, error: { code: 'ACTION_NOT_FOR_NODE', message: '动作不属于该节点：' + actionId, next: '刷新节点后再看动作列表' } };
  const timeoutMs = Math.max(500, Math.min(Number(action.timeoutMs) || 5000, 15000));
  const started = Date.now();
  const runner = HANDLERS[action.impl]();
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: { code: 'TIMEOUT', message: '动作超过 ' + timeoutMs + 'ms', next: '重试或改用指令发给 Owner' } }), timeoutMs));
  try {
    const r = await Promise.race([runner, timeout]);
    return { ...r, actionId, elapsedMs: Date.now() - started };
  } catch (e) {
    return { ok: false, actionId, elapsedMs: Date.now() - started, error: { code: 'ACTION_FAILED', message: String((e && e.message) || e).slice(0, 200), next: '看动作实现与 wsindex 数据目录' } };
  }
}

export { wsindexHome, configPath, diskInfo };
export default { actionsForNode, runAction };