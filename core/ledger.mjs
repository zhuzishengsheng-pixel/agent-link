// ledger.mjs —— 项目节点的「归属 + 活动」台账：append-only JSONL，不碰 tree.json / registry.md。
// 绑定与指令/回执单独存放，tree.mjs 的 ENTRY_TYPES 不需要扩展，重建树也不会把它们当坏行。
// 写事务复用 tree-lock.mjs 的跨进程锁；本进程内再加一条 Promise 串行链。
import fs from 'node:fs';
import path from 'node:path';
import { treeHome } from '#core/tree.mjs';
import { withTreeWriteLock } from '#core/tree-lock.mjs';
import { newEntryId } from '#core/tree-store.mjs';

const MAX_TEXT = 4096;
const MAX_RESULT = 8192;
const MAX_LINES = 20000;

function ledgerDir(home = treeHome()) {
  return path.join(path.resolve(String(home)), 'ledger');
}
function bindingsPath(home) { return path.join(ledgerDir(home), 'bindings.jsonl'); }
function activityPath(home) { return path.join(ledgerDir(home), 'activity.jsonl'); }

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length <= max ? s : s.slice(0, max) + '…';
}

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

function readJsonl(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch { /* 坏行跳过，append-only 下极少 */ }
  }
  return out;
}

function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

// 进程内串行 + 跨进程文件锁；抢不到锁返回 TREE_LOCKED，不抛。
let queue = Promise.resolve();
function writeLocked(home, fn) {
  const run = queue.then(() => withTreeWriteLock(path.resolve(String(home || treeHome())), fn),
    () => withTreeWriteLock(path.resolve(String(home || treeHome())), fn));
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function normalizeBinding(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    nodeId: row.nodeId,
    instance: row.instance || null,
    sessionId: row.sessionId || null,
    sessionTitle: row.sessionTitle || null,
    at: row.at || null,
    who: row.who || null,
    action: row.action || 'bind',
  };
}

function foldBindingRows(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!row || row.kind !== 'binding' || typeof row.nodeId !== 'string') continue;
    if (row.action === 'unbind') map.delete(row.nodeId);
    else map.set(row.nodeId, normalizeBinding(row));
  }
  return map;
}

/** 当前绑定（折叠最后一条 bind/unbind）。 */
export function currentBinding(nodeId, { home } = {}) {
  if (!nodeId) return null;
  return foldBindingRows(readJsonl(bindingsPath(home))).get(String(nodeId)) || null;
}

export function listBindings({ home } = {}) {
  return [...foldBindingRows(readJsonl(bindingsPath(home))).values()];
}

/** 绑定/解绑都是追加事件，prev 保留上一条，便于追溯。 */
export async function appendBinding({ nodeId, action = 'bind', instance = null, sessionId = null, sessionTitle = null, who = 'panel' } = {}, { home } = {}) {
  const id = typeof nodeId === 'string' ? nodeId.trim() : '';
  if (!id) return fail('BAD_INPUT', 'missing nodeId', 'POST /api/console/bind {"nodeId":"p:...","instance":"win-sec","sessionId":"..."}');
  if (!['bind', 'unbind'].includes(action)) return fail('BAD_INPUT', 'action 只能是 bind/unbind');
  if (action === 'bind' && (!instance || typeof instance !== 'string')) return fail('BAD_INPUT', 'bind 需要 instance');
  const prev = currentBinding(id, { home });
  const row = {
    v: 1,
    kind: 'binding',
    nodeId: id,
    action,
    instance: action === 'bind' ? String(instance) : null,
    sessionId: action === 'bind' ? (sessionId ? String(sessionId) : null) : null,
    sessionTitle: action === 'bind' ? (sessionTitle ? clip(sessionTitle, 200) : null) : null,
    prev,
    who: who || 'panel',
    at: new Date().toISOString(),
  };
  const r = await writeLocked(home, () => { appendJsonl(bindingsPath(home), row); return { ok: true }; });
  if (r && r.ok === false) return r;
  return { ok: true, binding: action === 'bind' ? normalizeBinding(row) : null, row };
}

/** 追加一条活动（指令/动作/回执/状态）。threadId 缺省自动生成。 */
export async function appendActivity({
  threadId = null, nodeId = null, kind = 'status', from = 'panel', to = null,
  text = null, actionId = null, status = null, result = null, meta = null, who = null,
} = {}, { home } = {}) {
  const k = String(kind || 'status');
  if (!['instruction', 'action', 'reply', 'status'].includes(k)) return fail('BAD_INPUT', 'kind 只能是 instruction/action/reply/status');
  if (!nodeId && !threadId) return fail('BAD_INPUT', 'nodeId 或 threadId 至少给一个');
  const row = {
    v: 1,
    kind: k,
    threadId: threadId ? String(threadId) : newEntryId('th'),
    nodeId: nodeId ? String(nodeId) : null,
    from: String(from || 'panel'),
    to: to && typeof to === 'object' ? { instance: to.instance || null, sessionId: to.sessionId || null } : null,
    text: text == null ? null : clip(text, MAX_TEXT),
    actionId: actionId ? String(actionId) : null,
    status: status ? String(status) : null,
    result: result == null ? null : { ok: result.ok !== false, summary: clip(result.summary == null ? '' : result.summary, MAX_RESULT), data: result.data ?? null },
    meta: meta && typeof meta === 'object' ? meta : null,
    who: who || from || 'panel',
    at: new Date().toISOString(),
  };
  const r = await writeLocked(home, () => {
    const file = activityPath(home);
    const rows = readJsonl(file);
    if (rows.length >= MAX_LINES) {
      // 保留最近 MAX_LINES 行；只在超过上限时整体换一次，不日常重写。
      const keep = rows.slice(-Math.floor(MAX_LINES * 0.8));
      fs.writeFileSync(file, keep.map((x) => JSON.stringify(x)).join('\n') + '\n');
    }
    appendJsonl(file, row);
    return { ok: true };
  });
  if (r && r.ok === false) return r;
  return { ok: true, activity: row, threadId: row.threadId };
}

/** 读活动；since 是行序号（1 起），返回 id>since 的记录。 */
export function listActivity({ nodeId = null, threadId = null, since = 0, limit = 200, home } = {}) {
  const all = readJsonl(activityPath(home)).map((m, i) => ({ seq: i + 1, ...m }));
  const s = Number(since) || 0;
  const lim = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const filtered = all.filter((m) => (nodeId ? m.nodeId === String(nodeId) : true)
    && (threadId ? m.threadId === String(threadId) : true)
    && m.seq > s);
  const messages = filtered.slice(-lim);
  return {
    ok: true,
    messages,
    total: all.length,
    unread: filtered.length,
    nextSince: messages.length ? messages[messages.length - 1].seq : s,
  };
}

export function getThread(threadId, { home, limit = 200 } = {}) {
  if (!threadId) return fail('BAD_INPUT', 'missing threadId');
  return listActivity({ threadId, limit, home });
}

export const LEDGER_PATHS = { ledgerDir, bindingsPath, activityPath };

export default { currentBinding, listBindings, appendBinding, appendActivity, listActivity, getThread };