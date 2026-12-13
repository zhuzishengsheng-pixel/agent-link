// jev-gate.mjs —— Phase 1 唤醒闸：规则判定 + 判定日志 + 标签回流。
// 零 token、零常驻、零模型：全部特征来自本地盘（信箱记录 / delivery 台账 / 现场 stat）。
//
// 定位：嵌在 mail-waker 进程内，只回答一个问题——这一批 pending 值不值得现在敲桥。
//   wake   = 照现行行为调 bridgeSend（1 轮目标会话模型）
//   park   = 只留信箱，不敲门（信箱是真相源，不丢消息）
//   ignore = 不进有效集（同正文重复/自持回声）
//
// 模式（AGENT_LINK_JEV_GATE）：
//   shadow（默认）= 只记判定不改行为；on = 真正 park/ignore；0 = 关闭（不写任何闸文件）。
// 硬规则最前（§3.4）：人/直发/协议硬标签/点名提问 必 wake，不受冷却与小时上限约束。
// v1（jev-rules-v1）：闭包标签（ACCEPT/CLOSE/DONE）硬唤醒、整批聚合、meta.mustWake、纯回执 park 有界老化升级；
// 详见 docs/jev-wake-policy.md。tagClass=other|untagged 一律 fail-open 到 wake；闸内任何异常也 fail-open，绝不阻断投递。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig as loadBridgeConfig } from '../adapters/qoder-bridge.mjs';
import { readEvents } from '#core/delivery-ledger.mjs';
import { scanActivity } from '#delivery/bridge-health.mjs';
import { deriveScope, isUserIdentity } from '#delivery/mailbox.mjs';

export const GATE_VERSION = 'jev-gate-v0';
// v1（2026-11-22）：闭包/生命周期标签（ACCEPT/CLOSE/DONE）改为硬唤醒；整批聚合硬信号；
// meta.mustWake 显式唤醒；纯回执 park 增加有界老化升级。seq73 [ACCEPT-L6] 被 [REPLY] 吞掉是直接起因。
export const POLICY_VERSION = 'jev-rules-v1';
export const THRESHOLD = 0.5;
export const MODEL_VERSION = 'rules-v1';

const MODES = new Set(['0', 'shadow', 'on']);
export function gateMode(env = process.env) {
  const m = String(env.AGENT_LINK_JEV_GATE == null ? 'shadow' : env.AGENT_LINK_JEV_GATE).trim().toLowerCase();
  return MODES.has(m) ? m : 'shadow';
}

// §3.4 第 1 步：这些协议标签不参与内容判别，直接必 wake。
// HARD_WAKE_TAGS 是 v0 的精确标签名单（保留导出，兼容旧调用与文档引用）。
export const HARD_WAKE_TAGS = Object.freeze(['SUMMON', 'PING', 'URGENT', 'ALERT', 'ORDER', 'INSTRUCTION', 'TAKEOVER']);
// v1：硬唤醒按「段」匹配——ACCEPT-L6 / RESTART-DONE / X-CLOSE 都算硬唤醒，不再只认整词。
// 闭包/生命周期标签（ACCEPT/CLOSE/DONE）从 REPLY 挪到 ACTION，同时列入硬唤醒：
// 它们不是“回执噪音”，而是任务已闭环的事实，静默 park 会把闭环吞掉（seq73 事故）。
export const HARD_WAKE_SEGMENTS = Object.freeze([...HARD_WAKE_TAGS, 'ACCEPT', 'CLOSE', 'DONE']);
// 标签分类按「段」匹配（ACK-V2、EXCHANGE-R2-REPLY、BUILD-RECEIPT 都能认）；REPLY 优先于 ACTION
// （REMEDIATE-RECEIPT 是回执，不是派活）。语料实测见 research/jev-wake-gate-spike-20261121.md §3.2。
const REPLY_SEGMENTS = new Set(['ACK', 'REPLY', 'RECEIPT', 'STATUS', 'SELFTEST', 'ETA', 'OK', 'INFO', 'NOTICE', 'NOTIFY']);
const ACTION_SEGMENTS = new Set(['ACTION', 'ORDER', 'INSTRUCTION', 'TASK', 'REQUEST', 'ASSIGN', 'WAKE', 'REMEDIATE', 'DEPLOY', 'EXECUTE', 'FOLLOWUP', 'DELIVER', 'HANDOVER', 'SIGN', 'SUMMON', 'PING', 'URGENT', 'ALERT', 'TAKEOVER', 'ACCEPT', 'CLOSE', 'DONE']);

const DEFAULT_PARK_ESCALATE_MS = 60 * 60 * 1000;  // 纯回执 park 老化升级兜底；AGENT_LINK_JEV_PARK_ESCALATE_MS=0 关闭
const PARK_CAP = 200;

const COLD_WINDOW_MS = 10 * 60 * 1000;   // 敲门后 10 分钟无读 = cold_no_progress
const HOT_MS = 3 * 60 * 1000;            // 敲门/判定前 3 分钟有读 = 对端刚读过
const DUP_WINDOW_MS = 30 * 60 * 1000;    // 同正文批次重复窗
const LIVENESS_TTL_MS = 30 * 1000;
const COLD_RECHECK_MS = 10 * 60 * 1000;

function intEnv(env, key, def) {
  const n = Number(env[key]);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : def;
}
function cooldownMs(env) { return intEnv(env, 'AGENT_LINK_JEV_COOLDOWN_MS', 300 * 1000); }
function hourCap(env) { return intEnv(env, 'AGENT_LINK_JEV_HOUR_CAP', 12); }
function dedupeTtlMs(env) { return intEnv(env, 'AGENT_LINK_JEV_DEDUPE_MS', 60 * 1000); }
// 0 是显式关闭（不同于 intEnv 的“非正数回落默认”）；缺省/非法值回落 1 小时。
function parkEscalateMs(env) {
  const raw = env ? env.AGENT_LINK_JEV_PARK_ESCALATE_MS : null;
  if (raw == null) return DEFAULT_PARK_ESCALATE_MS;
  const s = String(raw).trim();
  if (!s) return DEFAULT_PARK_ESCALATE_MS;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : DEFAULT_PARK_ESCALATE_MS;
}

function homeDir(home = null) {
  return path.resolve(home || process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
export function gatePaths(home = null) {
  const h = homeDir(home);
  return {
    home: h,
    state: path.join(h, 'run', 'jev-gate-state.json'),
    log: path.join(h, 'log', 'jev-gate.jsonl'),
    labels: path.join(h, 'log', 'jev-labels.jsonl'),
  };
}

function iso(t) { return new Date(t).toISOString(); }
function sha12(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12); }

function appendJsonl(p, rows) {
  if (!rows || !rows.length) return { ok: true, written: 0 };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return { ok: true, written: rows.length };
  } catch (e) {
    return { ok: false, written: 0, error: String((e && e.message) || e).slice(0, 200) };
  }
}

function readJsonl(p) {
  let raw = '';
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j && typeof j === 'object') out.push(j); } catch { /* skip bad */ }
  }
  return out;
}

function emptyState() {
  // surfaces=on 的执行态；shadowSurfaces=影子模式模拟的“本应记账”预算（切 on 时执行态从零开始）。
  // parks/shadowParks=纯回执 park 的老化记账（按 surface 分桶，key=surface|throughSeq|POLICY_VERSION），
  // 与执行态分开存：park 记账不污染 hourCount/lastWakeAt 这一类“真正 wake 过”的预算。
  return {
    version: 1, policyVersion: POLICY_VERSION, updatedAt: null,
    surfaces: {}, shadowSurfaces: {}, parks: {}, shadowParks: {},
    dedupe: {}, lastLabelScanAt: 0, lastWrite: null,
  };
}

function normalizeState(j) {
  const st = emptyState();
  if (!j || typeof j !== 'object') return st;
  if (j.surfaces && typeof j.surfaces === 'object') st.surfaces = j.surfaces;
  if (j.shadowSurfaces && typeof j.shadowSurfaces === 'object') st.shadowSurfaces = j.shadowSurfaces;
  if (j.parks && typeof j.parks === 'object') st.parks = j.parks;
  if (j.shadowParks && typeof j.shadowParks === 'object') st.shadowParks = j.shadowParks;
  if (j.dedupe && typeof j.dedupe === 'object') st.dedupe = j.dedupe;
  if (Number.isFinite(Number(j.lastLabelScanAt))) st.lastLabelScanAt = Number(j.lastLabelScanAt);
  if (j.lastWrite && typeof j.lastWrite === 'object') st.lastWrite = j.lastWrite;
  st.policyVersion = POLICY_VERSION;
  return st;
}

export function loadGateState(p = gatePaths().state) {
  try {
    const buf = fs.readFileSync(p);
    const j = JSON.parse(buf.toString('utf8'));
    return { ok: true, state: normalizeState(j), pre: { exists: true, bytes: buf.length, sha12: sha12(buf) } };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, state: emptyState(), pre: { exists: false, bytes: 0, sha12: null } };
    return { ok: false, state: emptyState(), pre: { exists: false, bytes: 0, sha12: null }, error: String((e && e.message) || e).slice(0, 200) };
  }
}

// 写前断言：先读盘上现值，必须与调用方载入时一致才允许写（单写者=mail-waker；冲突就放弃这次落盘）。
export function saveGateState(state, pre, p = gatePaths().state) {
  let cur = null;
  try { const b = fs.readFileSync(p); cur = { bytes: b.length, sha12: sha12(b) }; } catch { cur = null; }
  const preExists = Boolean(pre && pre.exists);
  if (preExists && (!cur || cur.bytes !== pre.bytes || cur.sha12 !== pre.sha12)) {
    return { ok: false, code: 'STATE_CONFLICT', current: cur, expected: pre };
  }
  if (!preExists && cur) return { ok: false, code: 'STATE_CONFLICT', current: cur, expected: pre };
  state.policyVersion = POLICY_VERSION;
  state.lastWrite = {
    at: new Date().toISOString(),
    preExists,
    preBytes: pre ? pre.bytes : 0,
    preSha12: pre ? pre.sha12 : null,
  };
  state.updatedAt = state.lastWrite.at;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(tmp, p);
    const b = fs.readFileSync(p);
    return { ok: true, bytes: b.length, sha12: sha12(b) };
  } catch (e) {
    return { ok: false, code: 'STATE_WRITE_FAILED', error: String((e && e.message) || e).slice(0, 200) };
  }
}

// ---------------------------------------------------------------- 特征

const TAG_PREFIX_RE = /^\s*\[([A-Za-z][A-Za-z0-9_-]{0,31})\]/;

// tag 来源：meta.tag 优先，其次正文开头的 [TAG] 协议前缀。不从正文里猜语气。
export function tagOf(msg = {}) {
  const mt = msg && msg.meta && typeof msg.meta === 'object' && typeof msg.meta.tag === 'string' ? msg.meta.tag.trim() : '';
  if (mt) return mt.toUpperCase().slice(0, 64);
  const text = typeof msg.text === 'string' ? msg.text : '';
  const m = TAG_PREFIX_RE.exec(text);
  return m ? m[1].toUpperCase() : null;
}

export function classifyTag(tag) {
  if (!tag) return 'untagged';
  const segs = String(tag).toUpperCase().split(/[-_]+/).filter(Boolean);
  if (segs.some((s) => REPLY_SEGMENTS.has(s))) return 'reply';
  if (segs.some((s) => ACTION_SEGMENTS.has(s))) return 'action';
  return 'other';
}

// 硬唤醒按段判定：ACCEPT-L6、RESTART-DONE、X-CLOSE 都是硬唤醒；ACCEPT/CLOSE/DONE 已在 ACTION 段里。
export function isHardWakeTag(tag) {
  if (!tag) return false;
  const segs = String(tag).toUpperCase().split(/[-_]+/).filter(Boolean);
  return segs.some((s) => HARD_WAKE_SEGMENTS.includes(s));
}

/**
 * 整批聚合（v1 核心）：一个批次里只要有任一条硬信号，整批就硬 wake。
 * 后到的 [ACK] 不能把先到的 [ACCEPT]/[TASK]/[PING] 盖住——这是 seq73 事故的直接根因。
 * 返回按记录顺序去重后的硬信号、批次标签，以及代表标签（首个硬标签 → 首个 action 标签 → 最后一条标签）。
 */
export function batchTagInfo(records = [], { peer = null } = {}) {
  const tags = [];
  const hardSignals = [];
  const add = (s) => { if (s && !hardSignals.includes(s)) hardSignals.push(s); };
  for (const m of records || []) {
    if (!m || typeof m !== 'object') continue;
    const t = tagOf(m);
    if (t) tags.push(t);
    if (t && isHardWakeTag(t)) add(`hard:tag:${t}`);
    if (deriveScope(m) === 'direct') add('hard:direct');
    if (isUserIdentity(m.from)) add(`hard:human:${String(m.from).trim().toLowerCase()}`);
    if (m.meta && m.meta.mustWake === true) add('hard:mustWake');
    const text = String(m.text || '');
    if (peer && text.includes(peer) && questionLike(text)) add('hard:mention+question');
  }
  const representativeTag = tags.find((t) => isHardWakeTag(t))
    || tags.find((t) => classifyTag(t) === 'action')
    || (tags.length ? tags[tags.length - 1] : null);
  return { tags, hardSignals, representativeTag };
}

export function batchBodyHash(records = []) {
  const texts = (records || []).map((m) => String((m && m.text) || '').trim()).join('\u0000');
  return crypto.createHash('sha256').update(texts).digest('hex').slice(0, 16);
}

function questionLike(text) { return /[?？]/.test(String(text || '')); }
function taskRefLike(text) { return /\bT-\d+\b|task[ _-]?[A-Za-z0-9-]+|任务/u.test(String(text || '')); }

/**
 * 连续 cold_no_progress：从最近一次已闭环（窗口已过）的 accepted 唤醒往前数，
 * 连续多少次 10 分钟内没有覆盖该批的读。仍在窗口内的唤醒不计数（还没法判）。
 */
export function coldStreakFromEvents(events = [], now = Date.now()) {
  const wakes = (events || []).filter((e) => e && (e.evt === 'woke' || e.evt === 'deduped'));
  const reads = (events || []).filter((e) => e && (e.evt === 'observed' || e.evt === 'ack' || e.evt === 'acked'));
  let streak = 0;
  let lastProgress = null;
  for (let i = wakes.length - 1; i >= 0; i -= 1) {
    const w = wakes[i];
    const t = Date.parse(w.at) || 0;
    const through = Number(w.throughSeq ?? w.upTo) || 0;
    if (!t) break;
    if (now < t + COLD_WINDOW_MS) continue;
    const progressed = reads.some((r) => {
      const rt = Date.parse(r.at) || 0;
      return rt > t && rt <= t + COLD_WINDOW_MS && (Number(r.upTo) || 0) >= through;
    });
    const readBefore = reads.some((r) => {
      const rt = Date.parse(r.at) || 0;
      return rt >= t - HOT_MS && rt <= t && (Number(r.upTo) || 0) >= through;
    });
    if (lastProgress == null) lastProgress = Boolean(progressed);
    if (progressed || readBefore) break;
    streak += 1;
  }
  return { streak, lastWakeProgress: lastProgress };
}

function localHourKey(now) {
  const d = new Date(now);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}`;
}
function nextHourStart(now) {
  const d = new Date(now);
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return d.getTime();
}

function dataDirFor(instance) {
  if (!instance || typeof instance !== 'object') return null;
  if (typeof instance.dataDir === 'string' && instance.dataDir.trim()) {
    return path.resolve(instance.dataDir.replace(/^~/, os.homedir()));
  }
  const pid = String(instance.productId || '').toLowerCase();
  if (pid === 'qoder-cn') return path.join(os.homedir(), '.qoder-cn');
  if (pid === 'qoder') return path.join(os.homedir(), '.qoder');
  return null;
}

const livenessCache = new Map();
export function clearGateCaches() { livenessCache.clear(); }

function livenessFor(peer, instance, now, deps) {
  const dataDir = dataDirFor(instance);
  if (!dataDir) return { known: false, dataDir: null, idle: null, latestAgeMs: null, activeCount: null };
  const cached = livenessCache.get(peer);
  if (cached && now - cached.at < LIVENESS_TTL_MS) return cached.value;
  let value;
  try {
    const scan = deps.scanActivity || scanActivity;
    const a = scan({ product: { dataDir } }, { now });
    value = {
      known: Boolean(a && a.exists),
      dataDir,
      idle: a && a.exists ? Boolean(a.idle) : null,
      latestAgeMs: a && a.latestAgeMs != null ? a.latestAgeMs : null,
      activeCount: a && a.activeCount != null ? a.activeCount : null,
    };
  } catch {
    value = { known: false, dataDir, idle: null, latestAgeMs: null, activeCount: null };
  }
  livenessCache.set(peer, { at: now, value });
  return value;
}

// ---------------------------------------------------------------- 判定

/**
 * 纯规则判定：调用方给齐特征，返回三档与理由。不含 I/O。
 * 顺序严格按 §3.4：硬 wake → 硬 ignore → 降级门 → 内容判别 → fail-open。
 */
export function evaluateRules({
  now = Date.now(), scope = 'agent', tag = null, from = null, peer = null, base = null,
  text = '', batchHash = null, recentBodies = null, hourCount = 0, cap = 12, cooldown = 300 * 1000,
  lastWakeAt = 0, coldStreak = 0, paused = false, instance = null, hardSignals = null,
} = {}) {
  const reasons = [];
  const tagClass = classifyTag(tag);
  const dupAt = recentBodies && batchHash ? Number(recentBodies[batchHash]) || 0 : 0;
  const dup = Boolean(dupAt && now - dupAt <= DUP_WINDOW_MS);
  const body = String(text || '');

  // 1) 硬规则必 wake（不受冷却/小时上限/冷降级约束）
  // hardSignals 来自整批聚合（decideWake 算好传进来）：非空即硬 wake，hardRule 取第一条。
  const hard = [];
  const addHard = (r) => { if (r && !hard.includes(r)) hard.push(r); };
  if (Array.isArray(hardSignals)) for (const r of hardSignals) if (typeof r === 'string' && r.trim()) addHard(r.trim());
  if (scope === 'direct') addHard('hard:direct');
  if (isHardWakeTag(tag)) addHard(`hard:tag:${String(tag).toUpperCase()}`);
  if (peer && body.includes(peer) && questionLike(body)) addHard('hard:mention+question');
  if (isUserIdentity(from)) addHard(`hard:human:${String(from).trim().toLowerCase()}`);
  if (hard.length) {
    return { decision: 'wake', reasons: hard, hardRule: hard[0], tagClass, score: 1, threshold: THRESHOLD, nextDue: null };
  }

  // 2) 硬规则必 ignore
  if (dup) return { decision: 'ignore', reasons: ['dup:body-30m'], hardRule: 'dup', tagClass, score: 0, threshold: THRESHOLD, nextDue: null };
  if (from && (from === peer || from === base)) {
    return { decision: 'ignore', reasons: ['self_loop'], hardRule: 'self', tagClass, score: 0, threshold: THRESHOLD, nextDue: null };
  }

  // 3) 降级门：暂停 → 冷降级 → 小时上限 → 批内冷却
  if (paused) return { decision: 'park', reasons: ['paused'], hardRule: null, tagClass, score: 0.5, threshold: THRESHOLD, nextDue: null };
  if (coldStreak >= 2 && tagClass !== 'action') {
    return { decision: 'park', reasons: ['cold_park_only', `cold_streak:${coldStreak}`], hardRule: null, tagClass, score: 0.2, threshold: THRESHOLD, nextDue: now + COLD_RECHECK_MS };
  }
  if (hourCount >= cap) {
    return { decision: 'park', reasons: [`hour_cap:${cap}`], hardRule: null, tagClass, score: 0.2, threshold: THRESHOLD, nextDue: nextHourStart(now) };
  }
  if (lastWakeAt && now - lastWakeAt < cooldown) {
    const left = Math.ceil((cooldown - (now - lastWakeAt)) / 1000);
    return { decision: 'park', reasons: [`cooldown_left:${left}s`], hardRule: null, tagClass, score: 0.2, threshold: THRESHOLD, nextDue: lastWakeAt + cooldown };
  }

  // 4) 内容判别（第一期规则；P3 档）
  if (tagClass === 'action') return { decision: 'wake', reasons: [`tag:${tag || 'action'}`], hardRule: null, tagClass, score: 0.8, threshold: THRESHOLD, nextDue: null };
  if (tagClass === 'reply') return { decision: 'park', reasons: [`tag:${tag || 'reply'}`], hardRule: null, tagClass, score: 0.2, threshold: THRESHOLD, nextDue: null };
  // other / untagged：fail-open，保召回。
  return { decision: 'wake', reasons: [`tag:${tagClass}`], hardRule: null, tagClass, score: tagClass === 'other' ? 0.6 : 0.55, threshold: THRESHOLD, nextDue: null };
}

function surfaceState(state, base, mode) {
  const bucket = mode === 'shadow' ? 'shadowSurfaces' : 'surfaces';
  if (!state[bucket] || typeof state[bucket] !== 'object') state[bucket] = {};
  if (!state[bucket][base] || typeof state[bucket][base] !== 'object') state[bucket][base] = {};
  return state[bucket][base];
}

// 纯回执 park 的老化记账：按 surface 分桶（parks / shadowParks），key=surface|throughSeq|POLICY_VERSION。
// 只有“纯 tag: reply”park 才进这里；paused/hour_cap/cooldown/cold_park_only 有自己的 nextDue，不升级。
function parkBucket(state, base, mode) {
  const bucket = mode === 'shadow' ? 'shadowParks' : 'parks';
  if (!state[bucket] || typeof state[bucket] !== 'object') state[bucket] = {};
  if (!state[bucket][base] || typeof state[bucket][base] !== 'object') state[bucket][base] = {};
  return state[bucket][base];
}

function pruneParks(state, base, mode, now, escalateMs) {
  const bucket = mode === 'shadow' ? 'shadowParks' : 'parks';
  const parks = state[bucket] && state[bucket][base];
  if (!parks || typeof parks !== 'object') return false;
  let changed = false;
  // 老化窗口至少 1 小时；升级值放大到 2 倍，保证“已升级”的记录也留得下一段时间供审计。
  const ttl = Math.max(escalateMs > 0 ? escalateMs * 2 : 0, 60 * 60 * 1000);
  for (const [k, v] of Object.entries(parks)) {
    const last = Number(v && v.lastParkAt) || 0;
    if (!last || now - last > ttl) { delete parks[k]; changed = true; }
  }
  const keys = Object.keys(parks);
  if (keys.length > PARK_CAP) {
    keys.sort((a, b) => (Number(parks[a] && parks[a].lastParkAt) || 0) - (Number(parks[b] && parks[b].lastParkAt) || 0));
    for (const k of keys.slice(0, keys.length - PARK_CAP)) { delete parks[k]; changed = true; }
  }
  return changed;
}

function isPureTagReplyPark(verdict) {
  if (!verdict || verdict.decision !== 'park' || verdict.tagClass !== 'reply') return false;
  const rs = Array.isArray(verdict.reasons) ? verdict.reasons : [];
  return rs.length > 0 && rs.every((r) => String(r).startsWith('tag:'));
}

function pruneDedupe(state, now, ttl) {
  const cutoff = now - Math.max(ttl * 10, 10 * 60 * 1000);
  for (const [k, v] of Object.entries(state.dedupe || {})) {
    if (!v || (Number(v.at) || 0) < cutoff) delete state.dedupe[k];
  }
  const keys = Object.keys(state.dedupe);
  if (keys.length > 500) {
    keys.sort((a, b) => (Number(state.dedupe[a].at) || 0) - (Number(state.dedupe[b].at) || 0));
    for (const k of keys.slice(0, keys.length - 500)) delete state.dedupe[k];
  }
}

function labelOutcome(entry, events, now) {
  const t = Date.parse(entry.at) || 0;
  const seq = Number(entry.seq) || 0;
  if (!t || !seq) return null;
  if (now < t + COLD_WINDOW_MS) return null;
  const readBefore = events.some((r) => {
    if (!(r.evt === 'observed' || r.evt === 'ack' || r.evt === 'acked')) return false;
    const rt = Date.parse(r.at) || 0;
    return rt >= t - HOT_MS && rt <= t && (Number(r.upTo) || 0) >= seq;
  });
  if (readBefore) return 'read_before_knock';
  const progressed = events.some((r) => {
    if (!(r.evt === 'observed' || r.evt === 'ack' || r.evt === 'acked')) return false;
    const rt = Date.parse(r.at) || 0;
    return rt > t && rt <= t + COLD_WINDOW_MS && (Number(r.upTo) || 0) >= seq;
  });
  if (progressed) return 'progress_10m';
  return entry.decision === 'wake' ? 'no_progress' : 'never_read';
}

// 1c：从 delivery 台账的 observed/ack 回算 outcome，只追加、不重复。
export function projectOutcomeLabels({ now = Date.now(), home = null, deps = {} } = {}) {
  const paths = gatePaths(home);
  const entries = readJsonl(paths.log).filter((e) => e && e.evt === 'gate');
  if (!entries.length) return { ok: true, written: 0 };
  const existing = new Set(readJsonl(paths.labels).map((l) => l && l.labelId).filter(Boolean));
  const eventsByBase = new Map();
  const rows = [];
  for (const e of entries) {
    const base = e.base || e.surface;
    if (!base) continue;
    const labelId = `${base}|${e.at}|${e.msgId || e.seq}|${e.decision}|${e.mode || ''}|${e.policyVersion || POLICY_VERSION}`;
    if (existing.has(labelId)) continue;
    let events = eventsByBase.get(base);
    if (!events) {
      events = deps.readEvents ? deps.readEvents({ to: base }) : readEvents({ to: base });
      eventsByBase.set(base, events);
    }
    const outcome = labelOutcome(e, events, now);
    if (!outcome) continue;
    existing.add(labelId);
    rows.push({
      at: e.at,
      surface: e.surface || base,
      base,
      ...(e.sessionId ? { sessionId: e.sessionId } : {}),
      msgId: e.msgId || null,
      seq: e.seq || 0,
      batchThrough: e.batchThrough || 0,
      decision: e.decision,
      score: e.score,
      mode: e.mode || null,
      outcome,
      labelSource: 'ledger_projection',
      policyVersion: e.policyVersion || POLICY_VERSION,
      labelId,
    });
  }
  const w = appendJsonl(paths.labels, rows);
  return { ok: w.ok, written: rows.length };
}

/**
 * 闸的主入口（有 I/O，但所有失败都收敛到 wake）。返回：
 * { decision, applied, nextDue, reasons, features, hardRule, score, threshold, key, cached?, failOpen? }
 * - apply 只在 mode=on 且 decision!=wake 时为 true；shadow 永远 false。
 */
export function decideWake({
  mode = gateMode(), now = Date.now(), peer, base = null, sessionId = null, wakeTarget = null,
  pendingRecords = [], pending = 0, throughSeq = 0, trigger = 'mail',
  instance = null, paused = false, env = process.env, home = null, deps = {},
} = {}) {
  if (mode === '0') return { decision: 'wake', applied: false, disabled: true, reasons: ['gate_disabled'], features: {}, nextDue: null };
  const t0 = Date.now();
  const surfBase = base || peer;
  const key = `${surfBase}|${throughSeq}|${POLICY_VERSION}`;
  const paths = gatePaths(home);
  try {
    const loaded = deps.loadState ? deps.loadState(paths.state) : loadGateState(paths.state);
    const state = loaded.state;
    const batch = (pendingRecords || []).filter((m) => m && typeof m === 'object');
    const latest = batch.length ? batch[batch.length - 1] : null;
    const batchHash = batchBodyHash(pendingRecords);
    const bucket = mode === 'shadow' ? state.shadowSurfaces : state.surfaces;
    const s = bucket && bucket[surfBase] && typeof bucket[surfBase] === 'object' ? bucket[surfBase] : {};
    const nowHour = localHourKey(now);
    const hourCount = s.hourKey === nowHour ? Number(s.hourCount) || 0 : 0;
    const lastWakeAt = Number(s.lastWakeAt) || 0;
    const cap = hourCap(env);
    const cooldown = cooldownMs(env);
    const escalateMs = parkEscalateMs(env);
    const events = deps.readEvents ? deps.readEvents({ to: surfBase }) : readEvents({ to: surfBase });
    const cold = deps.coldStreak != null
      ? { streak: Number(deps.coldStreak) || 0, lastWakeProgress: deps.lastWakeProgress ?? null }
      : coldStreakFromEvents(events, now);
    const live = livenessFor(peer, instance, now, deps);
    // 整批聚合：代表标签=首个硬标签→首个 action 标签→最后一条标签；硬信号扫全批，后到的 ACK 不能盖住先到的 ACCEPT。
    const batchInfo = batchTagInfo(batch, { peer });
    const tag = batchInfo.representativeTag;
    const scope = batchInfo.hardSignals.includes('hard:direct') ? 'direct' : (latest ? deriveScope(latest) : 'agent');
    const from = latest ? latest.from : null;
    const text = latest ? String(latest.text || '') : '';
    const recentBodies = s.recentBodies && typeof s.recentBodies === 'object' ? s.recentBodies : null;

    let verdict = evaluateRules({
      now, scope, tag, from, peer, base: surfBase, text, batchHash, recentBodies,
      hourCount, cap, cooldown, lastWakeAt, coldStreak: cold.streak, paused, instance,
      hardSignals: batchInfo.hardSignals,
    });
    let escalated = false;
    let parkDirty = false;

    // 纯回执 park 的有界老化升级：on 记 parks、shadow 记 shadowParks（模拟同一口径，实际行为仍是照常 wake）。
    // 首次 park 就给本地 waker 一个 nextDue（firstParkAt+escalateMs，scheduleRetry 会夹到 10 分钟）；
    // 到期仍未读 → 回一次 wake（一轮模型），标记 escalated，同一批次不再重复升级。
    if (isPureTagReplyPark(verdict) && escalateMs > 0) {
      const parks = parkBucket(state, surfBase, mode);
      const rec = parks[key];
      if (!rec) {
        parks[key] = { firstParkAt: now, lastParkAt: now, count: 1, escalated: false };
        verdict.nextDue = now + escalateMs;
        parkDirty = true;
      } else {
        const first = Number(rec.firstParkAt) || now;
        rec.count = (Number(rec.count) || 0) + 1;
        rec.lastParkAt = now;
        if (rec.escalated) {
          verdict.nextDue = null;
        } else if (now - first >= escalateMs) {
          rec.escalated = true;
          escalated = true;
          verdict = {
            decision: 'wake', reasons: ['escalate:park_age', `park_age_ms:${now - first}`],
            hardRule: null, tagClass: verdict.tagClass, score: 1, threshold: THRESHOLD, nextDue: null,
          };
        } else {
          verdict.nextDue = first + escalateMs;
        }
        parkDirty = true;
      }
    } else if (isPureTagReplyPark(verdict)) {
      // 升级关闭（=0）：不记也不升级，顺手清掉旧策略留下的同批记录。
      const parks = parkBucket(state, surfBase, mode);
      if (parks[key]) { delete parks[key]; parkDirty = true; }
    } else if (verdict.decision === 'wake') {
      const parks = parkBucket(state, surfBase, mode);
      if (parks[key]) { delete parks[key]; parkDirty = true; }
    }
    if (pruneParks(state, surfBase, mode, now, escalateMs)) parkDirty = true;

    const features = {
      tagClass: verdict.tagClass,
      tag: tag || null,
      len: text.length,
      dup: Boolean(recentBodies && batchHash && Number(recentBodies[batchHash]) > 0),
      pending,
      ask: questionLike(text),
      taskRef: taskRefLike(text),
      hourCount,
      peerIdle: live.idle,
      peerPortOpen: Boolean(instance && Number(instance.port) > 0),
      lastWakeProgress: cold.lastWakeProgress,
      coldStreak: cold.streak,
      livenessKnown: live.known,
      latestAgeMs: live.latestAgeMs,
      batchSize: batch.length,
      batchTags: batchInfo.tags.slice(0, 20),
      hardSignals: batchInfo.hardSignals.slice(0, 10),
      escalateMs,
      escalated,
    };

    const sig = `${verdict.decision}|${verdict.reasons.join(',')}`;
    const cached = state.dedupe[key];
    const dedupeTtl = dedupeTtlMs(env);
    let logged = false;
    if (!(cached && now - (Number(cached.at) || 0) < dedupeTtl && cached.sig === sig)) {
      const target = verdict.decision === 'wake'
        ? { peer, sessionId: sessionId || null, wakeTarget: sessionId ? (wakeTarget || sessionId) : null }
        : null;
      const entry = {
        at: iso(now), evt: 'gate', v: GATE_VERSION, mode,
        surface: peer, base: surfBase,
        ...(sessionId ? { sessionId } : {}),
        msgId: latest ? (latest.msgId || null) : null,
        seq: latest ? (Number(latest.seq) || 0) : 0,
        batchThrough: throughSeq,
        pending,
        trigger,
        decision: verdict.decision,
        applied: mode === 'on' && verdict.decision !== 'wake',
        target,
        score: verdict.score,
        threshold: verdict.threshold,
        reasons: verdict.reasons,
        features,
        hardRule: verdict.hardRule,
        escalated,
        model: MODEL_VERSION,
        policyVersion: POLICY_VERSION,
        key,
        gateMs: Math.max(0, Date.now() - t0),
      };
      appendJsonl(paths.log, [entry]);
      state.dedupe[key] = { at: now, sig, decision: verdict.decision };
      pruneDedupe(state, now, dedupeTtl);
      logged = true;
    }

    // 1c 标签回流：同一次判定周期里顺带跑，不新增常驻；用 lastLabelScanAt 限频。
    // 标签只是训练数据，回流失败绝不能反过来改动本次判定（更不能把 park 翻成 wake）。
    if (!state.lastLabelScanAt || now - state.lastLabelScanAt >= 60 * 1000) {
      try { projectOutcomeLabels({ now, home: paths.home, deps }); } catch { /* 回流失败不影响判定 */ }
      state.lastLabelScanAt = now;
    }

    if (logged || parkDirty || loaded.ok === false) {
      const saved = deps.saveState ? deps.saveState(state, loaded.pre, paths.state) : saveGateState(state, loaded.pre, paths.state);
      if (!saved.ok) {
        // 状态没落盘也不改判定；下一次判定重新载入即可。留一条可审计的痕迹。
        appendJsonl(paths.log, [{ at: iso(now), evt: 'state', v: GATE_VERSION, ok: false, code: saved.code || null }]);
      }
    }

    return {
      decision: verdict.decision,
      applied: mode === 'on' && verdict.decision !== 'wake',
      nextDue: verdict.nextDue,
      reasons: verdict.reasons,
      features,
      escalated,
      hardRule: verdict.hardRule,
      score: verdict.score,
      threshold: verdict.threshold,
      key,
      cached: !logged,
      failOpen: false,
    };
  } catch (e) {
    // 闸故障一律放行；判定日志尽力留，不阻断投递。
    try {
      appendJsonl(paths.log, [{
        at: iso(now), evt: 'gate', v: GATE_VERSION, mode,
        surface: peer, base: surfBase, ...(sessionId ? { sessionId } : {}),
        msgId: null, seq: 0, batchThrough: throughSeq, pending, trigger,
        decision: 'wake', applied: false, target: { peer, sessionId: sessionId || null, wakeTarget: sessionId ? (wakeTarget || sessionId) : null },
        score: 1, threshold: THRESHOLD, reasons: ['fail_open'], features: {},
        hardRule: null, model: MODEL_VERSION, policyVersion: POLICY_VERSION, key,
        gateMs: Math.max(0, Date.now() - t0), error: String((e && e.message) || e).slice(0, 200),
      }]);
    } catch { /* 日志也失败就不再尝试 */ }
    return { decision: 'wake', applied: false, failOpen: true, reasons: ['fail_open'], features: {}, nextDue: null, key };
  }
}

// 实际接受唤醒后记账。on 写执行态；shadow 写 shadowSurfaces（模拟“本应记账”），
// 两者分开存：影子跑多久都不会把 on 的冷却/预算提前吃掉。
export function noteWake({
  mode = gateMode(), now = Date.now(), peer, base = null, sessionId = null,
  pendingRecords = [], throughSeq = 0, env = process.env, home = null, deps = {},
} = {}) {
  if (mode !== 'on' && mode !== 'shadow') return { ok: true, skipped: true };
  const surfBase = base || peer;
  const paths = gatePaths(home);
  try {
    const loaded = deps.loadState ? deps.loadState(paths.state) : loadGateState(paths.state);
    const state = loaded.state;
    const s = surfaceState(state, surfBase, mode);
    const hk = localHourKey(now);
    if (s.hourKey === hk) s.hourCount = (Number(s.hourCount) || 0) + 1;
    else { s.hourKey = hk; s.hourCount = 1; }
    s.lastWakeAt = now;
    s.lastWakeUpTo = throughSeq;
    s.lastWakeAtIso = iso(now);
    const hash = batchBodyHash(pendingRecords);
    s.recentBodies = s.recentBodies && typeof s.recentBodies === 'object' ? s.recentBodies : {};
    s.recentBodies[hash] = now;
    const cutoff = now - DUP_WINDOW_MS;
    for (const [k, v] of Object.entries(s.recentBodies)) if ((Number(v) || 0) < cutoff) delete s.recentBodies[k];
    const saved = deps.saveState ? deps.saveState(state, loaded.pre, paths.state) : saveGateState(state, loaded.pre, paths.state);
    return { ok: Boolean(saved.ok), code: saved.code || null };
  } catch (e) {
    return { ok: false, code: 'NOTE_WAKE_FAILED', error: String((e && e.message) || e).slice(0, 200) };
  }
}

// 升级唤醒没能落地（桥拒收/通道不通）时清掉该批 park 记账：否则下一次判定会看到 escalated=true 直接 park，
// 把一次失败的重试变成新的静默滞留。清掉后按新批次从 firstParkAt 重新计龄。
export function resetPark({ mode = gateMode(), peer, base = null, throughSeq = 0, home = null, deps = {} } = {}) {
  if (mode !== 'on' && mode !== 'shadow') return { ok: true, skipped: true };
  const surfBase = base || peer;
  const key = `${surfBase}|${throughSeq}|${POLICY_VERSION}`;
  const paths = gatePaths(home);
  try {
    const loaded = deps.loadState ? deps.loadState(paths.state) : loadGateState(paths.state);
    const state = loaded.state;
    const bucket = mode === 'shadow' ? 'shadowParks' : 'parks';
    const parks = state[bucket] && state[bucket][surfBase];
    if (!parks || typeof parks !== 'object' || !parks[key]) return { ok: true, cleared: false };
    delete parks[key];
    const saved = deps.saveState ? deps.saveState(state, loaded.pre, paths.state) : saveGateState(state, loaded.pre, paths.state);
    return { ok: Boolean(saved.ok), cleared: true, code: saved.code || null };
  } catch (e) {
    return { ok: false, cleared: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

export default {
  GATE_VERSION, POLICY_VERSION, MODEL_VERSION, HARD_WAKE_TAGS, HARD_WAKE_SEGMENTS, THRESHOLD,
  gateMode, gatePaths, tagOf, classifyTag, isHardWakeTag, batchTagInfo, batchBodyHash, coldStreakFromEvents,
  evaluateRules, decideWake, noteWake, resetPark, projectOutcomeLabels,
  loadGateState, saveGateState, clearGateCaches,
};