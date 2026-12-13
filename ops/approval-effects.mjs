// approval-effects.mjs —— 人工批准/拒绝后的持久事件。
// 审批状态只改 approvals.json 不会唤醒任何会话；这里把决定写成一条真正的信箱消息，
// mail-waker / wb-notify 会像处理普通新消息一样去叫醒目标。消息带 stable msgId，重放不重复。
import fs from 'node:fs';
import path from 'node:path';
import { deliver } from '#delivery/mailbox.mjs';
import { badName } from '#core/registry.mjs';
import { send as bridgeSend, loadConfig } from '../adapters/qoder-bridge.mjs';
import { listApprovals, treeHome } from '#protocol/action-tier.mjs';
import { effectByApproval, enqueueApprovedEffect } from './effects.mjs';

function notificationsPath(home = treeHome()) {
  return path.join(home, 'approval-notifications.jsonl');
}

function readNotified(home) {
  const out = new Set();
  try {
    for (const line of fs.readFileSync(notificationsPath(home), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); if (j.approvalId) out.add(`${j.approvalId}:${j.status}`); } catch { /* skip */ }
    }
  } catch { /* none */ }
  return out;
}

function targetFor(a) {
  if (a && a.replyTo) return String(a.replyTo).trim();
  if (a && a.target) return String(a.target).trim();
  const s = String((a && a.summary) || '');
  const m = /(?:name|instance|to)=([^\s·]+)/.exec(s);
  return m ? m[1] : null;
}

export async function notifyApprovalDecision(a, { home = treeHome() } = {}) {
  if (!a || !a.approvalId) return { ok: false, skipped: 'no-approval' };
  if (!['approved', 'rejected'].includes(a.status)) return { ok: true, skipped: 'not-decided' };
  const key = `${a.approvalId}:${a.status}`;
  if (readNotified(home).has(key)) return { ok: true, skipped: 'already-notified', approvalId: a.approvalId };
  const to = targetFor(a);
  if (!to || badName(to)) return { ok: false, skipped: 'no-valid-target', approvalId: a.approvalId, target: to || null };

  const msgId = `approval-${a.approvalId}-${a.status}`;
  // Compact, agent-facing. Details live in approvals.json; the target already
  // knows the original args and only needs the approvalId + verdict.
  const text = `[AL] approval ${a.approvalId} ${a.status}; verb=${a.verb || '?'}${a.status === 'approved' ? '; retry with same approvalId' : '; do not retry'}`;

  let via = 'mailbox';
  let r = null;
  try {
    const cfg = loadConfig();
    const inst = cfg && cfg.instances && cfg.instances[to];
    if (inst && inst.kind !== 'room-only' && inst.port != null) {
      const br = await bridgeSend(to, { text, mode: 'queue', requestId: msgId }, { config: cfg });
      if (br && br.ok) { via = 'bridge'; r = br; }
    }
  } catch { /* fall back to mailbox */ }

  if (via === 'mailbox') {
    try {
      r = await deliver({ from: 'approval-bot', to, text, scope: 'agent', msgId, meta: { kind: 'approval', notifyOnce: true } });
    } catch (e) {
      return { ok: false, error: { code: 'DELIVER_FAILED', message: String((e && e.message) || e).slice(0, 200) }, approvalId: a.approvalId, target: to };
    }
    if (!r.ok) return { ...r, approvalId: a.approvalId, target: to };
  }
  try {
    fs.mkdirSync(path.dirname(notificationsPath(home)), { recursive: true });
    fs.appendFileSync(notificationsPath(home), JSON.stringify({
      at: new Date().toISOString(), approvalId: a.approvalId, status: a.status, verb: a.verb || null,
      target: to, msgId, via, seq: r && r.message && r.message.seq || null,
    }) + '\n');
  } catch { /* 通知已发出；日志失败不阻断 */ }
  return { ok: true, approvalId: a.approvalId, target: to, msgId, via, seq: r && r.message && r.message.seq || null };
}

/**
 * 面板启动时补发“已批准/已拒绝但还没投递”的事件。
 * 典型场景：批准动作来自一次性 CLI，CLI 已经退出，不会自己回来重试。
 */
export async function notifyDecidedUnnotified({ home = treeHome() } = {}) {
  const r = await listApprovals({ pendingOnly: false, home });
  if (!r.ok) return { ok: false, error: r.error, results: [] };
  const done = readNotified(home);
  const results = [];
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const a of r.approvals || []) {
    if (!['approved', 'rejected'].includes(a.status)) continue;
    if (!done.has(`${a.approvalId}:${a.status}`)) results.push(await notifyApprovalDecision(a, { home }));
    // 批准已落盘、但进程在 enqueue 前退出：面板重启时把 24h 内缺失的 effect 补上。
    if (a.status === 'approved' && a.mode && Date.parse(a.approvedAt || '') >= cutoff && !effectByApproval({ approvalId: a.approvalId })) {
      try { results.push({ effect: await enqueueApprovedEffect(a) }); }
      catch (e) { results.push({ effect: { ok: false, error: { code: 'EFFECT_ENQUEUE_FAILED', message: String((e && e.message) || e).slice(0, 200) } } }); }
    }
  }
  return { ok: true, results };
}