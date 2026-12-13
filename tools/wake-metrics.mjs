#!/usr/bin/env node
// wake-metrics.mjs —— 只读的唤醒成本报表。
// 回答：每 100 条消息唤醒几次、桥接受后多久被读、多少卡住、审批通知占了多少额外唤醒。
// 不写盘、不改状态；默认人读，--json 给机器读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readMailbox, readCursor, readAckCursor } from '#delivery/mailbox.mjs';
import { readEvents, peerState } from '#core/delivery-ledger.mjs';

function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function treeHome() { return path.resolve(process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(), 'project-tree')); }
function readJsonl(p) {
  try {
    return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}
function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

export function collect({ home = homeDir(), tree = treeHome() } = {}) {
  const mbDir = path.join(home, 'mailbox');
  let files = [];
  try { files = fs.readdirSync(mbDir).filter((f) => f.endsWith('.jsonl')).sort(); } catch { /* none */ }
  const peers = [];
  let messageTotal = 0;
  for (const f of files) {
    const name = f.replace(/\.jsonl$/i, '');
    const mb = readMailbox(name);
    if (!mb.ok) continue;
    messageTotal += mb.records.length;
    const st = peerState(name);
    const events = readEvents({ to: name });
    const wakes = events.filter((e) => e.evt === 'woke');
    const acceptedWakes = wakes.filter((e) => e.accepted ?? e.ok).length;
    const delivered = events.filter((e) => e.evt === 'observed' || e.evt === 'ack');
    // Earliest wake that covered a seq, paired with the first observed/ack covering it.
    const pendingWakes = [];
    const latencies = [];
    for (const e of events) {
      if (e.evt === 'woke') pendingWakes.push({ through: Number(e.throughSeq ?? e.upTo) || 0, at: Date.parse(e.at) || 0 });
      if (e.evt === 'observed' || e.evt === 'ack') {
        const upTo = Number(e.upTo) || 0;
        // Pair with the *latest* wake before this read. Pairing the earliest
        // wake inflates latency with old backlog retries and hides the real cost.
        let idx = -1;
        for (let i = pendingWakes.length - 1; i >= 0; i -= 1) {
          if (pendingWakes[i].through <= upTo) { idx = i; break; }
        }
        if (idx >= 0) {
          latencies.push((Date.parse(e.at) || 0) - pendingWakes[idx].at);
          pendingWakes.splice(0, idx + 1);
        }
      }
    }
    peers.push({
      peer: name,
      messages: mb.records.length,
      cursor: readCursor(name),
      ackCursor: readAckCursor(name),
      wakes: wakes.length,
      acceptedWakes,
      deduped: events.filter((e) => e.evt === 'deduped').length,
      observedEvents: delivered.length,
      stalled: Boolean(st.stalled),
      stalledUpTo: st.stalledUpTo || 0,
      lastWakeAt: st.lastWakeAt ? new Date(st.lastWakeAt).toISOString() : null,
      medianWakeToReadMs: median(latencies),
      wakeToReadSamples: latencies.length,
    });
  }
  const events = readEvents({ to: null });
  const notifications = readJsonl(path.join(tree, 'approval-notifications.jsonl'));
  const audit = readJsonl(path.join(home, 'log', 'mail-waker-audit.jsonl'));
  return {
    generatedAt: new Date().toISOString(),
    home,
    messages: { files: files.length, total: messageTotal },
    delivery: {
      events: events.length,
      woke: events.filter((e) => e.evt === 'woke').length,
      acceptedWakes: events.filter((e) => e.evt === 'woke' && (e.accepted ?? e.ok)).length,
      deduped: events.filter((e) => e.evt === 'deduped').length,
      observed: events.filter((e) => e.evt === 'observed' || e.evt === 'ack').length,
      stalled: events.filter((e) => e.evt === 'stalled').length,
      reopened: events.filter((e) => e.evt === 'reopened').length,
      wakesPer100Messages: messageTotal ? Math.round((events.filter((e) => e.evt === 'woke').length / messageTotal) * 10000) / 100 : null,
    },
    approvals: {
      notifications: notifications.length,
      viaBridge: notifications.filter((n) => n.via === 'bridge').length,
      viaMailbox: notifications.filter((n) => n.via === 'mailbox').length,
      viaUnknown: notifications.filter((n) => n.via !== 'bridge' && n.via !== 'mailbox').length,
      notifyOnceSatisfied: audit.filter((a) => a.action === 'notify-once-satisfied').length,
    },
    peers,
  };
}

const args = process.argv.slice(2);
const data = collect();
if (args.includes('--json')) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
} else {
  const L = [];
  L.push(`唤醒成本报表 · ${data.generatedAt}`);
  L.push(`消息 ${data.messages.total} 条 / ${data.messages.files} 个信箱`);
  L.push(`唤醒 ${data.delivery.woke} 次（桥接受 ${data.delivery.acceptedWakes}）· 每 100 条 ${data.delivery.wakesPer100Messages ?? '—'} 次`);
  L.push(`已读 ${data.delivery.observed} · 卡住 ${data.delivery.stalled} · 重开 ${data.delivery.reopened}`);
  L.push(`审批通知 ${data.approvals.notifications} 条（桥 ${data.approvals.viaBridge} / 信箱 ${data.approvals.viaMailbox} / 旧记录 ${data.approvals.viaUnknown}）· 只提醒一次命中 ${data.approvals.notifyOnceSatisfied}`);
  for (const p of data.peers) {
    const lat = p.medianWakeToReadMs == null ? '—' : `${Math.round(p.medianWakeToReadMs / 1000)}s`;
    L.push(`  ${p.peer}: ${p.messages} 条 · 唤醒 ${p.wakes}（接受 ${p.acceptedWakes}）· 读/ack ${p.cursor}/${p.ackCursor} · 唤醒→读中位 ${lat}${p.stalled ? ' · stalled' : ''}`);
  }
  process.stdout.write(L.join('\n') + '\n');
}