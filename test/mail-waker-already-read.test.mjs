// M：bridgeSend 前的 already-read 复核。全程注入 mailbox/cursor/ack/bridge，不触真实时间/网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AGENT_LINK_JEV_GATE = '0';
delete process.env.AGENT_LINK_MAIL_WAKER_DRY_RUN;
const { processSurface } = await import('#delivery/mail-waker.mjs');

function useHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-waker-ar-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return home;
}

function rec(seq) {
  return { seq, from: 'sender', to: 'peer-a', text: `m-${seq}`, at: '2026-01-01T00:00:00Z', meta: null, scope: 'agent' };
}

function makeDeps({ initial, fresh = initial, cursors = [0], acks = [0] } = {}) {
  let reads = 0;
  let curN = 0;
  let ackN = 0;
  let bridges = 0;
  const ledger = [];
  const at = (arr, i) => arr[Math.min(i, arr.length - 1)];
  return {
    ledger,
    counts: () => ({ reads, curN, ackN, bridges }),
    deps: {
      readMailboxFile: () => {
        reads += 1;
        const records = reads === 1 ? initial : fresh;
        return { ok: true, maxSeq: Math.max(0, ...records.map((m) => m.seq)), records };
      },
      readCursor: () => { const v = at(cursors, curN); curN += 1; return v; },
      readAckCursor: () => { const v = at(acks, ackN); ackN += 1; return v; },
      peerState: () => ({ seededUpTo: 0, observedUpTo: 0, attempts: 0, acceptedAttempts: 0, lastWakeAt: 0, stalled: false }),
      ledgerAppend: (e) => { ledger.push(e); },
      bridgeSend: async () => { bridges += 1; return { ok: true, delivered: true, via: 'test' }; },
    },
  };
}

function surface() {
  return { peer: 'peer-a', base: 'peer-a', sessionId: null, wakeTarget: null, file: 'C:/virtual/peer-a.jsonl' };
}

function audited(home) {
  try {
    return fs.readFileSync(path.join(home, 'log', 'mail-waker-audit.jsonl'), 'utf8')
      .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

const ctx = { now: Date.parse('2026-01-01T00:00:10Z'), trigger: 'test', approvalIds: new Set(), instance: null };

test('调度后、发送前 read cursor 前进覆盖本批 → skip：无 bridgeSend、无 woke', async (t) => {
  const home = useHome(t);
  const d = makeDeps({ initial: [rec(1)], fresh: [rec(1)], cursors: [0, 1], acks: [0] });
  const r = await processSurface(surface(), { ...ctx, deps: d.deps });
  assert.equal(r, null);
  assert.equal(d.counts().bridges, 0, '不得调用 bridgeSend');
  assert.equal(d.ledger.some((e) => e.evt === 'woke'), false, '不得写 woke');
  const a = audited(home).find((e) => e.action === 'already-read');
  assert.ok(a, '要记 already-read 审计');
  assert.equal(a.peer, 'peer-a');
  assert.equal(a.base, 'peer-a');
  assert.equal(a.throughSeq, 1);
  assert.equal(a.cursor, 1);
  assert.equal(a.trigger, 'test');
});

test('调度后、发送前 ack 前进覆盖本批 → 同样 skip', async (t) => {
  const home = useHome(t);
  const d = makeDeps({ initial: [rec(1)], fresh: [rec(1)], cursors: [0, 0], acks: [1] });
  const r = await processSurface(surface(), { ...ctx, deps: d.deps });
  assert.equal(r, null);
  assert.equal(d.counts().bridges, 0, 'ack 已覆盖，不得唤醒');
  assert.equal(d.ledger.some((e) => e.evt === 'woke'), false);
  const a = audited(home).find((e) => e.action === 'already-read');
  assert.ok(a);
  assert.equal(a.ackCursor, 1);
  assert.equal(a.cursor, 0);
});

test('发送前仍有新消息（新 seq）→ 照常唤醒', async (t) => {
  const home = useHome(t);
  const d = makeDeps({ initial: [rec(1)], fresh: [rec(1), rec(2)], cursors: [0, 0], acks: [0] });
  const r = await processSurface(surface(), { ...ctx, deps: d.deps });
  assert.equal(typeof r, 'number', '应返回下一次重试时间');
  assert.equal(d.counts().bridges, 1, '有未读就必须唤醒');
  assert.equal(d.ledger.some((e) => e.evt === 'woke'), true);
  assert.equal(audited(home).some((e) => e.action === 'already-read'), false);
});

test('发送前状态无变化 → 维持现有唤醒逻辑', async (t) => {
  const home = useHome(t);
  const d = makeDeps({ initial: [rec(1)], fresh: [rec(1)], cursors: [0, 0], acks: [0] });
  const r = await processSurface(surface(), { ...ctx, deps: d.deps });
  assert.equal(typeof r, 'number');
  assert.equal(d.counts().bridges, 1);
  const woke = d.ledger.find((e) => e.evt === 'woke');
  assert.ok(woke);
  assert.equal(woke.throughSeq, 1);
  assert.equal(woke.attemptNo, 1);
  assert.equal(audited(home).some((e) => e.action === 'already-read'), false);
});