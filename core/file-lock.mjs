// Generic cross-process file lock. The pid/stale/heartbeat algorithm is shared by
// TREE_HOME writes and the mailbox/coord sidecars; callers only own distinct paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FILE_LOCK_STALE_MS_DEFAULT = 30000;
export const FILE_LOCK_HEARTBEAT_MS_DEFAULT = 10000;

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

export function inspectFileLock(lockPath, { staleMs = FILE_LOCK_STALE_MS_DEFAULT } = {}) {
  let raw;
  try { raw = fs.readFileSync(lockPath, 'utf8'); } catch {
    return { exists: false, path: lockPath, pid: null, host: null, at: null, ageMs: null, stale: true, reason: 'gone', raw: '' };
  }
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  let ageMs = null;
  try { ageMs = Math.max(0, Date.now() - fs.statSync(lockPath).mtimeMs); } catch { ageMs = null; }
  const pid = info && Number.isInteger(info.pid) ? info.pid : null;
  const host = info && info.host ? String(info.host) : null;
  const sameHost = Boolean(host) && host.toLowerCase() === os.hostname().toLowerCase();
  let stale = false;
  let reason = null;
  if (!info) {
    if (ageMs != null && ageMs >= 2000) { stale = true; reason = 'unreadable'; } else { reason = 'writing'; }
  } else if (sameHost && pid) {
    if (!pidAlive(pid)) { stale = true; reason = 'dead-pid'; }
    else if (ageMs != null && ageMs >= staleMs) { stale = true; reason = 'expired'; }
  } else if (ageMs != null && ageMs >= staleMs) {
    stale = true; reason = 'expired';
  }
  return { exists: true, path: lockPath, pid, host, at: info && info.at ? String(info.at) : null, ageMs, sameHost, stale, reason, raw: raw.slice(0, 200) };
}

export async function acquireFileLock({
  lockPath, retries = 10, backoffMs = 200, staleMs = FILE_LOCK_STALE_MS_DEFAULT,
  heartbeatMs = FILE_LOCK_HEARTBEAT_MS_DEFAULT, codeLocked = 'FILE_LOCKED', codeFailed = 'FILE_LOCK_FAILED',
} = {}) {
  if (!lockPath) return { ok: false, error: { code: codeFailed, message: 'acquireFileLock 需要 lockPath', next: null } };
  const p = path.resolve(String(lockPath));
  const dir = path.dirname(p);
  const me = { pid: process.pid, host: os.hostname(), at: new Date().toISOString() };
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* open will report */ }
  let waits = 0;
  let breakStale = 0;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(p, 'wx');
    } catch (e) {
      if (!e || e.code !== 'EEXIST') {
        return {
          ok: false,
          error: { code: codeFailed, message: `锁文件建不了：${String((e && e.message) || e).slice(0, 200)}`, next: `检查 ${dir} 是否可写`, lock: { path: p } },
        };
      }
      const held = inspectFileLock(p, { staleMs });
      if (held.stale || !held.exists) {
        breakStale += 1;
        if (breakStale > 3) {
          return {
            ok: false,
            error: { code: codeLocked, message: `陈旧锁删不掉：${p}（${held.reason || '?'}）`, next: '确认没有写者后手工删掉锁文件再试', lock: held },
          };
        }
        try { fs.unlinkSync(p); } catch { /* 别人先删了也算干净 */ }
        continue;
      }
      if (waits >= retries) {
        return {
          ok: false,
          error: {
            code: codeLocked,
            message: `锁正被另一个进程持有：pid ${held.pid || '?'}@${held.host || '?'}，已重试 ${waits} 次`,
            next: '等这笔写完再试；确认无写者（看锁里的 pid/host）后可手工删除该锁文件',
            lock: held,
          },
        };
      }
      await sleepMs(backoffMs * (waits + 1));
      waits += 1;
      continue;
    }
    try {
      try { fs.writeSync(fd, JSON.stringify(me)); } finally { fs.closeSync(fd); }
    } catch (e) {
      try { fs.closeSync(fd); } catch { /* 已关 */ }
      try { fs.unlinkSync(p); } catch { /* 没抢到 */ }
      return { ok: false, error: { code: codeFailed, message: `锁写不进去：${String((e && e.message) || e).slice(0, 200)}`, next: null, lock: { path: p } } };
    }
    const heartbeat = setInterval(() => {
      try {
        const cur = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (cur && cur.pid === me.pid && cur.at === me.at) {
          const now = new Date();
          fs.utimesSync(p, now, now);
        }
      } catch { /* 锁没了或被换：release 时会再核对 */ }
    }, Math.max(1000, heartbeatMs));
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    return {
      ok: true,
      path: p,
      info: me,
      release() {
        clearInterval(heartbeat);
        return releaseFileLock(p, me);
      },
    };
  }
}

export function releaseFileLock(lockPath, me) {
  if (!me) return { ok: false, reason: 'no-token' };
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!cur || cur.pid !== me.pid || cur.at !== me.at) return { ok: false, reason: 'not-ours' };
    fs.unlinkSync(lockPath);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e && e.code === 'ENOENT' ? 'gone' : 'unreadable' };
  }
}

// Same-process reentrancy: a tree write already holds the lock and calls another
// writer in the same call stack. Different paths remain independent.
const heldPaths = new Map();

export async function withFileLock(lockPath, fn, opts = {}) {
  const key = path.resolve(String(lockPath));
  const { reentrant = true, ...acquireOpts } = opts;
  // Reentrancy is for nested tree writes in one call stack. Independent async
  // callers must queue on the OS lock; otherwise same-process concurrent sends
  // would read the same maxSeq and collide.
  if (reentrant) {
    const depth = heldPaths.get(key) || 0;
    if (depth > 0) {
      heldPaths.set(key, depth + 1);
      try { return await fn(); } finally { heldPaths.set(key, depth); }
    }
  }
  const got = await acquireFileLock({ lockPath: key, ...acquireOpts });
  if (!got.ok) return got;
  if (reentrant) heldPaths.set(key, 1);
  try {
    return await fn();
  } finally {
    if (reentrant) heldPaths.delete(key);
    got.release();
  }
}