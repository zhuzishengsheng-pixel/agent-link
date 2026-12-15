#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listInstances, loadConfig, interrupt } from './adapters/qoder-bridge.mjs';
import { buildTaskReceipt } from '#core/task-receipt.mjs';
import { routeStatus, decorateInstances } from '#delivery/route-status.mjs';
import { sendWithFallback } from '#delivery/router.mjs';
import { updateRegistryEntry, resolveCliActor, registerAgent, badAppInstall, agentSessionEntries } from '#core/registry.mjs';
import { beginBatch, recordFileEvent, endBatch, readEvents, readBatches } from '#tree/file-events.mjs';
import { readOnlySelfCheck } from '#identity/self-check.mjs';
import { inbox as mailboxInbox, wait as mailboxWait, deliver as mailboxDeliver, ack as mailboxAck, recordObservedFromRead, recordAckFromRead } from '#delivery/mailbox.mjs';
import { sendAndWait, resolveReplyIdentity, MAX_WAIT_MS, DEFAULT_WAIT_MS } from '#delivery/send-wait.mjs';
import { listActivity, appendActivity } from '#core/ledger.mjs';
import { listSessions } from './adapters/wb-db.mjs';
// 项目/任务写活树（TREE_HOME/entries.jsonl → 重建 → 提交）；平铺 projects 只留给面板的 legacy /api/task。
import { createProjectEntry, addIterationEntry, addTaskEntry, updateTaskEntry, listProjectsFromTree, listTasksFromTree } from '#core/tree-store.mjs';
import { readHumanTree, applyHumanUpdate } from '#tree/human-store.mjs';
// CLI 也是入口：send=L2、interrupt=L3（要 --approval）、写树=L1；全部过同一套 action-tier 闸门。
import { gate, gatePayload } from '#protocol/action-tier.mjs';

const HOME = process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
const STATE = path.join(HOME, 'state.json');
const REGISTRY = path.join(HOME, 'registry.json');

// 任务收口回执（CLI 与 MCP 共用 core 判定）：命令行标 done/failed 也要自动回信，
// 否则对方只用 CLI 时派单方收不到结果（2026-12-14 实测：main 走 CLI，MCP 层回执没触发）。
async function withTaskReceipt(result, actorName) {
  if (!result || result.ok !== true || !result.task) return result;
  const built = buildTaskReceipt(result.task, { name: actorName });
  if (!built) return result;
  let toSession = built.toSession || null;
  if (!toSession) {
    try {
      const ss = agentSessionEntries(built.to);
      if (Array.isArray(ss) && ss.length === 1 && ss[0].sessionId) toSession = ss[0].sessionId;
    } catch { /* 枚举不到就不定向 */ }
  }
  try {
    const r = await mailboxDeliver({
      from: actorName, to: built.to, toSession, text: built.text, msgId: built.msgId,
      meta: { tag: 'REPORT', intent: 'report' },
    });
    return {
      ...result,
      receipt: (r && r.ok)
        ? { sent: true, to: built.to, toSession, msgId: built.msgId, duplicate: r.duplicate === true }
        : { sent: false, to: built.to, toSession, msgId: built.msgId, error: (r && r.error) || null },
    };
  } catch (e) {
    return { ...result, receipt: { sent: false, to: built.to, error: { code: 'RECEIPT_FAILED', message: String((e && e.message) || e).slice(0, 200) } } };
  }
}

function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const value = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true;
      if (key === 'manifest' || key === 'node-id') out[key] = [...(Array.isArray(out[key]) ? out[key] : []), value];
      else out[key] = value;
    } else out._.push(a);
  }
  return out;
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

const A = parse(process.argv.slice(2));
const cmd = A._[0] || 'help';

function out(o, ok = o.ok !== false) {
  process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  process.exitCode = ok ? 0 : 1;
}

async function runGated(verb, args, fn, who = A.by || A.sender || null) {
  try {
    const g = await gate({ verb, args, who, approvalId: typeof A.approval === 'string' ? A.approval : null, exec: fn });
    return gatePayload(g);
  } catch (e) {
    return { ok: false, error: { code: 'GATE_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看 TREE_HOME/audit.jsonl 与进程日志；动作未执行' } };
  }
}

// --retention 收 JSON 对象字符串（policy/expiresAt 格式在 tree-store 校验，只审计不清理）；解析失败给结构化 BAD_INPUT，不写半截值。
function parseRetentionArg(raw) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error: { code: 'BAD_INPUT', message: '--retention 需要 JSON 对象字符串', next: '如 --retention {"policy":"keep-30d"}' } };
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      return { ok: false, error: { code: 'BAD_INPUT', message: `--retention 必须是 JSON 对象：${raw.slice(0, 120)}`, next: '如 --retention {"policy":"keep-30d","expiresAt":"2026-12-31"}' } };
    }
    return { ok: true, value: v };
  } catch (e) {
    return { ok: false, error: { code: 'BAD_INPUT', message: `--retention 不是合法 JSON：${String((e && e.message) || e).slice(0, 120)}`, next: '如 --retention {"policy":"keep-30d"}' } };
  }
}

function tryLoadConfig() {
  try { return loadConfig(); } catch { return null; }
}

function cliActor(requireSession = false) {
  return resolveCliActor({ by: A.by, requireSession });
}

function badInput(message, next) {
  return { ok: false, error: { code: 'BAD_INPUT', message, next } };
}

function onlyFlags(allowed, command) {
  const extra = Object.keys(A).filter((k) => !['_', 'by', 'approval', 'help', 'h', ...allowed].includes(k));
  return extra.length ? badInput(`未知参数：${extra.join(', ')}`, `link ${command} --help`) : null;
}

function integerArg(name, { optional = false, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (A[name] === undefined && optional) return { ok: true, value: undefined };
  if (typeof A[name] !== 'string' || !/^\d+$/.test(A[name])) return badInput(`--${name} 需要非负整数`, '按命令帮助传整数');
  const value = Number(A[name]);
  if (!Number.isSafeInteger(value) || value < min || value > max) return badInput(`--${name} 超出允许范围`, `允许 ${min}–${max}`);
  return { ok: true, value };
}

function stringArg(name, { optional = false, nullable = false } = {}) {
  if (A[name] === undefined && optional) return { ok: true, value: undefined };
  if (typeof A[name] !== 'string' || !A[name].trim()) return badInput(`--${name} 需要非空字符串`, '按命令帮助传值');
  return { ok: true, value: A[name] };
}

// --wait 收整数秒：不带值＝默认 120 秒；上限 600 秒（超过 120 秒由 send-wait 分段续等），
// 超过上限显式拒绝——不把用户的等待时长静默截成 120。
function waitSecondsArg() {
  if (A.wait === true) return { ok: true, value: Math.round(DEFAULT_WAIT_MS / 1000) };
  if (typeof A.wait !== 'string' || !/^\d+$/.test(A.wait)) return badInput('--wait 需要整数秒（1–600）', '如 --wait 120；不带值等于 120 秒');
  const value = Number(A.wait);
  if (value < 1) return badInput('--wait 至少 1 秒', '如 --wait 120');
  if (value * 1000 > MAX_WAIT_MS) return badInput(`--wait ${value} 秒超过上限 ${MAX_WAIT_MS / 1000} 秒`, '120 秒以上按 120 秒分段续等；600 秒以上请拆成多次调用，这里不静默截断');
  return { ok: true, value };
}

function ownCliBatch(actor, batchId) {
  const result = readBatches({ batchId });
  const batch = result.ok && (result.batches || [])[0];
  if (!batch) return { ok: false, error: { code: 'BATCH_NOT_FOUND', message: `批次不存在：${batchId}`, next: '先 link file begin' } };
  const sameAgent = batch.agentRef && batch.agentRef.agentId === actor.name && batch.agentRef.instance === actor.name;
  const sameSession = batch.sessionRef && batch.sessionRef.sessionId === actor.sessionId;
  if (!sameAgent || !sameSession) {
    return { ok: false, error: { code: 'BATCH_OWNER_MISMATCH', message: '批次不属于当前 CLI 注册会话', next: '只能 record/end 本会话 begin 的批次' } };
  }
  return { ok: true, batch };
}

if (A.help || A.h) {
  process.stdout.write([
    'link list [--no-probe]',
    'link register --name <instance> [--app-install <宿主应用安装名>]',
    'link status',
    'link health --to <instance>',
    'link ownership plan|apply --content-repo <目录> [--handover-dir <目录>]',
    'link send --to <instance> [--to-session <id>] --text <body> [--mode queue|steer|interrupt] [--conversation <会话标题>] [--wake]',
    '  --conversation：定向投到 WB 侧栏同名会话（只走 CDP，默认 onlyTransport=cdp）；缺值/空值报 BAD_INPUT；定向投递失败不排队、不换通道。',
    '  --wake：meta.mustWake=true，信箱兜底时让收端 waker 无视冷却/回执分类硬敲一次（桥直达时无副作用）。',
    'link send --to <instance> [--to-session <id>] --text <body> --wait [秒] [--reply-name <自己>|--self <自己>] [--reply-session <自己的会话>] [--no-wake]',
    '  发完信在同一个终端/后台任务里等自己的回信：先定基线（自己信箱发送前的 maxSeq）→ durable 写信箱 → 只等 from=--to 的新消息。',
    '  --to-session 是对方收信会话（--session 是它的旧别名）；--reply-name/--reply-session 是「自己」的信箱，缺省取 AGENT_LINK_INSTANCE_NAME/AGENT_LINK_SESSION_ID，缺身份在发信前报 BAD_INPUT。',
    '  无关来信不提前结束等待、不当回执返回；超时 error.code=WAIT_TIMEOUT 且退出码非零；--wait 上限 600 秒（超过 120 秒分段续等）；不带值的 --wait＝120 秒。',
    '  默认发一次 best-effort 定向提醒（只叫醒、不复述正文；返回 wake.ok 表示叫没叫醒）；提醒失败只代表没叫醒，信仍在对方信箱；--no-wake 同时关闭 mustWake 与提醒。',
    '',
    '路由由 config/harnesses 的 manifest 决定；未带 --conversation 时 send 失败会按 manifest 的 CLI/信箱链 fallback，不把房间写入说成送达。',
    '',
  ].join('\n'));
  process.exit(0);
}

switch (cmd) {
  case 'register': {
    const flags = onlyFlags(['name', 'app-install'], 'register');
    if (flags) { out(flags); break; }
    const name = stringArg('name');
    if (!name.ok) { out(name); break; }
    if (A['app-install'] !== undefined && typeof A['app-install'] !== 'string') {
      out(badInput('--app-install 需要字符串', 'link register --name <instance> --app-install "Qoder.exe"'));
      break;
    }
    const appInstall = typeof A['app-install'] === 'string' ? A['app-install'].trim() : undefined;
    if (appInstall && badAppInstall(appInstall)) {
      out(badInput('--app-install 不能含路径分隔符、.. 或控制字符', 'link register --name <instance> --app-install "Qoder.exe"'));
      break;
    }
    const previous = readJson(REGISTRY, { instances: {} }).instances?.[name.value];
    out(await runGated('link_register', { name: name.value, appInstall }, () => previous
      ? updateRegistryEntry(name.value, (entry) => ({ ...entry, ...(appInstall ? { appInstall } : {}) }))
      : registerAgent({ name: name.value, appInstall })));
    break;
  }
  case 'list':
    out(await runGated('link.list', {}, async () => {
      const config = tryLoadConfig();
      const rows = config ? listInstances(config) : listInstances();
      return { ok: true, instances: await decorateInstances(rows, { config, probeTimeoutMs: 800, probe: A['no-probe'] !== true }) };
    }));
    break;
  case 'version':
    out({ ok: true, version: '1.5', steps: ['S1', 'S2', 'S3', 'S4', 'S5', 'S5.5', 'S6', 'S8-wb-gateway', 'S9-coord', 'S10-projects', 'S14-approval'] });
    break;
  case 'health':
    out(await runGated('link_health', { instance: A.to }, () => routeStatus(A.to, { config: tryLoadConfig(), forceProbe: true })));
    break;
  case 'sessions':
    out(await runGated('link.sessions', { limit: A.limit ? Number(A.limit) : 20 }, () => listSessions({ limit: A.limit ? Number(A.limit) : 20 })));
    break;
  case 'activity': {
    const sub = A._[1] || 'list';
    if (sub === 'list') {
      out(listActivity({ nodeId: A.node || null, threadId: A.thread || null, since: Number(A.since) || 0, limit: A.limit ? Number(A.limit) : 200 }));
    } else if (sub === 'post') {
      const threadId = A.thread || A['thread-id'];
      if (!threadId) { out({ ok: false, error: { code: 'BAD_INPUT', message: 'missing --thread', next: 'link activity post --thread <id> --text <回执>' } }); break; }
      out(await runGated('link_activity_post', { threadId, nodeId: A.node || null, kind: A.kind || 'reply', text: A.text }, async () => appendActivity({
        threadId,
        nodeId: A.node || null,
        kind: A.kind === 'status' ? 'status' : 'reply',
        from: A.from || process.env.AGENT_LINK_INSTANCE_NAME || null,
        text: A.text == null ? null : String(A.text),
        status: A.status ? String(A.status) : null,
      })));
    } else {
      out({ ok: false, error: { code: 'BAD_INPUT', message: 'unknown activity subcommand: ' + sub, next: 'link activity list|post' } });
    }
    break;
  }
  case 'mail': {
    const msgId = typeof A['msg-id'] === 'string' ? A['msg-id'] : null;
    const toSession = typeof A['to-session'] === 'string' ? A['to-session'] : null;
    const fromSession = typeof A['from-session'] === 'string' ? A['from-session'] : (process.env.AGENT_LINK_SESSION_ID || null);
    const tag = typeof A.tag === 'string' ? A.tag : null;
    const wake = A.wake === true;
    // --wake 只加 meta.mustWake，不顶掉 --tag：tag 是意图分类，mustWake 是“必敲一次桥”的显式担保。
    const meta = (tag || wake) ? { ...(tag ? { tag } : {}), ...(wake ? { mustWake: true } : {}) } : null;
    out(await runGated('link_send', { to: A.to, toSession, text: A.text, via: 'mailbox', msgId, tag, wake }, async () => mailboxDeliver({
      from: A.from || process.env.AGENT_LINK_INSTANCE_NAME || null,
      to: A.to,
      toSession,
      fromSession,
      text: A.text,
      msgId,
      meta,
    })));
    break;
  }
  case 'inbox': {
    const name = A.name || process.env.AGENT_LINK_INSTANCE_NAME;
    if (!name) { out({ ok: false, error: { code: 'BAD_INPUT', message: 'missing --name', next: 'link inbox --name <自己的实例名> [--session <会话id>] [--since N] [--wait 秒] [--auto-ack]' } }); break; }
    const sessionId = typeof A.session === 'string' ? A.session : (process.env.AGENT_LINK_SESSION_ID || null);
    const since = Number(A.since) || 0;
    const waitSec = Number(A.wait) || 0;
    const autoAckWanted = A['auto-ack'] === true || A['ack-on-read'] === true;
    const r = waitSec > 0
      ? await mailboxWait({
        name, sessionId, since, timeoutMs: Math.min(waitSec * 1000, 120000),
        onReady: process.env.AGENT_LINK_TEST_WAIT_READY_IPC === '1' && typeof process.send === 'function'
          ? () => process.send({ type: 'wait-ready' })
          : undefined,
      })
      : mailboxInbox({ name, sessionId, since, limit: A.limit ? Number(A.limit) : 50 });
    // 与 MCP link_inbox/link_wait 同一口径：真把正文交给调用方才推进 observed（空页/超时不写），observed 不等于 ack。
    if (r.ok) {
      const p = await recordObservedFromRead(name, r, { sessionId });
      r.observedRecorded = p.recorded;
      r.readCursorPersisted = p.persisted;
      r.readCursor = p.cursor;
      r.readCursorLedgerState = p.ledgerState;
      r.readCursorAnomaly = p.anomaly || null;
      if (p.error) r.readCursorError = p.error;
      if (p.ledgerError) r.readCursorLedgerError = p.ledgerError;
    }
    // --auto-ack / --ack-on-read：只发读收回执（本页最大 seq；空页/超时不 ack），不是任务完成回执；带 --session 只推进该会话的 ack 游标。
    if (autoAckWanted) r.autoAck = await recordAckFromRead(name, r, { sessionId });
    out(r);
    break;
  }
  case 'ack': {
    const name = A.name || process.env.AGENT_LINK_INSTANCE_NAME;
    const sessionId = typeof A.session === 'string' ? A.session : (process.env.AGENT_LINK_SESSION_ID || null);
    const upTo = Number(A['up-to'] ?? A.upTo ?? A.up_to);
    if (!name) { out({ ok: false, error: { code: 'BAD_INPUT', message: 'missing --name', next: 'link ack --name <自己的实例名> --up-to <seq> [--session <会话id>]' } }); break; }
    out(await runGated('link_ack', { name, sessionId, upTo }, () => mailboxAck({ name, upTo, sessionId })));
    break;
  }
  case 'send': {
    // --conversation <标题>：定向投到 WB 侧栏指定会话，只走 CDP；定向投递 fail-closed，不排队、不换通道。
    const hasConversation = Object.prototype.hasOwnProperty.call(A, 'conversation');
    if (hasConversation && (A.conversation === true || typeof A.conversation !== 'string')) {
      out({ ok: false, error: { code: 'BAD_INPUT', message: '--conversation 需要一个会话标题', next: '用法：link send --to <实例> --text <正文> --conversation "<会话标题>"' } });
      break;
    }
    const conversation = hasConversation ? String(A.conversation).trim() : null;
    if (hasConversation && !conversation) {
      out({ ok: false, error: { code: 'BAD_INPUT', message: '--conversation 不能是空标题', next: '用法：link send --to <实例> --text <正文> --conversation "<会话标题>"' } });
      break;
    }
    // --to-session 是「对方收信会话」；--session 保留为它的旧别名，不再兼作自己的回信会话。
    if (A['to-session'] === true || A.session === true) {
      out(badInput('--to-session/--session 需要一个会话 id', 'link send --to <实例> --to-session <对方会话id> --text <正文>'));
      break;
    }
    const toSession = typeof A['to-session'] === 'string' ? A['to-session']
      : (typeof A.session === 'string' ? A.session : null);
    if (typeof A['to-session'] === 'string' && typeof A.session === 'string' && A['to-session'] !== A.session) {
      out(badInput('--to-session 与 --session 指向不同会话', '--session 只是 --to-session 的旧别名，两者必须一致；自己等回信的信箱用 --reply-session'));
      break;
    }
    const hasWait = Object.prototype.hasOwnProperty.call(A, 'wait');
    if (!hasWait) {
      out(await runGated('link_send', { to: A.to, text: A.text, session: toSession || null, mode: A.mode || 'queue', conversation, wake: A.wake === true }, () => sendWithFallback(A.to, { sessionId: toSession ?? undefined, text: A.text, mode: A.mode || 'queue', requestId: A['request-id'] }, {
        fallback: conversation ? false : !A['no-fallback'],
        sender: A.sender || process.env.AGENT_LINK_INSTANCE_NAME || null,
        coord: !A['no-coord'],
        ...(A.wake === true ? { meta: { mustWake: true } } : {}),
        ...(conversation ? { conversation, onlyTransport: 'cdp' } : {}),
      })));
      break;
    }
    // 带 --wait：durable 信箱投递 + 等自己的回信（不注入会话，避免同一句话被执行两遍）。
    const waitSec = waitSecondsArg();
    if (!waitSec.ok) { out(waitSec); break; }
    if (hasConversation) {
      out(badInput('--wait 不接受 --conversation', '带 --wait 只做 durable 信箱投递，不往会话注入；要定向投递就别带 --wait'));
      break;
    }
    if (typeof A.mode === 'string' && A.mode !== 'queue') {
      out(badInput(`--wait 不接受 --mode ${A.mode}`, '带 --wait 由对方自己读信箱，不打断/不注入；去掉 --mode'));
      break;
    }
    const replyNameArg = stringArg('reply-name', { optional: true });
    const replySessionArg = stringArg('reply-session', { optional: true });
    const selfArg = stringArg('self', { optional: true });
    if (!replyNameArg.ok || !replySessionArg.ok || !selfArg.ok) { out(!replyNameArg.ok ? replyNameArg : (!replySessionArg.ok ? replySessionArg : selfArg)); break; }
    const ident = resolveReplyIdentity({
      replyName: replyNameArg.value ?? null,
      self: selfArg.value ?? null,
      sender: typeof A.sender === 'string' ? A.sender : null,
      replySession: replySessionArg.value ?? null,
      env: process.env,
    });
    if (!ident.ok) { out(ident); break; }
    // 定向提醒：目标实例没有常驻 mail-waker 时，durable 信只会躺着直到超时。
    // 这里只敲一次桥、只发短提醒（正文由 send-wait 生成，不含原请求正文），
    // 固定 fallback:false——桥成功后绝不再往对方信箱写第二条通知；requestId 由信封 msgId 派生，重试同一个 id 去重。
    const notifyWake = async ({ to, toSession: toSess, from, text: notice, requestId }) => {
      const r = await sendWithFallback(to, { sessionId: toSess ?? undefined, text: notice, mode: 'queue', requestId }, {
        fallback: false,
        sender: from,
        coord: false,
      });
      return {
        ok: Boolean(r && r.ok),
        via: (r && r.via) || null,
        mode: (r && r.mode) || null,
        receipt: (r && r.receipt) || null,
        code: (r && r.error && r.error.code) || null,
        message: (r && r.error && r.error.message) || null,
      };
    };
    out(await runGated(
      'link_send',
      { to: A.to, text: A.text, session: toSession || null, waitSeconds: waitSec.value, replySession: ident.sessionId, mustWake: A['no-wake'] !== true, via: 'mailbox' },
      () => sendAndWait({
        to: A.to,
        text: A.text,
        toSession: toSession ?? null,
        msgId: (typeof A['msg-id'] === 'string' ? A['msg-id'] : null) || (typeof A['request-id'] === 'string' ? A['request-id'] : null),
        replyName: ident.name,
        replySession: ident.sessionId,
        sender: ident.name,
        timeoutMs: waitSec.value * 1000,
        mustWake: A['no-wake'] !== true,
        notify: A['no-wake'] === true ? null : notifyWake,
      }),
      ident.name,
    ));
    break;
  }
  case 'interrupt':
    out(await runGated('link_interrupt', { instance: A.to, session: A.session || null }, () => interrupt(A.to, { sessionId: A.session, requestId: A['request-id'] }, {})));
    break;
  case 'status': {
    out(await runGated('link.status', {}, async () => {
      const s = readJson(STATE, null);
      if (!s) return { ok: false, error: { code: 'NO_STATE', message: `no state at ${STATE}`, next: 'start mesh: node mesh.mjs start' } };
      const now = Date.now();
      const rows = Object.entries(s.instances || {}).map(([name, v]) => {
        const ageSeconds = v.lastEventAt ? Math.round((now - Date.parse(v.lastEventAt)) / 1000) : null;
        return {
          instance: name, state: v.state, port: v.port, detail: v.lastDetail,
          lastEventAt: v.lastEventAt, ageSeconds,
          stale: ageSeconds == null || ageSeconds > 300,
          staleAfterSeconds: 300,
        };
      });
      return { ok: true, updatedAt: s.updatedAt, stale: rows.some((r) => r.stale), instances: rows };
    }));
    break;
  }
  case 'report': {
    if (!A.name) out({ ok: false, error: { code: 'BAD_INPUT', message: 'missing --name', next: 'link report --name <实例> [--kind local-app] [--port 47902]' } });
    out(await runGated('link.report', { name: A.name, kind: A.kind || null, port: A.port ? Number(A.port) : null }, async () => {
      const r = updateRegistryEntry(A.name, (prev) => ({
        ...prev,
        kind: A.kind || prev.kind || 'local-app',
        port: A.port ? Number(A.port) : (prev.port || null),
        managementSession: A.session || prev.managementSession || null,
        reportedAt: new Date().toISOString(),
        source: 'link-report',
      }));
      return { ok: true, registry: REGISTRY, entry: r.entry };
    }));
    break;
  }
  case 'self-check':
    out(await readOnlySelfCheck());
    break;
  case 'baseline': {
    const sub = A._[1] || 'run';
    const flags = onlyFlags(['confirm'], 'baseline run');
    if (flags) { out(flags); break; }
    if (sub !== 'run') { out(badInput(`unknown baseline subcommand: ${sub}`, 'link baseline run --confirm true')); break; }
    if (A.confirm !== 'true') { out(badInput('--confirm true 才表示执行一次受控基线', 'link baseline run --confirm true')); break; }
    const actor = cliActor(true);
    if (!actor.ok) { out(actor); break; }
    const { bootstrapBaseline } = await import('#tree/index-baseline.mjs');
    out(await runGated('link_baseline_run', { confirm: true }, () => bootstrapBaseline(), actor.name));
    break;
  }
  case 'file': {
    const sub = A._[1];
    if (sub === 'begin') {
      const flags = onlyFlags(['roots', 'task', 'idempotency-key'], 'file begin');
      if (flags) { out(flags); break; }
      const roots = stringArg('roots');
      if (!roots.ok) { out(roots); break; }
      const actor = cliActor(true);
      if (!actor.ok) { out(actor); break; }
      out(await runGated('link_file_begin', { roots: roots.value }, () => beginBatch({
        roots: roots.value.split(',').map((s) => s.trim()).filter(Boolean),
        taskId: A.task ?? null, idempotencyKey: A['idempotency-key'] ?? null,
        agentRef: { agentId: actor.name, instance: actor.name, displayName: actor.entry.displayName || actor.name },
        sessionRef: { sessionId: actor.sessionId },
      }), actor.name));
    } else if (sub === 'record') {
      const flags = onlyFlags(['batch', 'event', 'action', 'path', 'old-path', 'tombstone', 'bytes', 'sha256', 'mtime', 'task', 'git-commit'], 'file record');
      if (flags) { out(flags); break; }
      const batch = stringArg('batch');
      const action = stringArg('action');
      const target = stringArg('path');
      const bytes = integerArg('bytes', { optional: true });
      const oldPath = stringArg('old-path', { optional: true });
      const tombstone = stringArg('tombstone', { optional: true });
      for (const check of [batch, action, target, bytes, oldPath, tombstone]) if (!check.ok) { out(check); break; }
      if (!batch.ok || !action.ok || !target.ok || !bytes.ok || !oldPath.ok || !tombstone.ok) break;
      const actor = cliActor(true);
      if (!actor.ok) { out(actor); break; }
      const owned = ownCliBatch(actor, batch.value);
      if (!owned.ok) { out(owned); break; }
      out(await runGated('link_file_record', { batchId: batch.value, action: action.value, path: target.value }, () => recordFileEvent({
        batchId: batch.value, eventId: A.event ?? null, action: action.value, path: target.value,
        oldPath: oldPath.value ?? null, tombstone: tombstone.value ?? null, bytes: bytes.value,
        sha256: A.sha256 ?? null, mtime: A.mtime ?? null, taskId: A.task ?? null, gitCommit: A['git-commit'] ?? null,
      }), actor.name));
    } else if (sub === 'end') {
      const flags = onlyFlags(['batch', 'status', 'evidence', 'reason'], 'file end');
      if (flags) { out(flags); break; }
      const batch = stringArg('batch');
      const status = stringArg('status');
      const evidence = stringArg('evidence', { optional: true });
      if (!batch.ok || !status.ok || !evidence.ok) { out(!batch.ok ? batch : !status.ok ? status : evidence); break; }
      const actor = cliActor(true);
      if (!actor.ok) { out(actor); break; }
      const owned = ownCliBatch(actor, batch.value);
      if (!owned.ok) { out(owned); break; }
      out(await runGated('link_file_end', { batchId: batch.value, status: status.value }, () => endBatch({
        batchId: batch.value, status: status.value, evidenceRef: evidence.value ?? null, reason: A.reason ?? null,
      }), actor.name));
    } else if (sub === 'query') {
      const flags = onlyFlags(['batch', 'action', 'event', 'after', 'limit'], 'file query');
      if (flags) { out(flags); break; }
      const after = integerArg('after', { optional: true });
      const limit = integerArg('limit', { optional: true, min: 1, max: 10000 });
      if (!after.ok || !limit.ok) { out(!after.ok ? after : limit); break; }
      out(readEvents({ batchId: A.batch, action: A.action, eventId: A.event, afterSeq: after.value, limit: limit.value }));
    } else out(badInput(`unknown file subcommand: ${sub || '(none)'}`, 'link file begin|record|end|query'));
    break;
  }
  case 'project': {
    const sub = A._[1];
    if (sub === 'create') {
      const actor = cliActor();
      if (!actor.ok) { out(actor); break; }
      out(await runGated('link_project_create', { name: A.name, git: A.git ?? null }, () => createProjectEntry({ name: A.name, gitPath: A.git === undefined ? null : A.git, who: actor.name }), actor.name));
    } else if (sub === 'list') out(await runGated('link_project_list', {}, () => listProjectsFromTree()));
    else out({ ok: false, error: { code: 'BAD_INPUT', message: `unknown project subcommand: ${sub || '(none)'}`, next: 'link project create --name <名> [--git <路径>] | link project list' } });
    break;
  }
  case 'iteration': {
    const sub = A._[1];
    if (sub === 'add') {
      const actor = cliActor();
      if (!actor.ok) { out(actor); break; }
      out(await runGated('link_iteration_add', { project: A.project, title: A.title }, () => addIterationEntry({ project: A.project, title: A.title, who: actor.name }), actor.name));
    } else out({ ok: false, error: { code: 'BAD_INPUT', message: `unknown iteration subcommand: ${sub || '(none)'}`, next: 'link iteration add --project <id|名> --title <轮次名>' } });
    break;
  }
  case 'task': {
    const sub = A._[1];
    if (sub === 'add') {
      // 要求会话：任务的派单会话要记下来，回执才有明确投递对象（多会话实例否则 AMBIGUOUS）。
      const actor = cliActor(true);
      if (!actor.ok) { out(actor); break; }
      const rent = parseRetentionArg(A.retention);
      if (!rent.ok) out(rent);
      else out(await runGated(
        'link_task_add',
        { project: A.project, title: A.title, iteration: A.iteration ?? null, to: A.to ?? null, artifact: A.artifact ?? null, owner: A.owner ?? null, evidenceRef: A.evidence ?? null, retention: rent.value ?? null },
        () => addTaskEntry({ project: A.project, title: A.title, iteration: A.iteration, assignee: A.to === undefined ? null : A.to, createdBy: actor.name, creatorSessionId: actor.sessionId ?? null, artifact: A.artifact, who: actor.name, owner: A.owner ?? null, evidenceRef: A.evidence ?? null, retention: rent.value ?? null }),
        actor.name,
      ));
    } else if (sub === 'update') {
      const actor = cliActor();
      if (!actor.ok) { out(actor); break; }
      const rent = parseRetentionArg(A.retention);
      if (!rent.ok) out(rent);
      else out(await withTaskReceipt(await runGated(
        'link_task_update',
        { project: A.project, task: A.task || A.id, status: A.status, artifact: A.artifact ?? null, owner: A.owner ?? null, evidenceRef: A.evidence ?? null, retention: rent.value ?? null },
        () => updateTaskEntry({ project: A.project, task: A.task || A.id, status: A.status, artifact: A.artifact, updatedBy: actor.name, who: actor.name, owner: A.owner, evidenceRef: A.evidence, retention: rent.value, note: A.note }),
        actor.name,
      ), actor.name));
    } else if (sub === 'list') out(await runGated('link_task_list', { project: A.project, status: A.status ?? null }, () => listTasksFromTree({ project: A.project, status: A.status })));
    else out({ ok: false, error: { code: 'BAD_INPUT', message: `unknown task subcommand: ${sub || '(none)'}`, next: 'link task add --project <id|名> --title <文本> [--iteration <轮次>] [--artifact <路径>] [--to <实例>] [--owner <人>] [--evidence <引用>] [--retention <JSON对象>] | link task update --project <id|名> --task <节点id> [--status <状态>] [--artifact <路径>] [--owner <人>] [--evidence <引用>] [--retention <JSON对象>] | link task list --project <id|名> [--status <状态>]' } });
    break;
  }
  case 'milestone': {
    const sub = A._[1];
    if (sub === 'set') {
      if (!A.file) { out({ ok: false, error: { code: 'BAD_INPUT', message: 'missing --file', next: 'link milestone set --file <payload.json>' } }); break; }
      const fp = path.resolve(String(A.file));
      let payload;
      try { payload = JSON.parse(fs.readFileSync(fp, 'utf8')); }
      catch (e) { out({ ok: false, error: { code: 'BAD_INPUT', message: `读不动 ${fp}：${String((e && e.message) || e).slice(0, 160)}`, next: '确认文件是合法 JSON' } }); break; }
      out(await runGated('link_milestone_set', { file: fp }, () => applyHumanUpdate(payload, { who: A.by || A.sender || process.env.AGENT_LINK_INSTANCE_NAME || null })));
    } else if (sub === 'list') {
      const r = readHumanTree();
      const q = String(A.project || '').trim().toLowerCase();
      const projects = q ? (r.projects || []).filter((p) => (`${p.id || ''} ${p.title}`).toLowerCase().includes(q)) : (r.projects || []);
      out({ ok: r.ok, available: r.available, path: r.path, updatedAt: r.updatedAt, projects });
    } else {
      out({ ok: false, error: { code: 'BAD_INPUT', message: `unknown milestone subcommand: ${sub || '(none)'}`, next: 'link milestone set --file <payload.json> | link milestone list [--project <id|名>]' } });
    }
    break;
  }
  case 'ownership': {
    const sub = A._[1];
    const allowed = ['content-repo', 'registry', 'handover-dir', 'manifest', 'node-id', 'note', 'dry-run', 'apply', 'confirm', 'dry-run-id'];
    const flags = onlyFlags(allowed, `ownership ${sub || ''}`);
    if (flags) { out(flags); break; }
    if (sub !== 'plan' && sub !== 'apply') {
      out(badInput(`unknown ownership subcommand: ${sub || '(none)'}`, 'link ownership plan --content-repo <目录> | link ownership apply --content-repo <目录> --apply --confirm true --dry-run-id <id>'));
      break;
    }
    const contentRepo = stringArg('content-repo');
    if (!contentRepo.ok) { out(contentRepo); break; }
    if (sub === 'plan' && A.apply !== undefined) { out(badInput('plan 不接受 --apply', 'link ownership plan 默认就是 dry-run')); break; }
    if (sub === 'apply' && A.apply !== true) { out(badInput('apply 必须显式给出 --apply', 'link ownership apply --apply --confirm true --dry-run-id <id>')); break; }
    if (sub === 'apply' && A.confirm !== 'true') { out(badInput('apply 必须显式给出 --confirm true', 'link ownership apply --apply --confirm true --dry-run-id <id>')); break; }
    const dryRunId = stringArg('dry-run-id', { optional: sub === 'plan' });
    if (!dryRunId.ok) { out(dryRunId); break; }
    if (sub === 'apply' && !dryRunId.value) { out(badInput('apply 必须给出 --dry-run-id', '从 ownership plan 报告取得 dryRunId')); break; }
    const actor = cliActor();
    if (!actor.ok) { out({ ok: false, error: actor.error && actor.error.error ? actor.error.error : actor.error }); break; }
    const handoverDir = A['handover-dir'] === undefined ? path.join(HOME, 'handover', 'ownership-migration') : A['handover-dir'];
    if (typeof handoverDir !== 'string' || !handoverDir.trim()) { out(badInput('--handover-dir 需要非空路径', 'link ownership plan --content-repo <目录> --handover-dir <目录>')); break; }
    const args = {
      contentRepo: contentRepo.value,
      handoverDir,
      manifestPaths: Array.isArray(A.manifest) ? A.manifest : [],
      nodeIds: Array.isArray(A['node-id']) ? A['node-id'] : [],
      note: A.note === undefined ? null : String(A.note),
      apply: sub === 'apply',
      confirm: sub === 'apply',
      dryRunId: sub === 'apply' ? dryRunId.value : null,
    };
    const { runOwnershipMigration } = await import('./tools/migrate-ownership.mjs');
    out(await runGated(sub === 'apply' ? 'link_ownership_apply' : 'link_ownership_plan', args, () => runOwnershipMigration({
      treeHome: process.env.AGENT_LINK_TREE_HOME || path.join(HOME, 'project-tree'),
      registryPath: A.registry,
      ...args,
      who: actor.name,
    }), actor.name));
    break;
  }
  case 'init': {
    out(await runGated('link.init', {}, async () => {
      const dirs = [HOME, path.join(HOME, 'projects'), path.join(HOME, 'log')];
      for (const d of dirs) fs.mkdirSync(d, { recursive: true });
      const cfgDest = path.join(HOME, 'bridge-config.json');
      let cfgCopied = false;
      if (!fs.existsSync(cfgDest)) {
        const legacy = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'reverse-20261101', 'bridge-config.json');
        if (fs.existsSync(legacy)) { fs.copyFileSync(legacy, cfgDest); cfgCopied = true; }
      }
      return { ok: true, home: HOME, dirs, configExists: fs.existsSync(cfgDest), configCopied: cfgCopied, next: fs.existsSync(cfgDest) ? 'link list 验证实例；node mesh.mjs 启动状态机；node panel/server.mjs 启动面板' : '设置 AGENT_LINK_CONFIG 或把 bridge-config.json 放到 ' + cfgDest };
    }));
    break;
  }
  case 'panel': {
    const g = await runGated('link.panel', {}, async () => ({ ok: true, action: 'spawn-panel' }));
    if (!g.ok) { out(g); break; }
    const { spawn } = await import('node:child_process');
    const panelPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'panel', 'server.mjs');
    const child = spawn(process.execPath, [panelPath], { stdio: 'inherit', env: { ...process.env, AGENT_LINK_HOME: HOME } });
    child.on('exit', (code) => { process.exitCode = code || 0; });
    break;
  }
  default:
    process.stdout.write([
      'link init                         初始化 ~/.agent-link/ 目录结构',
      'link panel                        启动数据内核（http://127.0.0.1:18890/kernel；主界面在 client 8780）',
      'link list [--no-probe]              实例与路由证据；pushable 只在探测证实通道可送达时为真，CLI 在位不等于已登录',
      'link status                       读事件驱动状态（不触发探测）',
      'link health --to <instance>',
      'link send --to <instance> [--to-session <id>] --text <body> [--mode queue|steer|interrupt] [--conversation <会话标题>] [--wake]',
      '                                  带 --conversation 时只走 CDP 定向投递，失败不排队/不换通道（--no-fallback 语义相同）；缺值报 BAD_INPUT',
      '                                  --wake 置 meta.mustWake=true：信箱兜底时收端 waker 硬唤醒一次，不受冷却与回执分类压制',
      'link send --to <instance> [--to-session <id>] --text <body> --wait [秒] [--reply-name <自己>] [--reply-session <自己的会话>] [--no-wake]',
      '                                  发完信就在这个终端/后台任务里等自己的回信：先读自己信箱发送前的 maxSeq 当基线 → durable 写信箱 → 只等 from=--to 且 seq>基线的新消息；',
      '                                  --session 只是 --to-session 的旧别名，不当自己的回信会话；--reply-name/--reply-session 缺省取 AGENT_LINK_INSTANCE_NAME/AGENT_LINK_SESSION_ID；身份定不下来在发信前报 BAD_INPUT；',
      '                                  无关来信不提前结束等待、不当回执返回（也不推进读游标）；超时 error.code=WAIT_TIMEOUT、退出码非零；--wait 不带值＝120 秒，上限 600 秒（>120 秒分段续等）；--no-wake 不写 meta.mustWake 也不发定向提醒；',
      '                                  默认 best-effort 定向提醒一次（短提醒，不含原正文）；wake.ok=false 只表示没叫醒，信仍在对方信箱，等待继续（可能 WAIT_TIMEOUT）',
      'link mail --from <自己> --to <对方> [--to-session <会话id>] [--from-session <会话id>] [--tag <TAG>] [--wake] --text <正文> [--msg-id <ID>]   只投 Agent Link 信箱（不碰桥/房间）；带 --to-session 投对方会话信箱（实例多会话时必带，否则 AMBIGUOUS_RECIPIENT）；--tag 写 meta.tag（发端声明意图，不从正文猜）；--wake 同时写 meta.mustWake=true（与 --tag 合并，不互相顶掉）；anonymous/缺省 from 拒收；重试同一条带同一个 --msg-id 会去重，语义载荷(正文/发件人/会话/meta/scope)对不上复用旧 ID 报 MSGID_CONFLICT',
      'link inbox --name <自己> [--session <会话id>] [--since N] [--wait 秒] [--auto-ack|--ack-on-read]   读 Agent Link 收件箱；带 --session 读该会话信箱与游标（A 的游标不推进 B，新会话不继承旧游标；单会话且会话信箱还没建立时回退读旧实例级信箱）；--wait 事件驱动等新消息（--since 报得比信箱还新时，等待基线只在开头夹一次顶，之后到的新消息不会被吞）；真取到正文才推进持久读游标（observed，返回 readCursorPersisted/readCursorLedgerState/readCursorAnomaly），空页与超时不写游标，不等于 ack',
      '    --auto-ack 读完自动发读收回执（ack 到本页最大 seq；空页/超时不 ack；--ack-on-read 同义；带 --session 只推进该会话）；读收回执≠任务完成，任务完成仍由执行方显式回执',
      'link ack --name <自己> --up-to <seq> [--session <会话id>]   显式确认收到；带 --session 只推进该会话 ack 游标；返回盘上真实已持久游标（超 maxSeq 标 clamped，写失败返回 ok=false；游标比信箱还新＝readCursorAnomaly/acked:false，不记 observed/ack），不等于任务完成',
      'link activity list [--node id] [--thread id] [--since N]   读节点活动台账',
      'link activity post --thread <id> --text <回执> [--node id] [--status ok]   写回执/状态',
      '                                  发往 workbuddy 默认加 [COORD] 前缀（--no-coord 关闭）；单播，非广播',
      'link interrupt --to <instance> [--session <id>]',
      'link report --name <instance> [--kind local-app] [--port <n>] [--session <id>]',
      'link project create --name <名> [--git <已存在目录>]',
      'link project list',
      'link iteration add --project <id|名> --title <轮次名>',
      'link task add --project <id|名> --title <文本> [--iteration <轮次>] [--artifact <路径>] [--to <实例>] [--owner <已注册实例>] [--evidence <引用>] [--retention <JSON>] [--by <sender>]',
      'link task update --project <id|名> --task <节点id> [--status pending|running|blocked|done] [--artifact <路径>] [--owner <已注册实例>] [--evidence <引用>] [--retention <JSON>]',
      'link task list --project <id|名> [--status <状态>]',
      'link ownership plan --content-repo <目录> [--manifest <imported.jsonl>]... [--node-id <id>]... [--handover-dir <目录>] [--note <说明>]   默认 dry-run；零写 entries/tree，只追加证据',
      'link ownership apply --content-repo <目录> --apply --confirm true --dry-run-id <id> [--handover-dir <目录>] [--approval <approvalId>]   校验同一 dry-run 证据后执行；L5 需审批',
      'link milestone set --file <payload.json>   写人读技术节点（TREE_HOME/human-tree.json）',
      'link milestone list [--project <id|名>]',
      '',
      '项目/任务写活树：TREE_HOME/entries.jsonl（append-only）→ 重建 tree.json+README → TREE_HOME git 提交一次。',
      '',
    ].join('\n'));
}
