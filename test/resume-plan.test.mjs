// resume-plan 隔离测：假 home / 假桥（可注入 sender + 假 HTTP 端口）；不重启任何 App。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  armPlan, tickPlan, doneStep, donePlan, disarmPlan, readPlan, planPath,
  planSummary, verifyStep,
} from '#ops/resume-plan.mjs';
import { send as bridgeSend, health as bridgeHealth } from '../adapters/qoder-bridge.mjs';

const T0 = Date.parse('2026-11-14T00:00:00Z');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'resume-plan-')); }
function cfg(instances) { return { instances }; }
const CFG = cfg({
  'fake-a': { kind: 'local-app', port: 65011, managementSession: 'sess-a' },
  'fake-b': { kind: 'local-app', port: 65012, managementSession: 'sess-b' },
  'fake-c': { kind: 'local-app', port: 65013, managementSession: 'sess-c' },
  coord: { kind: 'local-app', port: 65010, managementSession: 'sess-coord' },
});
function fakeSender(calls, ok = true) {
  return async (instance, args) => {
    calls.push({ instance, args });
    return ok ? { ok: true, via: 'fake', delivered: true } : { ok: false, error: { code: 'NO_CHANNEL', message: 'fake down' } };
  };
}
const healthOk = async () => ({ ok: true });

function basePlan(overrides = {}) {
  return {
    planId: 'rp-test',
    goal: '重启后按步骤继续，不无限等',
    mainAxis: { instance: 'coord', sessionId: 'sess-coord' },
    steps: [
      { id: 's1', title: '第一步', owner: { instance: 'fake-a', sessionId: 'sess-a' }, dependsOn: [], doneWhen: { kind: 'manual' } },
    ],
    wakePolicy: { maxPerPeer: 3, backoffMs: 1000, deadlineMs: 2 * 60 * 60 * 1000, stepTimeoutMs: 30 * 60 * 1000, minIntervalMs: 0 },
    ...overrides,
  };
}

test('step 图：环检测/缺 owner/缺 doneWhen 在 arm 前拒绝', async () => {
  const home = mkTmp();
  const cycle = basePlan({
    steps: [
      { id: 'a', title: 'A', owner: { instance: 'fake-a' }, dependsOn: ['b'], doneWhen: { kind: 'manual' } },
      { id: 'b', title: 'B', owner: { instance: 'fake-b' }, dependsOn: ['a'], doneWhen: { kind: 'manual' } },
    ],
  });
  await assert.rejects(() => armPlan({ home, input: cycle, config: CFG, now: T0 }), /有环/);
  await assert.rejects(() => armPlan({ home, input: basePlan({ steps: [{ id: 'x', title: 'X', owner: { instance: 'nope' }, doneWhen: { kind: 'manual' } }] }), config: CFG, now: T0 }), /实例不存在/);
  await assert.rejects(() => armPlan({ home, input: basePlan({ steps: [{ id: 'x', title: 'X', owner: { instance: 'fake-a' } }] }), config: CFG, now: T0 }), /doneWhen/);
  await assert.rejects(() => armPlan({ home, input: basePlan({ wakePolicy: { deadlineMs: 25 * 60 * 60 * 1000 } }), config: CFG, now: T0 }), /24h/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('依赖推进：只唤醒可执行步，done 后解锁下一步；全部 done 即停', async () => {
  const home = mkTmp();
  const artifact = path.join(home, 'out', 'step1.txt');
  const calls = [];
  const plan = basePlan({
    steps: [
      { id: 's1', title: '产出文件', owner: { instance: 'fake-a' }, dependsOn: [], doneWhen: { kind: 'artifact', path: artifact, minBytes: 3 } },
      { id: 's2', title: '验收', owner: { instance: 'fake-b' }, dependsOn: ['s1'], doneWhen: { kind: 'manual' } },
      { id: 's3', title: '收口', owner: { instance: 'fake-c' }, dependsOn: ['s2'], doneWhen: { kind: 'manual' } },
    ],
  });
  await armPlan({ home, input: plan, config: CFG, now: T0 });
  try {
    let r = await tickPlan({ home, now: T0, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.action, 'woke');
    assert.deepEqual(calls.map((c) => c.instance), ['fake-a']);
    assert.match(calls[0].args.text, /\[RESUME\]/);
    assert.match(calls[0].args.text, /link_wait/);
    assert.match(calls[0].args.text, /done --step s1/);
    assert.equal(calls[0].args.mode, 'queue');

    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, 'ok!');
    r = await tickPlan({ home, now: T0 + 100, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.ok(['woke', 'verified'].includes(r.action), r.action);
    assert.equal(readPlan(home).steps[0].state, 'done');
    assert.deepEqual(calls.map((c) => c.instance), ['fake-a', 'fake-b']);

    await doneStep({ home, step: 's2', evidence: '人工验收通过', now: T0 + 200 });
    r = await tickPlan({ home, now: T0 + 300, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.action, 'woke');
    assert.deepEqual(calls.map((c) => c.instance), ['fake-a', 'fake-b', 'fake-c']);

    await doneStep({ home, step: 's3', now: T0 + 400 });
    const before = calls.length;
    r = await tickPlan({ home, now: T0 + 500, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.status, 'done');
    assert.equal(r.action, 'inactive');
    assert.equal(calls.length, before, '计划 done 后不得再唤醒');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('status 验收：信箱里出现 token 回执 → 自动 done', async () => {
  const home = mkTmp();
  const calls = [];
  const plan = basePlan({
    steps: [{ id: 's1', title: '回执', owner: { instance: 'fake-a' }, doneWhen: { kind: 'status', token: 'DONE-TOKEN-1', mailbox: 'coord' } }],
  });
  await armPlan({ home, input: plan, config: CFG, now: T0 });
  try {
    await tickPlan({ home, now: T0, sendFn: fakeSender(calls), healthFn: healthOk });
    fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
    fs.appendFileSync(path.join(home, 'mailbox', 'coord.jsonl'), JSON.stringify({ from: 'fake-a', to: 'coord', text: 'done DONE-TOKEN-1', at: new Date(T0 + 100).toISOString() }) + '\n');
    const r = await tickPlan({ home, now: T0 + 200, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.status, 'done');
    assert.equal(readPlan(home).steps[0].doneBy, 'auto');
    assert.equal(calls.length, 1, '验收通过后不再补唤醒');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('ack 验收：读游标前进不算，显式 ack 才算', async () => {
  const home = mkTmp();
  const calls = [];
  const plan = basePlan({ steps: [{ id: 's1', title: '确认', owner: { instance: 'fake-a' }, doneWhen: { kind: 'ack', instance: 'fake-a' } }] });
  await armPlan({ home, input: plan, config: CFG, now: T0 });
  try {
    await tickPlan({ home, now: T0, sendFn: fakeSender(calls), healthFn: healthOk });
    fs.mkdirSync(path.join(home, 'run'), { recursive: true });
    fs.writeFileSync(path.join(home, 'run', 'inbox-cursor-fake-a.json'), JSON.stringify({ name: 'fake-a', cursor: 3 }) + '\n');
    let r = await tickPlan({ home, now: T0 + 100, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.notEqual(r.status, 'done', '只读不能完成 ack 步骤');
    fs.writeFileSync(path.join(home, 'run', 'inbox-ack-fake-a.json'), JSON.stringify({ name: 'fake-a', kind: 'ack', cursor: 3 }) + '\n');
    r = await tickPlan({ home, now: T0 + 200, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.status, 'done');
    assert.equal(readPlan(home).steps[0].state, 'done');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('去重/退避：同一 wake# 不重发；3 次超限 → stalled，停止唤醒', async () => {
  const home = mkTmp();
  const calls = [];
  const plan = basePlan({ wakePolicy: { maxPerPeer: 3, backoffMs: 1000, deadlineMs: 2 * 60 * 60 * 1000, stepTimeoutMs: 30 * 60 * 1000, minIntervalMs: 0 } });
  await armPlan({ home, input: plan, config: CFG, now: T0 });
  try {
    await tickPlan({ home, now: T0, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(calls.length, 1);
    await tickPlan({ home, now: T0 + 100, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(calls.length, 1, '退避未到不重发');
    await tickPlan({ home, now: T0 + 1000, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(calls.length, 2);
    await tickPlan({ home, now: T0 + 3000, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(calls.length, 3);
    const r = await tickPlan({ home, now: T0 + 3001, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.status, 'stalled');
    assert.match(r.reason, /step_max_wakes/);
    const n = calls.length;
    await tickPlan({ home, now: T0 + 9999, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(calls.length, n, 'stalled 后不再唤醒');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('保险丝：单步 no-progress 超时 → stalled；全局 deadline → stalled', async () => {
  const home = mkTmp();
  const calls = [];
  const plan = basePlan({ wakePolicy: { maxPerPeer: 3, backoffMs: 1000, deadlineMs: 10000, stepTimeoutMs: 1000, minIntervalMs: 0 } });
  await armPlan({ home, input: plan, config: CFG, now: T0 });
  try {
    await tickPlan({ home, now: T0, sendFn: fakeSender(calls), healthFn: healthOk });
    const r = await tickPlan({ home, now: T0 + 2000, sendFn: fakeSender(calls), healthFn: healthOk });
    assert.equal(r.status, 'stalled');
    assert.match(r.reason, /step_timeout/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const home2 = mkTmp();
  await armPlan({ home: home2, input: basePlan({ wakePolicy: { maxPerPeer: 3, backoffMs: 1000, deadlineMs: 1000, stepTimeoutMs: 1000, minIntervalMs: 0 } }), config: CFG, now: T0 });
  try {
    const r = await tickPlan({ home: home2, now: T0 + 2000, sendFn: fakeSender([]), healthFn: healthOk });
    assert.equal(r.status, 'stalled');
    assert.equal(r.reason, 'deadline');
  } finally {
    fs.rmSync(home2, { recursive: true, force: true });
  }
});

test('arm 已有活跃计划需 --force；disarm/done 收口', async () => {
  const home = mkTmp();
  await armPlan({ home, input: basePlan(), config: CFG, now: T0 });
  await assert.rejects(() => armPlan({ home, input: basePlan({ planId: 'rp-2' }), config: CFG, now: T0 + 1 }), /已有未结束计划/);
  const forced = await armPlan({ home, input: basePlan({ planId: 'rp-2' }), config: CFG, now: T0 + 2, force: true });
  assert.equal(forced.plan.planId, 'rp-2');
  await disarmPlan({ home, now: T0 + 3 });
  assert.equal(readPlan(home).status, 'done');
  assert.equal(readPlan(home).endReason, 'disarmed');
  fs.rmSync(home, { recursive: true, force: true });
});

test('假 HTTP 桥（假端口 + 假 home）：adapter 真发 POST /inject，指针含 plan/step/link_wait', async () => {
  const home = mkTmp();
  const received = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, plugin: 'local.session-bridge' })); return; }
    if (req.url === '/inject') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        received.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, steps: ['continued'] }));
      });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const peersPath = path.join(home, 'peers.json');
  fs.writeFileSync(peersPath, JSON.stringify([{ label: 'k', keyHex: '00'.repeat(32) }]));
  const config = { peersPath, instances: { 'fake-a': { kind: 'local-app', port, managementSession: 'sess-a', keyLabel: 'k', peerLabel: 'p' } } };
  try {
    await armPlan({ home, input: basePlan({ mainAxis: { instance: 'fake-a' }, steps: [{ id: 's1', title: '第一步', owner: { instance: 'fake-a', sessionId: 'sess-a' }, doneWhen: { kind: 'manual' } }] }), config, now: T0 });
    const r = await tickPlan({ home, config, now: T0, sendFn: bridgeSend, healthFn: bridgeHealth });
    assert.equal(r.action, 'woke', JSON.stringify(r));
    assert.equal(received.length, 1);
    assert.equal(received[0].sessionId, 'sess-a');
    assert.match(received[0].prompt, /\[RESUME\] plan=/);
    assert.match(received[0].prompt, /step=s1/);
    assert.match(received[0].prompt, /link_wait/);
    assert.match(received[0].prompt, /done --step s1/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('verifyStep：artifact 的 minBytes/sha12 不满足时不判 done', () => {
  const home = mkTmp();
  const p = path.join(home, 'a.bin');
  fs.writeFileSync(p, '1234567890');
  const plan = { mainAxis: { instance: 'coord' }, steps: [] };
  const step = { doneWhen: { kind: 'artifact', path: p, minBytes: 20 }, evidence: [] };
  assert.equal(verifyStep(step, plan, { home }).done, false);
  step.doneWhen = { kind: 'artifact', path: p, minBytes: 1, sha12: '000000000000' };
  assert.equal(verifyStep(step, plan, { home }).done, false);
  fs.rmSync(home, { recursive: true, force: true });
});
test('重启观察闸：arm 后未见到重启/桥 loaded 前，守护不唤醒；见到 loaded 才推进', async () => {
  const home = mkTmp();
  const calls = [];
  await armPlan({ home, input: basePlan(), config: CFG, now: T0 });
  try {
    let r = await tickPlan({ home, now: T0 + 100, sendFn: fakeSender(calls), healthFn: healthOk, requireRestart: true, trigger: 'startup' });
    assert.equal(r.action, 'awaiting-restart');
    assert.equal(calls.length, 0);
    fs.mkdirSync(path.join(home, 'log'), { recursive: true });
    fs.appendFileSync(path.join(home, 'log', 'bridge-watch-audit.jsonl'), JSON.stringify({ at: new Date(T0 + 200).toISOString(), action: 'bridge_loaded', base: 'fake', port: 65011 }) + '\n');
    r = await tickPlan({ home, now: T0 + 300, sendFn: fakeSender(calls), healthFn: healthOk, requireRestart: true, trigger: 'watch' });
    assert.equal(r.action, 'woke');
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
