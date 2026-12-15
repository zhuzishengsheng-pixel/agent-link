// 通用收件箱：Agent 之间双向对接的 mailbox。文件背书，append-only。
// 发：deliver 追加到对方 <name>.jsonl；收：inbox 读自己的；wait 用 fs.watch 事件驱动等，不轮询。
// 任何 harness 的 Agent 都能用同一套机制收发，不需要写死的 native 桥。
//
// 消息语义（scope）：
//   direct = 用户 ↔ 某实例（人发的私聊）；group = 用户群发；agent = Agent ↔ Agent 协作。
//   新消息写盘时带 scope；旧消息（无 scope）在读侧归类，绝不改写原文件。
//   人侧身份不止 'user'：panel/client/console 是控制台的旧写入端，语义上同样是「用户」。
//
// 事实语义：msgId 是「同一次逻辑发送」的重试标识，不是正文哈希：同 ID 同语义 payload 去重（duplicate），
//   换 ID 即另一次发送（用户有意重复的相同正文不吞），同 ID 换 from/text/meta/scope = MSGID_CONFLICT。
//   不带 ID 的每次调用都代表新动作。seq 是单本日志内的稳定序号。
//   读游标 observed＝正文已交给调用方，ack＝显式确认；两者在跨进程锁里只增不退，上界以锁内现读 maxSeq 为准。
//   游标比上界还新属异常：原值保留不回滚，但不记 observed/ack，异常码从各出口透出。
//   写失败如实返回 persisted=false；游标真值与台账投影分开报，投影缺失由下一次 read/ack 补齐，不引入新库或总线。
//
// 会话级寻址（协议 v0 §2/§12）：endpoint=(实例名, sessionId)。
//   带 toSession 的消息写会话信箱 <name>~<tag>.jsonl；不带 toSession 的旧写继续用实例级 <name>.jsonl。
//   实例有多个会话时，没有 toSession 的消息归属不明：投递拒 AMBIGUOUS_RECIPIENT，读侧也不投给任何会话。
//   单会话兼容：会话还没有自己的信箱文件时，带 sessionId 的读回退到实例级信箱（旧游标/旧消息照样可读）。
//   游标/ack 按 endpoint 分文件：A 的 ack 不会推进 B；新 sessionId 不继承旧游标。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { homeDir, badName, agentSessions, agentSessionEntries } from '#core/registry.mjs';
import { withFileLock } from '#core/file-lock.mjs';
import { append as ledgerAppend, projectedUpTo } from '#core/delivery-ledger.mjs';

export const SCOPES = Object.freeze(['direct', 'group', 'agent']);
export const USER_IDENTITIES = Object.freeze(['user', 'panel', 'client', 'console']);

export function isUserIdentity(name) {
  return typeof name === 'string' && USER_IDENTITIES.includes(name.trim().toLowerCase());
}

// 协议 v0 §2：anonymous 不再作为有效发件人。历史记录里的匿名只标 legacy，不参与有效投递。
const ANONYMOUS_SENDERS = new Set(['', 'anonymous', 'anon', 'anonym', 'unknown', 'none', 'null', 'undefined']);

export function isAnonymousSender(from) {
  return typeof from !== 'string' || ANONYMOUS_SENDERS.has(from.trim().toLowerCase());
}

// sessionId 可以含任意字符，但要做文件名必须过安全映射；同一 sessionId 永远得到同一 tag。
export function sessionTag(sessionId) {
  const s = String(sessionId);
  const safe = s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 's';
  return `${safe}-${crypto.createHash('sha256').update(s).digest('hex').slice(0, 10)}`;
}

export function endpointBase(name, sessionId = null) {
  return sessionId ? `${name}~${sessionTag(sessionId)}` : name;
}

function normalizeSessionId(sessionId) {
  if (sessionId == null || sessionId === '') return { ok: true, value: null };
  if (typeof sessionId !== 'string') return { ok: false, value: null };
  const s = sessionId.trim();
  if (!s || s.length > 200 || isAnonymousSender(s)) return { ok: false, value: null };
  return { ok: true, value: s };
}

function normalizeScope(scope) {
  if (scope == null || scope === '') return null;
  const s = String(scope).trim().toLowerCase();
  return SCOPES.includes(s) ? s : null;
}

export const META_TAG_MAX = 64;

/**
 * meta 原样保留；meta.tag 是一等协议字段（发端声明的意图），显式校验但不改语义。
 * 不合法只拒收这一条消息，不从正文猜语气、不静默吞字段。
 */
export function normalizeMeta(meta) {
  if (meta == null) return { ok: true, value: null };
  if (typeof meta !== 'object' || Array.isArray(meta)) return { ok: true, value: meta };
  const out = { ...meta };
  if (Object.prototype.hasOwnProperty.call(out, 'tag')) {
    if (out.tag == null || out.tag === '') { delete out.tag; return { ok: true, value: out }; }
    if (typeof out.tag !== 'string') return { ok: false, error: 'meta.tag 必须是字符串' };
    const t = out.tag.trim();
    if (!t) { delete out.tag; return { ok: true, value: out }; }
    if (t.length > META_TAG_MAX) return { ok: false, error: `meta.tag 长度必须是 1..${META_TAG_MAX}` };
    out.tag = t;
  }
  return { ok: true, value: out };
}

// 归类规则（读侧，兼容 legacy）：
//   1) 消息自身 scope（新消息写盘时带）；
//   2) meta.scope（客户端经联络站转发时靠 meta 穿过面板 hop）；
//   3) from/to 任一是用户身份 → direct；
//   4) 其余 → agent。
export function deriveScope(msg = {}) {
  const direct = normalizeScope(msg && msg.scope);
  if (direct) return direct;
  const viaMeta = normalizeScope(msg && msg.meta && msg.meta.scope);
  if (viaMeta) return viaMeta;
  if (isUserIdentity(msg && msg.from) || isUserIdentity(msg && msg.to)) return 'direct';
  return 'agent';
}

// 语义 payload 规范化：同一次逻辑发送可比的那些字段（from/text/meta/scope），排除时间与序号。
// 深比较交给 node:util 的 isDeepStrictEqual（对象键序无关），这里不做深度截断——
// 截断会把「只在深层不同的两次发送」折成同一次，正是幂等比较要防的。
function semanticValue(v) {
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(semanticValue);
  const out = {};
  for (const k of Object.keys(v)) out[k] = semanticValue(v[k]);
  return out;
}

function semanticPayload(msg = {}) {
  return semanticValue({
    from: msg.from || 'anonymous',
    fromSession: msg.fromSession || null,
    toSession: msg.toSession || null,
    text: msg.text,
    meta: msg.meta,
    scope: normalizeScope(msg.scope) || deriveScope({ from: msg.from, to: msg.to, meta: msg.meta }),
  });
}

// 比不了（循环引用等）就按「不是同一次发送」处理，宁可报冲突也不静默去重。
function sameSemanticSend(existing, candidate) {
  try {
    return isDeepStrictEqual(semanticPayload(existing), semanticPayload(candidate));
  } catch { return false; }
}

/**
 * 消息意图：这条信是「要人做事」还是「只是告知」。
 * 提醒链路只认 action/ask —— 没有动作语义的消息不该占用一轮模型。
 * 显式 meta.intent 优先；否则按 meta.tag 推断；都没有就是 fyi（记录但不打断）。
 */
export const INTENTS = Object.freeze(['action', 'ask', 'reply', 'ack', 'fyi', 'report', 'test']);
const TAG_TO_INTENT = Object.freeze({ ACTION: 'action', ASK: 'ask', REPLY: 'reply', ACK: 'ack', REPORT: 'report', TEST: 'test', FYI: 'fyi', PING: 'ask' });

export function intentOf(msg = {}) {
  const direct = (msg && msg.intent) || (msg && msg.meta && msg.meta.intent);
  if (typeof direct === 'string' && INTENTS.includes(direct.trim().toLowerCase())) return direct.trim().toLowerCase();
  const tag = String((msg && msg.meta && msg.meta.tag) || '').trim().toUpperCase();
  return TAG_TO_INTENT[tag] || 'fyi';
}

export function isActionable(msg = {}) {
  const i = intentOf(msg);
  // report：执行结果/回执——要读一遍确认，不能算纯告知；fyi/ack 才是不打断的。
  return i === 'action' || i === 'ask' || i === 'report';
}

/**
 * 待办只算「别人发给我、指定了会话、且要我动手」的信。
 * 2026-12-13 实证：实例级 37 − 游标 33 = 4 条「可删」自测信被当成未读，还进了输入框。
 * 三条排除：自发自收 / 没有 toSession（不知道该谁做）/ intent 不是 action|ask。
 */
export function isPendingFor(msg = {}, peer, sessionId = null) {
  const me = String(peer || '');
  if (!me || String(msg.from || '') === me) return false;
  if (!msg.toSession) return false;
  if (sessionId && String(msg.toSession) !== String(sessionId)) return false;
  if (msg.to && String(msg.to) !== me) return false;
  return isActionable(msg);
}

export function annotateMessage(msg = {}) {
  return {
    ...msg,
    scope: deriveScope(msg),
    fromKind: isUserIdentity(msg.from) ? 'user' : 'agent',
    toKind: isUserIdentity(msg.to) ? 'user' : 'agent',
    // 这条信要不要人/agent 动手：action/ask 才算，其余只进计数不打断（见 docs/ACTION-CONTRACT.md）
    intent: intentOf(msg),
    actionable: isActionable(msg),
    // 旧记录里的匿名发件人只做标记，不进入有效投递/ack 统计（协议 v0 §2）。
    legacyAnonymous: isAnonymousSender(msg.from),
  };
}

export function countScopes(messages = []) {
  const out = { direct: 0, group: 0, agent: 0 };
  for (const m of messages) out[deriveScope(m)] += 1;
  return out;
}

// 私聊只认 direct：用户发给该实例，或该实例发给用户。Agent↔Agent 一律不在私聊里。
export function isDirectBetween(msg = {}, name) {
  if (!name || deriveScope(msg) !== 'direct') return false;
  return (isUserIdentity(msg.from) && msg.to === name)
    || (msg.from === name && isUserIdentity(msg.to));
}

export function mailboxDir() {
  return path.join(homeDir(), 'mailbox');
}

/**
 * 生产数据目录 = 默认的 ~/.agent-link。
 *
 * 判据放在「数据目录」上，而不是「消息意图」上：测试当然要写真实信箱来验证链路，
 * 只是必须写进自己的隔离目录（临时 AGENT_LINK_HOME），不许写进正在用的生产信箱。
 * 一刀切禁止 test 就等于禁止测试，那不是隔离，是取消验证。
 */
function isProductionHome() {
  try {
    return path.resolve(homeDir()) === path.resolve(path.join(os.homedir(), '.agent-link'));
  } catch { return true; }
}

function fileForBase(base) {
  return path.join(mailboxDir(), `${base}.jsonl`);
}

function fileFor(name) {
  return fileForBase(name);
}

export function sessionFileFor(name, sessionId) {
  return fileForBase(endpointBase(name, sessionId));
}

/**
 * 只读枚举：列出某实例的会话信箱并映射回 sessionId（waker/面板用）。
 * registry 登记过的会话按 endpointBase(name,sessionId) 稳定算出文件名，不反解 tag（哈希不可逆、不猜）。
 * 磁盘上存在、但 registry 不认识的 <name>~<tag>.jsonl 列在 unmapped：拿不到 sessionId，只能审计，不能叫醒。
 */
export function listSessionMailboxes(name) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, '先 link_register');
  const sessions = agentSessionEntries(name).map((s) => {
    const base = endpointBase(name, s.sessionId);
    return {
      sessionId: s.sessionId,
      wakeTarget: s.wakeTarget || s.sessionId,
      epoch: s.epoch,
      base,
      file: fileForBase(base),
      exists: fs.existsSync(fileForBase(base)),
    };
  });
  const known = new Set(sessions.map((s) => s.base));
  const allBases = knownSessionBases(name);
  const unmapped = [...allBases].filter((b) => !known.has(b)).map((b) => ({ base: b, file: fileForBase(b) }));
  return { ok: true, name, sessions, unmapped, sessionBases: allBases.size };
}

// 一个实例当前已知的会话（信箱文件出现过 ∪ registry 登记过）。
// 只用 tag 比较数量，不需要把文件名反解回 sessionId。
export function knownSessionBases(name) {
  const bases = new Set();
  try {
    for (const f of fs.readdirSync(mailboxDir())) {
      if (!f.endsWith('.jsonl')) continue;
      const base = f.slice(0, -'.jsonl'.length);
      if (base.startsWith(`${name}~`)) bases.add(base);
    }
  } catch { /* 目录不存在＝还没有任何会话信箱 */ }
  for (const sid of agentSessions(name)) bases.add(endpointBase(name, sid));
  return bases;
}

/** 按会话算未读（面板/守护共用口径）：实例级 + 每个会话信箱，各用各的读游标。 */
export function unreadBySession(name) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, '先 link_register');
  let total = 0;
  let pending = 0;
  let fyiUnread = 0;
  const sessions = [];

  const inst = inbox({ name, sessionId: null, since: readCursor(name), limit: 0 });
  if (inst && inst.ok) total += inst.total || 0;

  const listing = listSessionMailboxes(name);
  for (const box of (listing && listing.ok ? listing.sessions : [])) {
    const sid = box && box.sessionId;
    if (!sid) continue;
    const r = inbox({ name, sessionId: sid, since: readCursor(name, sid), limit: 0 });
    if (!r || r.ok === false) continue;
    const msgs = r.messages || [];
    const act = msgs.filter((m) => isPendingFor(m, name, sid));
    total += r.total || 0;
    pending += act.length;
    fyiUnread += Math.max(0, msgs.length - act.length);
    sessions.push({ sessionId: sid, unread: msgs.length, pending: act.length });
  }
  sessions.sort((a, b) => b.pending - a.pending || b.unread - a.unread);
  return { ok: true, name, total, unread: pending + fyiUnread, pending, fyiUnread, sessions };
}

function lockFor(base) {
  return path.join(homeDir(), 'run', 'locks', `mailbox-${base}.lock`);
}

function auditPath() {
  return path.join(homeDir(), 'log', 'mailbox-audit.jsonl');
}

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

// ack 只分两种语义：read=读完由系统自动发的读收回执，manual=调用方显式 ack。
// 旧游标文件没有 ackKind 字段照样读得动；未知值一律按 manual，不新增语义。
export function normalizeAckKind(kind) {
  return kind === 'read' ? 'read' : 'manual';
}

function audit(obj) {
  try {
    fs.mkdirSync(path.dirname(auditPath()), { recursive: true });
    fs.appendFileSync(auditPath(), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
  } catch { /* 审计失败不阻断收发 */ }
}

function legacySeq(lineNo) { return lineNo; }

/**
 * 解析整本收件箱。坏行不再静默消失：返回 badFrames 供 UI/调用方显示。
 * 新记录带 seq；旧记录没有 seq 时用物理行号作只读 legacy seq。
 */
export function readMailbox(name) {
  return readMailboxFile(fileFor(name));
}

export function readMailboxFile(p) {
  let raw = '';
  try { raw = fs.readFileSync(p, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, records: [], badFrames: [], total: 0, maxSeq: 0, endsWithNewline: true, path: p };
    return { ok: false, error: { code: 'MAILBOX_UNREADABLE', message: `收件箱读不出来：${String((e && e.message) || e).slice(0, 160)}`, next: `检查 ${p} 的读取权限` }, records: [], badFrames: [], total: 0, maxSeq: 0, endsWithNewline: true, path: p };
  }
  const records = [];
  const badFrames = [];
  let maxSeq = 0;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch (e) {
      badFrames.push({ line: i + 1, error: String((e && e.message) || e).slice(0, 120) });
      continue;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      badFrames.push({ line: i + 1, error: 'not-a-json-object' });
      continue;
    }
    const seq = Number.isInteger(rec.seq) && rec.seq > 0 ? rec.seq : legacySeq(i + 1);
    if (seq > maxSeq) maxSeq = seq;
    records.push({
      ...rec,
      v: rec.v ?? 1,
      msgId: typeof rec.msgId === 'string' && rec.msgId ? rec.msgId : null,
      id: seq,
      seq,
      line: i + 1,
      legacySeq: !Number.isInteger(rec.seq),
    });
  }
  return { ok: true, records, badFrames, total: records.length, maxSeq, endsWithNewline: raw.length === 0 || raw.endsWith('\n'), path: p };
}

function tailNeedsNewline(p) {
  try {
    const st = fs.statSync(p);
    if (!st.size) return false;
    const fd = fs.openSync(p, 'r');
    try {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      return b.toString('utf8') !== '\n';
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

/**
 * 投递一条消息到 to 的收件箱。这是 hub 语义上的送达：消息确实进了对方 inbox。
 * 对方用 link_inbox / link_wait 取走。from/to 都做边界校验；anonymous 不再作为有效发件人。
 * toSession 指定收件会话（endpoint=(to,toSession)）；实例有多个会话时，不带 toSession 一律拒为
 * AMBIGUOUS_RECIPIENT，不默认投给任何会话。
 * msgId 可传入以复用；同一 msgId 且语义 payload 相同才去重，payload 不同返回 MSGID_CONFLICT 且不写盘。
 */
export async function deliver({ from, to, text, meta = null, scope = null, msgId = null, toSession = null, fromSession = null } = {}) {
  if (badName(to)) return fail('BAD_INPUT', `非法收件人：${String(to)}`, 'link_peers 看可用实例名');
  if (isAnonymousSender(from)) return fail('ANONYMOUS_SENDER', `匿名发件人不收：from=${JSON.stringify(from)}`, '先注册或用真实身份（如 link_register）；anonymous/缺失的 from 不进有效投递');
  if (badName(from)) return fail('BAD_INPUT', `非法发件人：${String(from)}`, '先 link_register 自报家门');
  const toSid = normalizeSessionId(toSession);
  if (!toSid.ok) return fail('BAD_INPUT', `非法 toSession：${String(toSession)}`, 'toSession 必须是非空、非 anonymous 的字符串');
  const fromSid = normalizeSessionId(fromSession);
  if (!fromSid.ok) return fail('BAD_INPUT', `非法 fromSession：${String(fromSession)}`, 'fromSession 必须是非空、非 anonymous 的字符串');
  if (typeof text !== 'string' || !text.trim()) return fail('BAD_INPUT', 'missing text', 'link_send --to <实例> --text <正文>');
  if (scope != null && !normalizeScope(scope)) return fail('BAD_INPUT', `非法 scope：${String(scope)}`, 'scope 只能是 direct|group|agent');
  const mm = normalizeMeta(meta);
  if (!mm.ok) return fail('BAD_INPUT', `非法 meta.tag：${mm.error}`, 'meta.tag 用协议标签（如 ACTION / REPLY / ACK），1..64 字符；不从正文猜语气');
  meta = mm.value;
  // 意图校验（docs/ACTION-CONTRACT.md）：写不出「要对方做什么」「什么算完成」的行动，
  // 就不该发——否则接收方要么瞎猜，要么开一轮模型白跑。
  const rawIntent = meta && meta.intent != null ? String(meta.intent).trim().toLowerCase() : null;
  if (rawIntent != null && !INTENTS.includes(rawIntent)) {
    return fail('BAD_INPUT', `非法 intent：${String(meta.intent)}`, `intent 只能是 ${INTENTS.join('|')}`);
  }
  const intent = rawIntent || intentOf({ meta });
  // 只对「显式写了 intent=action」的强制验收条件。
  // 由 meta.tag=ACTION 推断出来的 action 只做标记（actionable=true），不追溯惩罚历史写法——
  // 否则旧调用方（只打 tag 不打 intent）会被一刀切拒收。
  if (rawIntent === 'action') {
    if (!meta.expectedAction || !String(meta.expectedAction).trim()) {
      return fail('INTENT_INCOMPLETE', 'intent=action 必须带 expectedAction（要对方做什么）', '写不出来说明这条不该发，改用 intent=fyi');
    }
    if (!meta.doneWhen || !String(meta.doneWhen).trim()) {
      return fail('INTENT_INCOMPLETE', 'intent=action 必须带 doneWhen（什么算完成）', '没有验收条件的行动无法收口');
    }
  }
  if (intent === 'test' && isProductionHome() && String(process.env.AGENT_LINK_ALLOW_TEST_MAIL || '') !== '1') {
    return fail('TEST_MAIL_REJECTED', `测试信不进生产信箱：${homeDir()}`, '测试请用临时 AGENT_LINK_HOME（隔离目录，同一套代码路径）；确需在现网自测时显式设 AGENT_LINK_ALLOW_TEST_MAIL=1');
  }
  if (toSid.value) {
    const sessions = agentSessionEntries(to);
    if (sessions.length && !sessions.some((s) => s.sessionId === toSid.value)) {
      return fail('SESSION_NOT_REGISTERED',
        `实例 ${to} 未登记会话 ${toSid.value}；这次没有写入`,
        '先 link_peers 核对已登记会话；由目标实例 link_register 登记真实 sessionId');
    }
  }
  let base = to;
  if (toSid.value) {
    base = endpointBase(to, toSid.value);
  } else {
    const sessions = knownSessionBases(to);
    if (sessions.size > 1) {
      return fail('AMBIGUOUS_RECIPIENT',
        `实例 ${to} 有 ${sessions.size} 个会话，这条消息没有 toSession，无法确定投给哪个会话；这次没有写入`,
        '带 toSession 指定收件会话；实例级旧消息保持只读，不会再新增归属不明的消息');
    }
  }
  fs.mkdirSync(mailboxDir(), { recursive: true });
  return withFileLock(lockFor(base), async () => {
    const current = readMailboxFile(fileForBase(base));
    if (!current.ok) return current;
    const wanted = typeof msgId === 'string' && msgId.trim() ? msgId.trim() : null;
    if (wanted) {
      const existing = current.records.find((m) => m.msgId === wanted);
      if (existing) {
        if (!sameSemanticSend(existing, { from, to, text, meta, scope, toSession: toSid.value, fromSession: fromSid.value })) {
          return fail('MSGID_CONFLICT',
            `msgId ${wanted} 已绑定另一次发送（seq=${existing.seq}, from=${existing.from}），语义 payload 对不上；这次没有写入`,
            '同一次重试必须原样复用正文与 meta；要改内容/改目的会话就换新 msgId，别复用旧 ID');
        }
        return { ok: true, delivered: false, deliveryState: 'queued', queued: false, duplicate: true, via: 'mailbox', message: existing, path: fileForBase(base) };
      }
    }
    const p = fileForBase(base);
    const repairedTail = tailNeedsNewline(p);
    if (repairedTail) {
      fs.appendFileSync(p, '\n');
      audit({ action: 'repaired-tail', to, toSession: toSid.value, path: p });
    }
    const at = new Date().toISOString();
    const seq = Math.max(1, Number(current.maxSeq || 0) + 1);
    const id = wanted || `msg_${crypto.randomUUID()}`;
    const msg = {
      v: 2,
      msgId: id,
      seq,
      from,
      to,
      ...(fromSid.value ? { fromSession: fromSid.value } : {}),
      ...(toSid.value ? { toSession: toSid.value } : {}),
      text,
      at,
      meta: meta ?? null,
      scope: normalizeScope(scope) || deriveScope({ from, to, meta }),
    };
    const fd = fs.openSync(p, 'a');
    try {
      fs.writeSync(fd, Buffer.from(JSON.stringify(msg) + '\n', 'utf8'));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (repairedTail) audit({ action: 'append-after-repair', to, toSession: toSid.value, seq, msgId: id });
    ledgerAppend({ evt: 'queued', from, to, ...(fromSid.value ? { fromSession: fromSid.value } : {}), ...(toSid.value ? { sessionId: toSid.value } : {}), msgId: id, upTo: seq });
    return { ok: true, delivered: false, deliveryState: 'queued', queued: true, via: 'mailbox', message: { id: seq, ...msg }, path: p, repairedTail };
  }, { retries: 40, backoffMs: 25, staleMs: 30000, reentrant: false });
}

/**
 * 解析某个 endpoint 的读视图：
 *  - 无 sessionId：实例级信箱（旧行为，原样保留给 mail-waker/panel/客户端）。
 *  - 有 sessionId 且有会话信箱：读会话信箱；旧实例级消息不混进来，只报 legacy 诊断
 *    （多会话时标 AMBIGUOUS_RECIPIENT——它们没有 toSession，归属不明，不投给任何会话）。
 *  - 有 sessionId 但会话信箱还不存在、且实例至多一个会话：回退读实例级信箱（单会话兼容）。
 */
function viewFor(name, sessionId = null) {
  if (!sessionId) return { base: name, file: fileFor(name), source: 'instance', legacy: null };
  const sessions = knownSessionBases(name);
  const base = endpointBase(name, sessionId);
  const sessionFile = fileForBase(base);
  if (!fs.existsSync(sessionFile) && sessions.size <= 1) {
    return { base: name, file: fileFor(name), source: 'legacy', legacy: null };
  }
  let legacy = null;
  const lg = readMailboxFile(fileFor(name));
  if (lg.ok && lg.records.length) {
    const ambiguous = sessions.size > 1;
    legacy = {
      path: lg.path,
      count: lg.records.length,
      included: false,
      code: ambiguous ? 'AMBIGUOUS_RECIPIENT' : null,
      note: ambiguous
        ? '实例有多个会话：旧实例级消息没有 toSession，归属不明，不投给任何会话；用实例级 inbox 或面板处理'
        : '已有会话级信箱：旧实例级消息不重复投递；需要时用实例级 inbox 读',
    };
  }
  return { base, file: sessionFile, source: 'session', legacy };
}

/**
 * 读自己的收件箱。since 是上次读到的最大 seq，只返回 seq>since 的。
 * 服务端无状态：cursor 由 Agent 自己记。
 * 每条消息都带 scope(direct|group|agent) 与 fromKind(user|agent)：读侧归类，legacy 消息原文件不动。
 * sessionId 缺省＝实例级读（旧行为）；带 sessionId＝读该会话的信箱视图。
 */
/**
 * 一条消息与「我这个会话」的关系，三种，都能从字段判定：
 *   direct    —— to 是我，且 toSession 缺省或正是我这个会话
 *   mentioned —— 群聊里 meta.mentions 显式列了我（不解析正文里的 @）
 *   cc        —— 其余（含同一实例但发给别的会话）
 * 判断只用信封字段；没有显式 mentions 就是没有点名，不猜。
 */
export function relationOf(msg = {}, name, sessionId = null) {
  const toMe = msg.to === name && (!msg.toSession || !sessionId || msg.toSession === sessionId);
  const list = msg.meta && Array.isArray(msg.meta.mentions) ? msg.meta.mentions : null;
  const mentioned = Boolean(list && name && list.includes(name));
  if (toMe) return mentioned ? 'direct+mentioned' : 'direct';
  return mentioned ? 'mentioned' : 'cc';
}

export function inbox({ name, sessionId = null, since = 0, limit = 50 } = {}) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, '先 link_register');
  const sid = normalizeSessionId(sessionId);
  if (!sid.ok) return fail('BAD_INPUT', `非法 sessionId：${String(sessionId)}`, 'sessionId 必须是非空、非 anonymous 的字符串');
  const view = viewFor(name, sid.value);
  const r = readMailboxFile(view.file);
  if (!r.ok) return r;
  const s = Number(since) || 0;
  const cap = Number(r.maxSeq) || 0;
  const sinceClamped = s > cap;
  const effSince = sinceClamped ? cap : s;
  const fresh = r.records.filter((m) => m.seq > effSince);
  const taken = fresh.slice(0, Math.max(1, Number(limit) || 50));
  const seen = new Set();
  const messages = [];
  for (const m of taken) {
    if (m.msgId) {
      if (seen.has(m.msgId)) continue;
      seen.add(m.msgId);
    }
    const a = annotateMessage(m);
    messages.push({
      ...a,
      // 回信地址就在来信里：把这两个值原样填进 link_send 即可。
      replyTo: { to: m.from, toSession: m.fromSession || null },
      mentionsMe: Boolean(m.meta && Array.isArray(m.meta.mentions) && name && m.meta.mentions.includes(name)),
      relation: relationOf(m, name, sid.value),
    });
  }
  // 空页、或 since 报得比真实 maxSeq 还大，都不许把游标推到未来——那会屏蔽后续消息。
  const nextSince = Math.min(taken.length ? taken[taken.length - 1].seq : effSince, cap);
  return {
    ok: true,
    name,
    ...(sid.value ? { sessionId: sid.value, source: view.source, legacy: view.legacy } : {}),
    messages,
    total: r.total,
    unread: fresh.length,
    nextSince,
    sinceClamped,
    maxSeq: r.maxSeq,
    badFrames: r.badFrames,
    scopes: countScopes(messages),
    // 未读 ≠ 待办：这里只数「要你动手」的（intent=action/ask），其余是回执/告知/自测。
    pending: messages.filter((m) => m.actionable === true).length,
  };
}

// 读取游标：把某个 endpoint「已经读到第几条」落到 run/inbox-cursor-<base>.json。
// 这是“已观察/已交给调用方”的基线，不是任务 ack。
// 带 sessionId＝会话游标（A 的游标不推进 B）；不带＝实例级游标（旧文件原样兼容）。
export function inboxCursorPath(name, sessionId = null) {
  return path.join(homeDir(), 'run', `inbox-cursor-${endpointBase(name, sessionId)}.json`);
}

export function readCursor(name, sessionId = null) {
  if (badName(name)) return 0;
  try {
    const j = JSON.parse(fs.readFileSync(inboxCursorPath(name, sessionId), 'utf8'));
    return Number.isInteger(j.cursor) && j.cursor > 0 ? j.cursor : 0;
  } catch { return 0; }
}

function cursorLockFor(kind, base) {
  return path.join(homeDir(), 'run', 'locks', `cursor-${kind}-${base}.lock`);
}

// 台账按 endpoint 记账：会话级事件挂到 <name>~<tag>，A 的 ack 不会借实例级台账推进 B。
function ledgerKey(name, sessionId = null) {
  return sessionId ? endpointBase(name, sessionId) : name;
}

function writeCursorFile(p, payload) {
  const tmp = `${p}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(payload) + '\n');
  fs.renameSync(tmp, p);
}

/**
 * 跨进程串行推进游标：锁内现读信箱上界→读旧值→取大→写整段，只增不退。
 * 调用方手里的快照可能已过期，绝不据它降游标；游标超出真实上界只报诊断，不回滚。
 * 带 sessionId 时游标文件与上界都按该会话的读视图（viewFor）算。
 */
async function bumpCursor({ kind, name, sessionId = null, cursor, ackKind = null }) {
  const pathFor = kind === 'ack' ? ackCursorPath : inboxCursorPath;
  const readFor = kind === 'ack' ? readAckCursor : readCursor;
  const base = endpointBase(name, sessionId);
  if (badName(name)) {
    return { ok: false, persisted: false, cursor: 0, error: { code: 'BAD_INPUT', message: `非法实例名：${String(name)}`, next: '先 link_register' } };
  }
  const want = Number(cursor);
  if (!Number.isInteger(want) || want < 0) {
    return { ok: true, persisted: true, unchanged: true, cursor: readFor(name, sessionId), maxSeq: null, clamped: false, anomaly: null, error: null };
  }
  const got = await withFileLock(cursorLockFor(kind, base), async () => {
    const prev = readFor(name, sessionId);
    const mb = readMailboxFile(viewFor(name, sessionId).file);
    if (!mb.ok) {
      return {
        ok: false, persisted: false, cursor: prev, maxSeq: null, clamped: false, anomaly: null,
        error: { code: 'CURSOR_CAP_UNKNOWN', message: `拿不到真实 maxSeq，游标不推进：${mb.error.message}`, next: '先修收件箱可读性，再重读' },
      };
    }
    const cap = Number(mb.maxSeq) || 0;
    const target = Math.min(want, cap);
    const clamped = target !== want;
    const next = Math.max(target, prev);
    const anomaly = next > cap ? { code: 'CURSOR_AHEAD_OF_MAILBOX', cursor: next, maxSeq: cap, hint: '游标比信箱还新：确认是否换过 home/重置过信箱，需要人工核对再动' } : null;
    if (!Number.isInteger(next) || next === prev) {
      if (anomaly) {
        // 盘上那个超前值不归我造，也不回滚；但不能拿它当「已读/已确认」的事实去投影。
        return {
          ok: false, persisted: true, unchanged: true, cursor: prev, maxSeq: cap, clamped, anomaly,
          error: { code: 'CURSOR_AHEAD_OF_MAILBOX', message: `游标 ${prev} 比信箱上界 ${cap} 还新：原值保留，但这次不记 observed/ack`, next: '人工核对是否换过 home 或重置过信箱，修正后重试' },
        };
      }
      return { ok: true, persisted: true, unchanged: true, cursor: prev, maxSeq: cap, clamped, anomaly, error: null };
    }
    const payload = kind === 'ack'
      ? { name, ...(sessionId ? { sessionId } : {}), kind: 'ack', cursor: next, ackKind: normalizeAckKind(ackKind), at: new Date().toISOString() }
      : { name, ...(sessionId ? { sessionId } : {}), cursor: next, at: new Date().toISOString() };
    try {
      writeCursorFile(pathFor(name, sessionId), payload);
    } catch (e) {
      return {
        ok: false, persisted: false, cursor: prev, maxSeq: cap, clamped, anomaly,
        error: { code: 'CURSOR_PERSIST_FAILED', message: `游标写不进去：${String((e && e.message) || e).slice(0, 160)}`, next: `检查 ${pathFor(name, sessionId)} 所在目录是否可写` },
      };
    }
    const after = readFor(name, sessionId);
    if (after !== next) {
      return {
        ok: false, persisted: false, cursor: after, maxSeq: cap, clamped, anomaly,
        error: { code: 'CURSOR_VERIFY_FAILED', message: `游标写完回读对不上（期望 ${next}，实读 ${after}）`, next: '检查是否有别的写者在动同一个游标文件' },
      };
    }
    return { ok: true, persisted: true, unchanged: false, cursor: next, advancedFrom: prev, maxSeq: cap, clamped, anomaly, error: null };
  }, { retries: 40, backoffMs: 25, staleMs: 30000, reentrant: false, codeLocked: 'CURSOR_LOCKED', codeFailed: 'CURSOR_LOCK_FAILED' });
  if (!got || got.ok !== true) {
    return {
      ok: false,
      persisted: got ? got.persisted === true : false,
      cursor: got && Number.isInteger(got.cursor) ? got.cursor : readFor(name, sessionId),
      maxSeq: got && Number.isInteger(got.maxSeq) ? got.maxSeq : null,
      clamped: got ? got.clamped === true : false,
      anomaly: (got && got.anomaly) || null,
      error: (got && got.error) || { code: 'CURSOR_FAILED', message: '游标更新失败', next: null },
    };
  }
  return got;
}

/**
 * 推进读游标（observed）。游标落盘与台账投影是两件事，分开报：
 * 投影缺就补一条（同值幂等补齐，不重复刷已有投影），补不上就 ledgerState=failed 如实透出。
 */
export async function recordReadCursor(name, cursor, { sessionId = null } = {}) {
  const r = await bumpCursor({ kind: 'read', name, sessionId, cursor });
  const target = Number(r.cursor) || 0;
  if (!r.ok || !r.persisted || target <= 0) return { ...r, ledgerState: 'skipped', ledgerPersisted: null, ledgerError: null };
  const ledTo = ledgerKey(name, sessionId);
  if (projectedUpTo(ledTo, 'observed') >= target) {
    return { ...r, ledgerState: 'already', ledgerPersisted: true, ledgerError: null };
  }
  const led = ledgerAppend({ evt: 'observed', to: ledTo, ...(sessionId ? { sessionId } : {}), upTo: target });
  return {
    ...r,
    ledgerState: led.ok === true ? 'written' : 'failed',
    ledgerPersisted: led.ok === true,
    ledgerError: led.ok === true ? null : { code: 'LEDGER_PERSIST_FAILED', message: 'observed 台账写不进去，游标已落盘', next: '检查 log/delivery.jsonl 是否可追加' },
  };
}

export function ackCursorPath(name, sessionId = null) {
  return path.join(homeDir(), 'run', `inbox-ack-${endpointBase(name, sessionId)}.json`);
}

export function readAckCursor(name, sessionId = null) {
  if (badName(name)) return 0;
  try {
    const j = JSON.parse(fs.readFileSync(ackCursorPath(name, sessionId), 'utf8'));
    return Number.isInteger(j.cursor) && j.cursor > 0 ? j.cursor : 0;
  } catch { return 0; }
}

/** 推进 ack 游标：同样锁内现读上界、只增不退。ackKind 默认 manual。 */
export async function recordAckCursor(name, cursor, { ackKind = 'manual', sessionId = null } = {}) {
  return bumpCursor({ kind: 'ack', name, sessionId, cursor, ackKind });
}

/**
 * 读取结果的游标投影：只有真把正文交给调用方才推进 observed；
 * 空页与超时不写游标（请求里的 since 不是已读事实），只回报当前持久状态。
 */
// 游标跟随「实际读的那本文件」：回退读实例级旧信箱时，observed/ack 记实例级游标，
// 绝不把旧文件的 seq 记进会话游标——否则会话信箱从 1 起的新消息会被超前游标整段吞掉。
function cursorScopeFor(name, sessionId, readSource = null) {
  if (!sessionId) return null;
  if (readSource === 'legacy' || readSource === 'instance') return null;
  if (readSource === null) return viewFor(name, sessionId).source === 'legacy' ? null : sessionId;
  return sessionId;
}

export async function recordObservedFromRead(name, r = {}, { sessionId = null } = {}) {
  const effSid = cursorScopeFor(name, sessionId, r.source ?? null);
  const msgs = Array.isArray(r.messages) ? r.messages : [];
  const seqs = msgs.map((m) => Number(m && m.seq)).filter((n) => Number.isInteger(n) && n > 0);
  if (!r.ok || seqs.length === 0) {
    return { attempted: false, recorded: false, cursor: readCursor(name, effSid), persisted: null, ledgerState: 'skipped', error: null, ledgerError: null };
  }
  const cur = await recordReadCursor(name, Math.max(...seqs), { sessionId: effSid });
  return {
    attempted: true,
    recorded: cur.ok === true && cur.persisted === true,
    cursor: cur.cursor,
    persisted: cur.persisted === true,
    ledgerState: cur.ledgerState,
    ledgerPersisted: cur.ledgerPersisted,
    clamped: cur.clamped === true,
    anomaly: cur.anomaly || null,
    error: cur.error || null,
    ledgerError: cur.ledgerError || null,
  };
}

/**
 * 读收回执（read receipt）：只有本次真的把正文交给调用方（非空页）才 ack；
 * 上界取本页返回的最大 seq，绝不推到未返回的更后消息；空页与超时不 ack。
 * read 回执只表示「已收到/已读」，不是任务完成回执。
 */
export async function recordAckFromRead(name, r = {}, { sessionId = null } = {}) {
  const msgs = Array.isArray(r.messages) ? r.messages : [];
  const seqs = msgs.map((m) => Number(m && m.seq)).filter((n) => Number.isInteger(n) && n > 0);
  if (!r.ok) {
    return { attempted: false, ackKind: null, ackedUpTo: null, msgIds: [], state: 'skipped', reason: 'read-failed', error: null };
  }
  if (seqs.length === 0) {
    return { attempted: false, ackKind: null, ackedUpTo: null, msgIds: [], state: 'skipped', reason: r.timedOut ? 'timeout' : 'empty', error: null };
  }
  const upTo = Math.max(...seqs);
  const msgIds = [...new Set(msgs.map((m) => (m && m.msgId) || null).filter(Boolean))];
  const a = await ack({ name, upTo, ackKind: 'read', sessionId, source: r.source ?? null });
  if (a.acked !== true) {
    return {
      attempted: true, ackKind: 'read', ackedUpTo: null, cursor: a.cursor ?? null, msgIds,
      state: 'failed', unchanged: false, ledgerState: a.ledgerState, cursorScope: a.cursorScope ?? null,
      error: a.error || { code: 'ACK_FAILED', message: '读收回执没有确认', next: '看 link_ack 的错误并重试同一次读' },
    };
  }
  return {
    attempted: true, ackKind: 'read', ackedUpTo: a.ackedUpTo, msgIds,
    state: a.unchanged === true ? 'unchanged' : 'acked',
    unchanged: a.unchanged === true,
    ledgerState: a.ledgerState,
    cursorScope: a.cursorScope ?? null,
    error: a.ok === true ? null : (a.error || null),
  };
}

/**
 * 显式 ACK：确认到 upTo（上界锁内现读，超出只算夹住并如实标 clamped）。
 * ack 只表示“我确认收到”，不表示“任务完成”。返回的 cursor 一定是盘上真读得到的值；
 * 游标持久化与 ack/observed 台账投影各自如实上报，投影缺失时在同一次调用里补齐。
 */
export async function ack({ name, upTo, ackKind = 'manual', sessionId = null, source = null } = {}) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, '先 link_register');
  const sid = normalizeSessionId(sessionId);
  if (!sid.ok) return fail('BAD_INPUT', `非法 sessionId：${String(sessionId)}`, 'sessionId 必须是非空、非 anonymous 的字符串');
  const requested = Number(upTo) || 0;
  if (!Number.isInteger(requested) || requested <= 0) return fail('BAD_INPUT', 'upTo 必须是正整数（消息 seq）', 'link_inbox 拿 seq 后 ack');
  const effSid = cursorScopeFor(name, sid.value, source);
  const kind = normalizeAckKind(ackKind);
  const moved = await recordAckCursor(name, requested, { ackKind: kind, sessionId: effSid });
  const persisted = Number(moved.cursor) || 0;
  const total = Number.isInteger(moved.maxSeq) ? moved.maxSeq : (readMailboxFile(viewFor(name, effSid).file).maxSeq || 0);
  const leTo = ledgerKey(name, effSid);
  const base = {
    name, ...(sid.value ? { sessionId: sid.value } : {}), cursorScope: effSid ? 'session' : 'instance',
    requestedUpTo: requested,
    clamped: moved.clamped === true || requested > total, total, ackKind: kind,
    observedCursor: readCursor(name, effSid), anomaly: moved.anomaly || null,
  };
  if (!moved.ok || !moved.persisted) {
    return {
      ok: false, ...base, acked: false, cursor: persisted,
      ackCursorPersisted: moved.persisted === true, ledgerState: 'skipped', ledgerPersisted: null, error: moved.error || null,
    };
  }
  // ack 蕴含已观察：读游标不许落在确认游标后面。
  const readRes = await recordReadCursor(name, persisted, { sessionId: effSid });
  let ackLedger = { state: 'already', ok: true, error: null };
  if (persisted > 0 && projectedUpTo(leTo, 'ack') < persisted) {
    const led = ledgerAppend({ evt: 'ack', to: leTo, ...(effSid ? { sessionId: effSid } : {}), upTo: persisted, ackKind: kind });
    ackLedger = { state: led.ok === true ? 'written' : 'failed', ok: led.ok === true, error: led.ok === true ? null : { code: 'LEDGER_PERSIST_FAILED', message: 'ack 台账写不进去，游标已落盘', next: '检查 log/delivery.jsonl 是否可追加' } };
  }
  const ledgerOk = ackLedger.ok === true && readRes.ledgerPersisted !== false;
  return {
    ok: ledgerOk, ...base, acked: true, unchanged: moved.unchanged === true, cursor: persisted, ackedUpTo: persisted,
    ackCursorPersisted: true,
    observedPersisted: readRes.persisted === true,
    observedError: readRes.error || null,
    observedAnomaly: readRes.anomaly || null,
    observedLedgerState: readRes.ledgerState,
    ledgerState: ackLedger.state,
    ledgerPersisted: ledgerOk,
    ledgerError: ackLedger.error || (readRes.ledgerPersisted === false ? readRes.ledgerError : null),
    error: ledgerOk ? null : { code: 'LEDGER_INCOMPLETE', message: 'ack 游标已确认，但台账投影没补齐', next: '看 ledgerError/observedError；重试同一次 ack 会再补' },
  };
}

/**
 * 事件驱动等待：有 seq>since 的消息就立即返回；否则 fs.watch 收件箱目录，
 * 一旦自己的文件有新行就返回。timeoutMs 是等待上限（长轮询天花板），不是轮询间隔。
 */
export function wait({ name, sessionId = null, since = 0, timeoutMs = 30000, onReady = null } = {}) {
  if (badName(name)) return Promise.resolve(fail('BAD_INPUT', `非法实例名：${String(name)}`, '先 link_register'));
  const sid = normalizeSessionId(sessionId);
  if (!sid.ok) return Promise.resolve(fail('BAD_INPUT', `非法 sessionId：${String(sessionId)}`, 'sessionId 必须是非空、非 anonymous 的字符串'));
  const s = Number(since) || 0;
  const cap = Math.max(1, Math.min(Number(timeoutMs) || 30000, 120000));
  const immediate = inbox({ name, sessionId: sid.value, since: s, limit: 50 });
  if (immediate.messages && immediate.messages.length) return Promise.resolve({ ...immediate, timedOut: false });
  // 等待基线只在初始那次读取夹一次顶；后续 check 必须拿固定基线比，
  // 否则 since 报得过大时每来一封新信都被当时的 maxSeq 跳过，等于把消息吞掉。
  const sinceClampedAtStart = immediate.sinceClamped === true;
  const baseline = sinceClampedAtStart ? (Number(immediate.maxSeq) || 0) : s;

  fs.mkdirSync(mailboxDir(), { recursive: true });
  return new Promise((resolve) => {
    let watcher = null;
    let timer = null;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (watcher) { try { watcher.close(); } catch { /* 已关 */ } }
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const check = () => {
      const r = inbox({ name, sessionId: sid.value, since: baseline, limit: 50 });
      if (r.messages && r.messages.length) finish({ ...r, sinceClamped: sinceClampedAtStart, timedOut: false });
    };
    try {
      watcher = fs.watch(mailboxDir(), { persistent: true }, (eventType, filename) => {
        const fn = filename == null ? '' : String(filename);
        if (!fn) { check(); return; }
        // 会话读视图可能是会话信箱或（单会话兼容期）实例级信箱；两个都要认。
        if (fn !== `${name}.jsonl` && !fn.startsWith(`${name}~`)) return;
        check();
      });
    } catch { /* 目录不可监视：只能等超时 */ }
    if (watcher && typeof onReady === 'function') {
      try { onReady(); } catch { /* 测试通知不改变等待契约 */ }
    }
    timer = setTimeout(() => {
      const r = readMailboxFile(viewFor(name, sid.value).file);
      const maxSeqNow = Number(r.maxSeq) || 0;
      finish({ ok: true, name, ...(sid.value ? { sessionId: sid.value } : {}), messages: [], total: r.total || 0, unread: 0, nextSince: Math.min(baseline, maxSeqNow), sinceClamped: sinceClampedAtStart, timedOut: true, badFrames: r.badFrames || [] });
    }, cap);
    check(); // 挂上 watch 后再查一次，堵住挂号前刚好写入的缝
  });
}