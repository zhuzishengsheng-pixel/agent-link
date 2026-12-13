// tree-lock.mjs —— TREE_HOME 的跨进程写锁（零依赖、可重入、永不抛）。
//
// 进程内一条 Promise 链串行还不够：Windows 计划任务、手工 CLI（node tree.mjs build / link task add）、
// Linux systemd、另一台机器的同一个 TREE_HOME，都可能同时写 entries.jsonl / tree.json → 行号错乱、
// 重建互相覆盖。所以写事务外层加一把文件锁：
//   · TREE_HOME/.lock 用 fs.openSync(p,'wx') 独占创建，内容 {pid,host,at}；
//   · 被占时读 pid 判活：本机 pid 已死、或超过 staleMs 没心跳（残锁）→ 删除重抢；
//   · 持锁期间每 10s 刷一次 mtime 当心跳，长重建不会被别人误判成残锁；
//   · 抢不到就小退避重试，仍然不行返回结构化 {ok:false,error:{code:'TREE_LOCKED'}}，绝不抛；
//   · try/finally 必释放，且只删自己那把（pid+at 对得上）。
//
// 这个文件不 import tree.mjs，避免循环依赖；home 由调用方传进来。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TREE_LOCK_FILE = '.lock';
export const TREE_LOCK_RETRIES_DEFAULT = 10;
export const TREE_LOCK_BACKOFF_MS_DEFAULT = 200;
export const TREE_LOCK_STALE_MS_DEFAULT = 30000;

export function treeLockPath(home) {
  return path.join(home, TREE_LOCK_FILE);
}

function envInt(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

/** 只读看一眼锁：是否存在、谁持、多久了、算不算陈旧（不删不改）。 */
export function inspectTreeLock(home, { staleMs = envInt('AGENT_LINK_TREE_LOCK_STALE_MS', TREE_LOCK_STALE_MS_DEFAULT) } = {}) {
  const p = treeLockPath(home);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return { exists: false, path: p, pid: null, host: null, at: null, ageMs: null, stale: true, reason: 'gone' }; }
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  let ageMs = null;
  try { ageMs = Math.max(0, Date.now() - fs.statSync(p).mtimeMs); } catch { ageMs = null; }
  const pid = info && Number.isInteger(info.pid) ? info.pid : null;
  const host = info && info.host ? String(info.host) : null;
  const sameHost = Boolean(host) && host.toLowerCase() === os.hostname().toLowerCase();
  let stale = false;
  let reason = null;
  if (!info) {
    // 刚创建、内容还没写完的窗口（<2s）不算坏锁，避免误抢。
    if (ageMs != null && ageMs >= 2000) { stale = true; reason = 'unreadable'; } else { reason = 'writing'; }
  } else if (sameHost && pid) {
    if (!pidAlive(pid)) { stale = true; reason = 'dead-pid'; }
    else if (ageMs != null && ageMs >= staleMs) { stale = true; reason = 'expired'; }
  } else if (ageMs != null && ageMs >= staleMs) {
    stale = true; reason = 'expired';
  }
  return { exists: true, path: p, pid, host, at: info && info.at ? String(info.at) : null, ageMs, sameHost, stale, reason, raw: raw.slice(0, 200) };
}

/**
 * 抢 TREE_HOME/.lock。成功 { ok:true, path, info, release() }；
 * 失败 { ok:false, error:{ code:'TREE_LOCKED'|'TREE_LOCK_FAILED', message, next, lock } }。
 * 默认最多重试 10 次、退避 200ms×次数（env 可覆盖，便于测试/慢盘）。重试预算约 11s：
 * 一次 addTaskEntry 要重建+git 提交，并发写者可能需要等两三笔，预算太短会误报 TREE_LOCKED。
 */
export async function acquireTreeLock({ home, retries, backoffMs, staleMs } = {}) {
  if (!home) return { ok: false, error: { code: 'TREE_LOCK_FAILED', message: 'acquireTreeLock 需要 home', next: '传 TREE_HOME 绝对路径' } };
  const maxRetries = retries ?? envInt('AGENT_LINK_TREE_LOCK_RETRIES', TREE_LOCK_RETRIES_DEFAULT);
  const backoff = backoffMs ?? envInt('AGENT_LINK_TREE_LOCK_BACKOFF_MS', TREE_LOCK_BACKOFF_MS_DEFAULT);
  const stale = staleMs ?? envInt('AGENT_LINK_TREE_LOCK_STALE_MS', TREE_LOCK_STALE_MS_DEFAULT);
  const p = treeLockPath(home);
  const me = { pid: process.pid, host: os.hostname(), at: new Date().toISOString() };
  try { fs.mkdirSync(home, { recursive: true }); } catch { /* 交给下面的 open 报错 */ }
  let waits = 0;
  let breakStale = 0;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(p, 'wx');
    } catch (e) {
      if (!e || e.code !== 'EEXIST') {
        const detail = String((e && e.message) || e).slice(0, 200);
        return {
          ok: false,
          error: { code: 'TREE_LOCK_FAILED', message: `锁文件建不了：${detail}`, next: `检查 TREE_HOME 是否可写：${home}`, lock: { path: p } },
        };
      }
      const held = inspectTreeLock(home, { staleMs: stale });
      if (held.stale || !held.exists) {
        breakStale += 1;
        if (breakStale > 3) {
          return {
            ok: false,
            error: { code: 'TREE_LOCKED', message: `陈旧锁删不掉：${p}（${held.reason || '?'}）`, next: '确认没有写者后手工删掉 .lock 再试', lock: held },
          };
        }
        try { fs.unlinkSync(p); } catch { /* 别人先删了也算干净 */ }
        continue; // 不等待，立刻重抢
      }
      if (waits >= maxRetries) {
        return {
          ok: false,
          error: {
            code: 'TREE_LOCKED',
            message: `TREE_HOME 正被另一个进程写：pid ${held.pid || '?'}@${held.host || '?'}，已重试 ${waits} 次`,
            next: '等这笔写完再试；确认无写者（看 .lock 里的 pid/host）后可手工删除该文件',
            lock: held,
          },
        };
      }
      await sleepMs(backoff * (waits + 1));
      waits += 1;
      continue;
    }
    try {
      try { fs.writeSync(fd, JSON.stringify(me)); } finally { fs.closeSync(fd); }
    } catch (e) {
      try { fs.closeSync(fd); } catch { /* 已关 */ }
      try { fs.unlinkSync(p); } catch { /* 写坏了就当没抢到 */ }
      const detail = String((e && e.message) || e).slice(0, 200);
      return { ok: false, error: { code: 'TREE_LOCK_FAILED', message: `锁写不进去：${detail}`, next: `检查 TREE_HOME：${home}`, lock: { path: p } } };
    }
    // 心跳：持锁期间刷 mtime，避免长时间重建被其他进程当陈旧锁抢走。
    const heartbeat = setInterval(() => {
      try {
        const cur = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (cur && cur.pid === me.pid && cur.at === me.at) {
          const now = new Date();
          fs.utimesSync(p, now, now);
        }
      } catch { /* 锁没了或被换：release 时会再核对 */ }
    }, 10000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    return {
      ok: true,
      path: p,
      info: me,
      release() {
        clearInterval(heartbeat);
        return releaseTreeLock(p, me);
      },
    };
  }
}

/** 只放自己那把锁：文件里的 pid+at 与本次持锁一致才删；别人的锁不动。 */
export function releaseTreeLock(p, me) {
  if (!me) return { ok: false, reason: 'no-token' };
  try {
    const cur = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!cur || cur.pid !== me.pid || cur.at !== me.at) return { ok: false, reason: 'not-ours' };
    fs.unlinkSync(p);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e && e.code === 'ENOENT' ? 'gone' : 'unreadable' };
  }
}

// 同进程可重入：已经持有同一个 home 的锁时直接跑（例如 tree-store 的写事务里又调 writeTree）。
const heldHomes = new Map();

/**
 * 在锁里跑 fn。返回 fn 的值；抢不到锁时返回 acquireTreeLock 的结构化失败对象。
 * 同一进程对同一 home 重入不再抢锁（外层已经保证了串行+独占）。
 */
export async function withTreeWriteLock(home, fn) {
  const key = path.resolve(String(home));
  const depth = heldHomes.get(key) || 0;
  if (depth > 0) {
    heldHomes.set(key, depth + 1);
    try { return await fn(); } finally { heldHomes.set(key, depth); }
  }
  const got = await acquireTreeLock({ home: key });
  if (!got.ok) return got;
  heldHomes.set(key, 1);
  try {
    return await fn();
  } finally {
    heldHomes.delete(key);
    got.release();
  }
}