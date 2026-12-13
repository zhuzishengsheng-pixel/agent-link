// link send --wait 的编排：在同一个终端/后台任务里「先发一封 durable 信，再等自己的回信」。
//
// 顺序不可换，每一步都为下一步兜底：
//   1) 解析回信身份（名称/会话）。缺身份就 BAD_INPUT，一个字节都不许先发出去——
//      发完再发现自己没有信箱可等，是最难查的那类事故。
//   2) 读自己信箱「发送前」的上界，作为等待基线。基线取真实 maxSeq，不写 999999，也不在收信后补算；
//      基线只在内存里，不写任何游标文件。
//   3) 用 delivery/mailbox.mjs 的 deliver 写对方信箱（durable 落盘）。写入失败直接返回，不进入等待。
//      带 --wait 时不走 bridge 注入：push 通道没有可靠事实，正文也不进对方信箱，等了也证明不了什么。
//   4) 只认 from === 目标实例 且 seq > baseline 的新消息。无关来信留在信箱里，只报条数，不当回执返回。
//      收尾不推进 observed：只把目标回信交给调用方，若按目标回信的 seq 推进全局读游标，
//      会跨过那些没交付的无关信。合并取阅仍然交给 link inbox。
//
// durable 落盘之后、进入等待之前，另有一次 best-effort 的「定向提醒」：
// 目标实例若没有常驻 mail-waker（Windows 默认不自动起，免得每封信新建昂贵会话），
// 这封信只会躺在信箱里直到超时。所以 mustWake 时向调用方注入的 notify 发一条短提醒，
// 只叫醒、不搬运正文——原 request text 绝不通过桥再发一遍。提醒成功或失败都不改变
// sent:true 与 durable 事实；失败只说明「没叫醒」，信仍在信箱，等待照常进行。
//
// 等待复用 mailbox.wait（fs.watch 事件驱动），不复制文件锁、游标或 watcher；
// 单次 cap 120s，等待上限 600s 按段续等，超上限显式拒绝而不是静默截断。
import { badName } from '#core/registry.mjs';
import {
  deliver as mailboxDeliver,
  inbox as mailboxInbox,
  wait as mailboxWait,
  readCursor as readInboxCursor,
  knownSessionBases,
  isAnonymousSender,
} from './mailbox.mjs';

export const WAIT_SEGMENT_CAP_MS = 120000;
export const MAX_WAIT_MS = 600000;
export const DEFAULT_WAIT_MS = 120000;
export const WAKE_NOTICE_MAX = 400;

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

// 提醒里的身份只做展示与路由提示，取安全字符并截断，别把换行/路径分隔符带进桥请求。
function safeWakePart(v, cap = 96) {
  const s = String(v == null ? '' : v).replace(/[^A-Za-z0-9._:\-@]/g, '-').replace(/-{2,}/g, '-');
  return s.slice(0, cap);
}

/**
 * 定向提醒的 requestId：由 durable 信封的 msgId 派生（只留安全字符），
 * 同一封信重试得到同一个 id，桥侧按 id 去重；msgId 缺失时退回「发件人+会话+收件人」的稳定组合。
 */
export function wakeRequestIdOf({ msgId = null, from = null, fromSession = null, to = null } = {}) {
  if (msgId) return `wake-${safeWakePart(msgId)}`;
  const parts = [from, fromSession, to].map((v) => safeWakePart(v, 40));
  return `wake-${parts.join('-')}`.slice(0, 120);
}

/**
 * 提醒正文：只说「有几封未读、去哪读、回给谁」，不复述请求正文。
 * 与 mail-waker 的文案保持近似，便于既有闸门把重复提醒当同一条丢掉。
 */
export function buildWakeNotice({ from, fromSession = null } = {}) {
  const who = fromSession ? `${from}/${fromSession}` : String(from);
  return `[Agent Link] 你有 1 封未读，请读取自己的信箱后回复 ${who}；正文未注入。`.slice(0, WAKE_NOTICE_MAX);
}

function wakeSkipped(code, message) {
  return { attempted: false, ok: false, via: null, mode: null, receipt: null, code, message };
}

function normalizeWakeResult(r) {
  const err = (r && r.error) || null;
  return {
    attempted: true,
    ok: Boolean(r && r.ok),
    via: (r && r.via) || null,
    mode: (r && r.mode) || null,
    receipt: (r && r.receipt) || null,
    code: (err && err.code) || (r && r.code) || null,
    message: (err && err.message) || (r && r.message) || null,
  };
}

/**
 * 一次、定向的 best-effort 提醒。不抛：提醒是附加动作，任何失败都只写进 wake 诊断。
 */
async function attemptWake({ notify, mustWake, to, toSession, from, fromSession, wakeId, notice, requestId }) {
  if (!mustWake) {
    return wakeSkipped('WAKE_DISABLED', 'mustWake=false（--no-wake）：不叫醒，只落 durable 信箱');
  }
  if (typeof notify !== 'function') {
    return wakeSkipped('NOTIFY_NOT_INJECTED', '调用方没有注入 notify 依赖：只落 durable 信箱，不叫醒');
  }
  try {
    const r = await notify({ to, toSession, from, fromSession, msgId: wakeId, text: notice, requestId });
    return normalizeWakeResult(r);
  } catch (e) {
    return {
      attempted: true,
      ok: false,
      via: null,
      mode: null,
      receipt: null,
      code: 'WAKE_FAILED',
      message: String((e && e.message) || e).slice(0, 300),
    };
  }
}

function nonEmpty(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s || null;
}

/**
 * 回信身份解析（纯函数，无 IO）。
 * 名称：--reply-name / --self → AGENT_LINK_INSTANCE_NAME → --sender
 * 会话：--reply-session → AGENT_LINK_SESSION_ID
 * --sender 与回信名称不同＝用自己的名字发信却等别人的信箱，按笔误拒掉。
 */
export function resolveReplyIdentity({ replyName = null, self = null, sender = null, replySession = null, env = process.env } = {}) {
  const explicit = nonEmpty(replyName) || nonEmpty(self);
  const fromEnv = nonEmpty(env && env.AGENT_LINK_INSTANCE_NAME);
  const fromSender = nonEmpty(sender);
  const name = explicit || fromEnv || fromSender;
  if (!name) {
    return fail(
      'BAD_INPUT',
      '缺回信身份：不知道发完这封信该等哪个信箱',
      '带 --reply-name <自己的实例名>（或 --self），或设 AGENT_LINK_INSTANCE_NAME；这条命令还没有发信',
    );
  }
  if (badName(name)) {
    return fail('BAD_INPUT', `非法回信实例名：${String(name)}`, '实例名只允许字母/数字/汉字/连字符，且不能含路径分隔符');
  }
  if (fromSender && fromSender !== name) {
    return fail(
      'BAD_INPUT',
      `--sender(${fromSender}) 与回信身份(${name}) 不一致：会用这个身份发信、却等另一个信箱`,
      '删掉 --sender 或让两者相同；这条命令还没有发信',
    );
  }
  const sessionExplicit = nonEmpty(replySession);
  const sessionFromEnv = nonEmpty(env && env.AGENT_LINK_SESSION_ID);
  const sessionId = sessionExplicit || sessionFromEnv;
  if (sessionId) {
    if (sessionId.length > 200) {
      return fail('BAD_INPUT', `非法回信会话 id（过长，${sessionId.length} 字符）`, '传真实 sessionId；这条命令还没有发信');
    }
    if (isAnonymousSender(sessionId)) {
      return fail('BAD_INPUT', `非法回信会话 id：${sessionId}`, 'anonymous/占位值不能当会话；这条命令还没有发信');
    }
  }
  return {
    ok: true,
    name,
    sessionId,
    sources: {
      name: explicit ? 'flag' : (fromEnv ? 'env' : 'sender'),
      session: sessionExplicit ? 'flag' : (sessionFromEnv ? 'env' : null),
    },
  };
}

// 发送前读的是单会话兼容期的实例级旧信箱、而会话信箱现在才出现：
// 那本文件在基线时还不存在，里面每条都必然是发信后写的，不能拿实例级 seq 去比（那会把 seq 1 整段吞掉）。
function appearedSessionMessages({ inbox, name, sessionId, baselineSource }) {
  if (!sessionId || baselineSource !== 'legacy') return null;
  let v = null;
  try { v = inbox({ name, sessionId, since: 0, limit: 50 }); } catch { return null; }
  if (!v || v.ok !== true || v.source !== 'session') return null;
  if (!Array.isArray(v.messages) || !v.messages.length) return null;
  return v;
}

function byTarget(messages, target) {
  return (Array.isArray(messages) ? messages : []).filter((m) => m && m.from === target);
}

function summarizeOther(messages) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return null;
  return {
    count: list.length,
    from: [...new Set(list.map((m) => m && m.from).filter(Boolean))],
    seqs: list.map((m) => m.seq),
    note: '不是目标实例的来信：留在信箱里，不作为回执，也不推进读游标；用 link inbox 取阅',
  };
}

function summarizeReply(messages, r = {}) {
  const last = messages[messages.length - 1] || null;
  return {
    received: true,
    count: messages.length,
    text: last ? last.text ?? null : null,
    from: last ? last.from ?? null : null,
    at: last ? last.at ?? null : null,
    msgIds: [...new Set(messages.map((m) => m && m.msgId).filter(Boolean))],
    messages,
    source: r.source ?? null,
    nextSince: r.nextSince ?? null,
    maxSeq: r.maxSeq ?? null,
  };
}

/**
 * 发信 + 等回信。
 * deps：{ deliver, wait, inbox, readCursor, knownSessionBases, notify, now }，便于定向测试注入。
 * 返回：成功 { ok:true, sent:true, queued:true, message, reply, wake, wait, ... }；
 *       超时 { ok:false, sent:true, error.code='WAIT_TIMEOUT', wait.timedOut=true }；
 *       发信失败/身份缺失 { ok:false, sent:false, wait.skipped=true }。
 * wake：{ attempted, ok, via, mode, receipt, code, message }——只描述「有没有叫醒」，
 *       ok=false 不改变 sent:true，也不取消等待。
 */
export async function sendAndWait({
  to,
  text,
  toSession = null,
  msgId = null,
  replyName = null,
  replySession = null,
  sender = null,
  env = process.env,
  timeoutMs = DEFAULT_WAIT_MS,
  mustWake = true,
  notify = null,
  deps = {},
} = {}) {
  const now = deps.now || Date.now;
  const deliver = deps.deliver || mailboxDeliver;
  const wait = deps.wait || mailboxWait;
  const inbox = deps.inbox || mailboxInbox;
  const readCursor = deps.readCursor || readInboxCursor;
  const sessionsOf = deps.knownSessionBases || knownSessionBases;
  const notifyFn = notify || deps.notify || null;

  const ident = resolveReplyIdentity({ replyName, self: null, sender, replySession, env });
  if (!ident.ok) return { ...ident, sent: false, reply: null, wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'), wait: { skipped: true, reason: 'reply-identity-missing' } };
  const name = ident.name;
  const sessionId = ident.sessionId;

  const ms = Number(timeoutMs);
  if (!Number.isInteger(ms) || ms <= 0) {
    return { ...fail('BAD_INPUT', `等待时长必须是正整数毫秒：${String(timeoutMs)}`, `允许 1..${MAX_WAIT_MS}`), sent: false, reply: null, wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'), wait: { skipped: true, reason: 'bad-timeout' } };
  }
  if (ms > MAX_WAIT_MS) {
    return { ...fail('BAD_INPUT', `等待时长 ${ms}ms 超过上限 ${MAX_WAIT_MS}ms（600 秒）`, '拆成多次调用，或把等待降到 600 秒以内；这里不静默截断'), sent: false, reply: null, wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'), wait: { skipped: true, reason: 'timeout-too-long' } };
  }
  if (typeof text !== 'string' || !text.trim()) {
    return { ...fail('BAD_INPUT', 'missing text', 'link send --to <实例> --text <正文> --wait <秒>'), sent: false, reply: null, wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'), wait: { skipped: true, reason: 'missing-text' } };
  }

  // 多会话实例不指定回信会话 ⇒ 只能等实例级信箱，而多会话下那里不再收新信：等在错误的信箱上是静默空等。
  if (!sessionId) {
    let bases = 0;
    try {
      const s = sessionsOf(name);
      bases = s && Number.isFinite(s.size) ? s.size : 0;
    } catch { bases = 0; }
    if (bases > 1) {
      return {
        ...fail('BAD_INPUT', `实例 ${name} 有 ${bases} 个会话，没指定回信会话：等在实例级信箱会等错本子`, '带 --reply-session <自己的会话id>，或设 AGENT_LINK_SESSION_ID；这条命令还没有发信'),
        sent: false, reply: null, wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'), wait: { skipped: true, reason: 'reply-session-ambiguous', sessions: bases },
      };
    }
  }

  // 2) 发信前的基线：自己信箱此刻的真实上界（读不出来就不发，别发一封自己没法等回的信）。
  const pre = inbox({ name, sessionId, since: 0, limit: 1 });
  if (!pre || pre.ok !== true) {
    return {
      ok: false,
      sent: false,
      reply: null,
      wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'),
      wait: { skipped: true, reason: 'baseline-unavailable' },
      error: (pre && pre.error) || { code: 'BASELINE_UNAVAILABLE', message: '读不到自己信箱的上界，没有发信', next: '先 link inbox 确认自己的信箱可读' },
    };
  }
  const baseline = Number(pre.maxSeq) || 0;
  const baselineSource = pre.source || (sessionId ? 'session' : 'instance');
  let readCursorBefore = null;
  try { readCursorBefore = Number(readCursor(name, sessionId)) || 0; } catch { readCursorBefore = null; }

  // 3) durable 落对方信箱；fromSession 让对方的回信有确切地址（实例+会话）。
  const meta = mustWake ? { mustWake: true } : null;
  let sent = null;
  try {
    sent = await deliver({ from: name, fromSession: sessionId, to, toSession, text, msgId: nonEmpty(msgId), meta });
  } catch (e) {
    sent = {
      ok: false,
      error: { code: 'DELIVER_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看 mailbox 目录与日志；这封信没有落盘，也没有进入等待' },
    };
  }
  if (!sent || sent.ok !== true) {
    return {
      ok: false,
      sent: false,
      reply: null,
      wake: wakeSkipped('NO_DELIVERY', '信没有落盘：没有可叫醒的对象'),
      wait: { skipped: true, reason: 'deliver-failed', name, sessionId, baseline, timeoutMs: ms },
      error: (sent && sent.error) || { code: 'DELIVER_FAILED', message: '信箱写入失败，没有发信也没有等待', next: '先修信箱写入；别重发，先确认是否重复' },
      deliver: sent || null,
    };
  }

  // 3.5) 定向提醒：一次、只提醒、不复述正文。落盘之后、等待之前——信已在信箱，
  //      叫不醒也不改变事实，只是可能等到 WAIT_TIMEOUT。
  const wakeId = (sent.message && sent.message.msgId) || nonEmpty(msgId) || null;
  const wake = await attemptWake({
    notify: notifyFn,
    mustWake,
    to,
    toSession,
    from: name,
    fromSession: sessionId,
    wakeId,
    notice: buildWakeNotice({ from: name, fromSession: sessionId }),
    requestId: wakeRequestIdOf({ msgId: wakeId, from: name, fromSession: sessionId, to }),
  });

  // 4) 分段等待：每段 ≤120s，基线只在内存里推进（越过无关信），不写游标。
  const startedAt = now();
  const deadline = startedAt + ms;
  const state = {
    name,
    sessionId,
    baseline,
    baselineSource,
    readCursorBefore,
    requestedMs: ms,
    segmentCapMs: WAIT_SEGMENT_CAP_MS,
    segments: 0,
    elapsedMs: 0,
    timedOut: false,
    sinceClamped: false,
  };
  let base = baseline;
  let hit = null;
  let other = [];
  const otherSeen = new Set();
  // 同一封无关信会被「会话信箱刚出现」的回查与各段 wait 反复看到：按稳定身份去重后再计数，
  // 优先 msgId（同一次发送的重试共用一个），缺 msgId 时用 from+seq+at。
  const addOther = (list) => {
    for (const m of Array.isArray(list) ? list : []) {
      if (!m) continue;
      const key = m.msgId ? `id:${m.msgId}` : `pos:${m.from}#${m.seq}#${m.at ?? ''}`;
      if (otherSeen.has(key)) continue;
      otherSeen.add(key);
      other.push(m);
    }
  };
  for (;;) {
    if (state.segments > 0) {
      const appeared = appearedSessionMessages({ inbox, name, sessionId, baselineSource });
      if (appeared) {
        const target = byTarget(appeared.messages, to);
        if (target.length) { hit = { ...appeared, messages: target }; break; }
        // 会话信箱刚出现、但里面没有目标来信：按它的上界推进基线，别再拿实例级 seq 比。
        base = Math.max(base, Number(appeared.maxSeq) || base);
        addOther(appeared.messages);
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    state.segments += 1;
    let r = null;
    try {
      r = await wait({ name, sessionId, since: base, timeoutMs: Math.min(remaining, WAIT_SEGMENT_CAP_MS) });
    } catch (e) {
      r = { ok: false, error: { code: 'WAIT_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '信已经写进对方信箱；先 link inbox 查自己这侧，别重发' } };
    }
    if (!r || r.ok !== true) {
      return {
        ...sent,
        ok: false,
        sent: true,
        reply: null,
        wake,
        wait: { ...state, elapsedMs: now() - startedAt },
        error: (r && r.error) || { code: 'WAIT_FAILED', message: '等待失败；信已落对方信箱', next: '先 link inbox 查自己这侧，别重发' },
      };
    }
    if (r.sinceClamped) state.sinceClamped = true;
    const fresh = Array.isArray(r.messages) ? r.messages : [];
    if (fresh.length) {
      const target = byTarget(fresh, to);
      if (target.length) { hit = { ...r, messages: target }; break; }
      addOther(fresh);
      // 只收到无关信：越过它们继续等，但不能因此被「唤醒即成功」。
      base = Math.max(base, ...fresh.map((m) => Number(m.seq) || 0));
    }
    state.elapsedMs = now() - startedAt;
  }

  const waitInfo = { ...state, elapsedMs: now() - startedAt, baseline: base, initialBaseline: baseline, timedOut: false };

  if (hit) {
    const reply = summarizeReply(hit.messages, hit);
    const otherSummary = summarizeOther(other);
    return {
      ...sent,
      ok: true,
      sent: true,
      reply,
      wake,
      ...(otherSummary ? { other: otherSummary } : {}),
      wait: { ...waitInfo, timedOut: false },
      observedRecorded: false,
      observedReason: 'filtered-wait: 只交付了目标回信，未推进全局读游标；无关信仍可用 link inbox 取阅',
    };
  }

  const otherSummary = summarizeOther(other);
  const wakeHint = wake && wake.attempted && !wake.ok
    ? `；定向提醒没发出去（${wake.code || 'WAKE_FAILED'}）：信已落对方信箱但没叫醒，对方若无常驻 waker 就不会读`
    : '';
  return {
    ...sent,
    ok: false,
    sent: true,
    reply: null,
    wake,
    ...(otherSummary ? { other: otherSummary } : {}),
    wait: { ...waitInfo, timedOut: true },
    error: {
      code: 'WAIT_TIMEOUT',
      message: `${name}${sessionId ? `(${sessionId})` : ''} 在 ${ms}ms 内没等到 ${to} 的回复（信已落对方信箱，基线 seq ${baseline}${other.length ? `，期间有 ${other.length} 封无关来信` : ''}${wakeHint}）`,
      next: '先 link inbox 查自己这侧是否已有回复；要继续等就重跑带更长的 --wait，或用 link inbox --wait，别用 999999 之类假游标',
    },
  };
}
