import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WAKER = path.join(REPO, 'delivery', 'mail-waker.mjs');
const LINK = path.join(REPO, 'link.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha12 = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 12);

const {
  gateMode, evaluateRules, decideWake, noteWake, projectOutcomeLabels, clearGateCaches,
  tagOf, classifyTag, batchBodyHash, coldStreakFromEvents, gatePaths, loadGateState,
  POLICY_VERSION, HARD_WAKE_TAGS, HARD_WAKE_SEGMENTS, isHardWakeTag,
} = await import('#ops/jev-gate.mjs');
const { sendWithFallback } = await import('#delivery/router.mjs');

const homes = [];
function tmpHome(label = 'jev-gate-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), label));
  homes.push(home);
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify({
    instances: {
      'test-self': { kind: 'local-app', port: 1, managementSession: 's1' },
      'peer-a': { kind: 'local-app', port: 2, managementSession: 's2' },
    },
  }, null, 2));
  return home;
}
function useHome(home) {
  const prev = { home: process.env.AGENT_LINK_HOME, tree: process.env.AGENT_LINK_TREE_HOME };
  process.env.AGENT_LINK_HOME = home;
  process.env.AGENT_LINK_TREE_HOME = path.join(home, 'project-tree');
  clearGateCaches();
  return () => {
    if (prev.home == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev.home;
    if (prev.tree == null) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prev.tree;
    clearGateCaches();
  };
}
function readJsonl(p) {
  try { return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)); } catch { return []; }
}

test.after(() => {
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 规则（§3.4）

test('硬规则必 wake：人/直发/硬标签/点名提问，且不受冷却与小时上限约束', () => {
  const base = { now: 1_700_000_000_000, peer: 'peer-a', base: 'peer-a', text: 'x', hourCount: 99, cap: 12, cooldown: 300_000, lastWakeAt: 1_700_000_000_000 };
  const cases = [
    ['hard:direct', { ...base, scope: 'direct' }],
    ['hard:tag:SUMMON', { ...base, scope: 'agent', tag: 'SUMMON' }],
    ['hard:tag:INSTRUCTION', { ...base, scope: 'agent', tag: 'instruction' }],
    ['hard:mention+question', { ...base, scope: 'agent', text: 'peer-a 现在能跑吗？' }],
    ['hard:human:panel', { ...base, scope: 'agent', from: 'panel' }],
  ];
  for (const [want, args] of cases) {
    const r = evaluateRules(args);
    assert.equal(r.decision, 'wake', want);
    assert.equal(r.hardRule, want);
  }
});

test('内容判别：action wake / reply park / other|untagged fail-open wake', () => {
  const common = { now: 1_700_000_000_000, peer: 'peer-a', base: 'peer-a', scope: 'agent', text: 'x' };
  assert.equal(evaluateRules({ ...common, tag: 'ORDER' }).decision, 'wake');
  assert.equal(evaluateRules({ ...common, tag: 'EXCHANGE-R2-REPLY' }).decision, 'park');
  assert.equal(evaluateRules({ ...common, tag: 'BUILD-RECEIPT' }).decision, 'park');
  assert.equal(evaluateRules({ ...common, tag: 'OBSERVE' }).decision, 'wake', 'other 必须 fail-open');
  assert.equal(evaluateRules({ ...common, tag: null }).decision, 'wake', 'untagged 必须 fail-open');
  assert.equal(classifyTag('ACK-C'), 'reply');
  assert.equal(classifyTag('C-FOLLOWUP'), 'action');
  assert.equal(classifyTag('OBSERVE'), 'other');
});

test('v1 分类：ACCEPT/CLOSE/DONE 是 action；回执类仍是 reply；硬唤醒按段匹配', () => {
  assert.equal(POLICY_VERSION, 'jev-rules-v1');
  assert.equal(classifyTag('ACCEPT-L6'), 'action');
  assert.equal(classifyTag('DONE'), 'action');
  assert.equal(classifyTag('CLOSE'), 'action');
  assert.equal(classifyTag('X-CLOSE'), 'action');
  for (const t of ['ACK-C', 'BUILD-RECEIPT', 'EXCHANGE-REPLY']) assert.equal(classifyTag(t), 'reply', t);
  for (const t of ['ACCEPT-L6', 'RESTART-DONE', 'X-CLOSE', 'SUMMON', 'PING']) assert.equal(isHardWakeTag(t), true, t);
  assert.equal(isHardWakeTag('ACK'), false);
  assert.deepEqual([...HARD_WAKE_SEGMENTS].sort(), [...HARD_WAKE_TAGS, 'ACCEPT', 'CLOSE', 'DONE'].sort());
  assert.deepEqual([...HARD_WAKE_TAGS], ['SUMMON', 'PING', 'URGENT', 'ALERT', 'ORDER', 'INSTRUCTION', 'TAKEOVER'], '精确标签名单保留兼容');
});

test('v1 硬唤醒不受冷却/小时上限/冷降级约束：ACCEPT-L6 直接 wake', () => {
  const now = 1_700_000_000_000;
  const r = evaluateRules({
    now, peer: 'peer-a', base: 'peer-a', scope: 'agent', tag: 'ACCEPT-L6', text: 'x',
    lastWakeAt: now - 1000, cooldown: 300_000, hourCount: 99, cap: 12, coldStreak: 5,
  });
  assert.equal(r.decision, 'wake');
  assert.equal(r.hardRule, 'hard:tag:ACCEPT-L6');
  assert.deepEqual(r.reasons, ['hard:tag:ACCEPT-L6']);
});

test('v1 hardSignals：非空即硬 wake，hardRule 取第一条；空数组不改变原判定', () => {
  const common = { now: 1_700_000_000_000, peer: 'peer-a', base: 'peer-a', scope: 'agent', text: 'x' };
  const r = evaluateRules({ ...common, tag: 'ACK', hardSignals: ['hard:mustWake'] });
  assert.equal(r.decision, 'wake');
  assert.equal(r.hardRule, 'hard:mustWake');
  assert.deepEqual(r.reasons, ['hard:mustWake']);
  assert.equal(evaluateRules({ ...common, tag: 'ACK', hardSignals: [] }).decision, 'park');
});

test('硬 ignore：30 分钟内同正文批次 / 自持回声', () => {
  const now = 1_700_000_000_000;
  const hash = batchBodyHash([{ text: 'same body' }]);
  const r1 = evaluateRules({ now, peer: 'peer-a', base: 'peer-a', scope: 'agent', tag: 'ACTION', text: 'same body', batchHash: hash, recentBodies: { [hash]: now - 1000 } });
  assert.equal(r1.decision, 'ignore');
  assert.deepEqual(r1.reasons, ['dup:body-30m']);
  const r2 = evaluateRules({ now, peer: 'peer-a', base: 'peer-a', scope: 'agent', text: 'x', from: 'peer-a' });
  assert.equal(r2.decision, 'ignore');
  assert.deepEqual(r2.reasons, ['self_loop']);
});

test('降级门：暂停 / 连续 cold / 小时上限 / 批内冷却', () => {
  const now = 1_700_000_000_000;
  const common = { now, peer: 'peer-a', base: 'peer-a', scope: 'agent', text: 'x', tag: 'ACK' };
  assert.deepEqual(evaluateRules({ ...common, paused: true }).reasons, ['paused']);
  const cold = evaluateRules({ ...common, coldStreak: 2 });
  assert.equal(cold.decision, 'park');
  assert.ok(cold.reasons.includes('cold_park_only'));
  assert.equal(evaluateRules({ ...common, tag: 'ACTION', coldStreak: 2 }).decision, 'wake', 'action 可以重新敲');
  const cap = evaluateRules({ ...common, hourCount: 12, cap: 12 });
  assert.equal(cap.decision, 'park');
  assert.ok(cap.reasons.includes('hour_cap:12'));
  const cool = evaluateRules({ ...common, lastWakeAt: now - 100_000, cooldown: 300_000 });
  assert.equal(cool.decision, 'park');
  assert.ok(cool.reasons[0].startsWith('cooldown_left:'));
  assert.equal(cool.nextDue, now - 100_000 + 300_000);
});

test('coldStreakFromEvents 只数已闭环且无读的 accepted 唤醒', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const events = [
    { at: '2026-01-01T11:00:00Z', evt: 'woke', upTo: 1, throughSeq: 1, accepted: true },
    { at: '2026-01-01T11:10:00Z', evt: 'woke', upTo: 2, throughSeq: 2, accepted: true },
    { at: '2026-01-01T11:51:00Z', evt: 'woke', upTo: 3, throughSeq: 3, accepted: true },
  ];
  const r = coldStreakFromEvents(events, now);
  assert.equal(r.streak, 2, '最近一次还在 10 分钟窗口内，不算；前两次都冷');
  assert.equal(r.lastWakeProgress, false);
  const withRead = coldStreakFromEvents([
    { at: '2026-01-01T11:00:00Z', evt: 'woke', upTo: 1, throughSeq: 1, accepted: true },
    { at: '2026-01-01T11:05:00Z', evt: 'observed', upTo: 1 },
  ], now);
  assert.equal(withRead.streak, 0);
});

// ---------------------------------------------------------------- 主入口（I/O）

function msg(seq, tag, text = 'body', metaExtra = null) {
  const meta = (tag || metaExtra) ? { ...(tag ? { tag } : {}), ...(metaExtra || {}) } : null;
  return { v: 2, msgId: `m${seq}`, seq, from: 'sender', to: 'peer-a', text, at: new Date().toISOString(), meta, scope: 'agent' };
}

test('decideWake：同一批幂等只判一次，日志 schema 完整', () => {
  const home = tmpHome();
  const now = Date.now();
  const recs = [msg(3, 'ACK', '[ACK] done')];
  const deps = { readEvents: () => [] };
  const a = decideWake({ mode: 'shadow', now, peer: 'peer-a', base: 'peer-a', pendingRecords: recs, pending: 1, throughSeq: 3, trigger: 'timer', env: {}, home, deps });
  const b = decideWake({ mode: 'shadow', now: now + 1000, peer: 'peer-a', base: 'peer-a', pendingRecords: recs, pending: 1, throughSeq: 3, trigger: 'mail', env: {}, home, deps });
  assert.equal(a.decision, 'park');
  assert.equal(a.applied, false, 'shadow 不执行');
  assert.equal(b.cached, true, '同一批第二源触发复用判定');
  const log = readJsonl(path.join(home, 'log', 'jev-gate.jsonl'));
  assert.equal(log.length, 1, '同一批只留一条判定日志');
  const e = log[0];
  for (const k of ['at', 'evt', 'v', 'mode', 'surface', 'msgId', 'seq', 'batchThrough', 'decision', 'target', 'score', 'threshold', 'reasons', 'features', 'hardRule', 'model', 'policyVersion', 'gateMs']) {
    assert.ok(Object.prototype.hasOwnProperty.call(e, k), `日志缺字段 ${k}`);
  }
  assert.equal(e.evt, 'gate');
  assert.equal(e.mode, 'shadow');
  assert.equal(e.decision, 'park');
  assert.equal(e.target, null);
  assert.equal(e.features.tagClass, 'reply');
  assert.equal(e.features.pending, 1);
  assert.ok(Array.isArray(e.reasons) && e.reasons.length >= 1);
});

test('decideWake：state 预算记账 + 写前断言（preBytes/preSha12）', () => {
  const home = tmpHome();
  const now = Date.now();
  const deps = { readEvents: () => [] };
  const first = decideWake({ mode: 'on', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACTION', '[ACTION] go')], pending: 1, throughSeq: 1, env: {}, home, deps });
  assert.equal(first.decision, 'wake');
  assert.equal(first.applied, false, 'wake 不是“被执行”，是要照常投递');
  const nw = noteWake({ mode: 'on', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACTION', '[ACTION] go')], throughSeq: 1, env: {}, home, deps });
  assert.equal(nw.ok, true);
  const stateFile = gatePaths(home).state;
  const before = fs.readFileSync(stateFile);
  const second = decideWake({ mode: 'on', now: now + 1000, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(2, 'ACTION', '[ACTION] go2')], pending: 1, throughSeq: 2, env: {}, home, deps });
  assert.equal(second.decision, 'park');
  assert.ok(second.reasons[0].startsWith('cooldown_left:'), second.reasons.join(','));
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(st.surfaces['peer-a'].hourCount, 1);
  assert.equal(st.surfaces['peer-a'].lastWakeAt, now);
  assert.equal(st.lastWrite.preBytes, before.length);
  assert.equal(st.lastWrite.preSha12, sha12(before));
});

test('v1 整批聚合：后到的 ACK 不能盖住先到的 ACCEPT/TASK；纯回执批仍 park', () => {
  const home = tmpHome();
  const now = Date.now();
  const deps = { readEvents: () => [] };
  const run = (records, throughSeq, extra = {}) => decideWake({
    mode: 'shadow', now, peer: 'peer-a', base: 'peer-a', pendingRecords: records, pending: records.length,
    throughSeq, trigger: 'timer', env: {}, home, deps, ...extra,
  });
  const accept = run([msg(31, 'ACCEPT-L6', '[ACCEPT-L6] 验收通过'), msg(32, 'ACK', '[ACK] 收到')], 32);
  assert.equal(accept.decision, 'wake', '先到的 ACCEPT 不能被后到的 ACK 压成回执');
  assert.equal(accept.hardRule, 'hard:tag:ACCEPT-L6');
  assert.deepEqual(accept.reasons, ['hard:tag:ACCEPT-L6']);
  assert.deepEqual(accept.features.batchTags, ['ACCEPT-L6', 'ACK']);

  const task = run([msg(33, 'TASK', '[TASK] 干活'), msg(34, 'ACK', '[ACK] 收到')], 34);
  assert.equal(task.decision, 'wake', '任一 action 标签整批 wake');
  assert.deepEqual(task.reasons, ['tag:TASK']);

  const receipts = run([msg(35, 'ACK', '[ACK] 收到'), msg(36, 'STATUS', '[STATUS] 正常')], 36);
  assert.equal(receipts.decision, 'park');
  assert.deepEqual(receipts.reasons, ['tag:STATUS']);
});

test('v1 meta.mustWake：任一条显式担保即硬 wake', () => {
  const home = tmpHome();
  const now = Date.now();
  const deps = { readEvents: () => [] };
  const r = decideWake({
    mode: 'on', now, peer: 'peer-a', base: 'peer-a',
    pendingRecords: [msg(41, 'ACK', '[ACK] 收到', { mustWake: true })], pending: 1, throughSeq: 41, env: {}, home, deps,
  });
  assert.equal(r.decision, 'wake');
  assert.equal(r.hardRule, 'hard:mustWake');
  assert.equal(r.applied, false, 'wake 不是被执行，交给 waker 照常投递');
  const log = readJsonl(path.join(home, 'log', 'jev-gate.jsonl'));
  assert.equal(log.at(-1).hardRule, 'hard:mustWake');
  assert.equal(log.at(-1).policyVersion, 'jev-rules-v1');
});

test('v1 纯回执 park 老化升级：首次给 nextDue，到期 wake 一次，之后不再升级', () => {
  const home = tmpHome();
  const now = 1_700_000_000_000;
  const deps = { readEvents: () => [] };
  const env = { AGENT_LINK_JEV_PARK_ESCALATE_MS: '1000' };
  const call = (at) => decideWake({
    mode: 'on', now: at, peer: 'peer-a', base: 'peer-a',
    pendingRecords: [msg(1, 'ACK', '[ACK] 收到')], pending: 1, throughSeq: 1, env, home, deps,
  });
  const a = call(now);
  assert.equal(a.decision, 'park');
  assert.equal(a.nextDue, now + 1000, '首次 park 必须给本地 waker 一个重评时间');
  const b = call(now + 1001);
  assert.equal(b.decision, 'wake');
  assert.ok(b.reasons.includes('escalate:park_age'), b.reasons.join(','));
  assert.ok(b.reasons.some((r) => r.startsWith('park_age_ms:')), '理由里要带年龄');
  assert.equal(b.escalated, true);
  assert.equal(b.applied, false);
  const st = loadGateState(gatePaths(home).state).state;
  const park = st.parks['peer-a']['peer-a|1|jev-rules-v1'];
  assert.equal(park.escalated, true);
  assert.equal(park.firstParkAt, now);
  assert.ok(park.count >= 2);
  const c = call(now + 2000);
  assert.equal(c.decision, 'park', '同一批次不重复升级');
  assert.equal(c.escalated, false);
  assert.equal(c.nextDue, null);
  const log = readJsonl(path.join(home, 'log', 'jev-gate.jsonl'));
  assert.ok(log.some((e) => e.decision === 'wake' && e.reasons.includes('escalate:park_age')));
  assert.ok(log.every((e) => e.policyVersion === 'jev-rules-v1'), '日志全部带 v1 策略版本');
  assert.equal(st.policyVersion, 'jev-rules-v1', 'state 落 v1 策略版本');
});

test('v1 老化升级：=0 关闭；paused 不升级；只有纯 tag: reply park 才升级', () => {
  const home = tmpHome();
  const now = 1_700_000_000_000;
  const deps = { readEvents: () => [] };
  const call = (at, env, extra = {}) => decideWake({
    mode: 'on', now: at, peer: 'peer-a', base: 'peer-a',
    pendingRecords: [msg(1, 'ACK', '[ACK] 收到')], pending: 1, throughSeq: 1, env, home, deps, ...extra,
  });
  const off = call(now, { AGENT_LINK_JEV_PARK_ESCALATE_MS: '0' });
  assert.equal(off.decision, 'park');
  assert.equal(off.nextDue, null, '关闭时不给 nextDue');
  assert.equal(off.escalated, false);

  const paused = call(now, { AGENT_LINK_JEV_PARK_ESCALATE_MS: '1000' }, { paused: true });
  assert.equal(paused.decision, 'park');
  assert.deepEqual(paused.reasons, ['paused']);
  assert.equal(paused.nextDue, null, 'paused park 有自己的语义，不升级');
  assert.equal(paused.escalated, false);

  noteWake({ mode: 'on', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(9, 'ACTION')], throughSeq: 9, env: {}, home, deps });
  const capped = call(now, { AGENT_LINK_JEV_PARK_ESCALATE_MS: '1000', AGENT_LINK_JEV_HOUR_CAP: '1' });
  assert.equal(capped.decision, 'park');
  assert.ok(capped.reasons.includes('hour_cap:1'), capped.reasons.join(','));
  assert.equal(capped.escalated, false, 'hour_cap 不升级');
  const st = loadGateState(gatePaths(home).state).state;
  assert.equal(Object.keys(st.parks['peer-a'] || {}).length, 0, '非纯回执 park 不进 parks 记账');
});

test('小时上限：默认 12，AGENT_LINK_JEV_HOUR_CAP 可按面收紧', () => {
  const home = tmpHome();
  const now = Date.now();
  const deps = { readEvents: () => [] };
  noteWake({ mode: 'on', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACTION', '[ACTION] one')], throughSeq: 1, env: {}, home, deps });
  const capped = decideWake({ mode: 'on', now: now + 1000, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(2, 'ACTION', '[ACTION] two')], pending: 1, throughSeq: 2, env: { AGENT_LINK_JEV_HOUR_CAP: '1' }, home, deps });
  assert.equal(capped.decision, 'park');
  assert.ok(capped.reasons.includes('hour_cap:1'), capped.reasons.join(','));
  const nd = new Date(capped.nextDue);
  assert.equal(nd.getMinutes(), 0, '小时上限的重试落在整点');
  assert.equal(nd.getSeconds(), 0);
});

test('写前断言：state 被他人改动时拒绝覆盖，判定照常返回', () => {
  const home = tmpHome();
  const paths = gatePaths(home);
  fs.mkdirSync(path.dirname(paths.state), { recursive: true });
  fs.writeFileSync(paths.state, '{"someone":"else"}\n');
  const loaded = loadGateState(paths.state);
  const badPre = { exists: true, bytes: loaded.pre.bytes + 7, sha12: 'deadbeefdead' };
  const r = decideWake({
    mode: 'on', now: Date.now(), peer: 'peer-a', base: 'peer-a',
    pendingRecords: [msg(1, 'ACK')], pending: 1, throughSeq: 1, env: {}, home,
    deps: { readEvents: () => [], loadState: () => ({ ok: true, state: loaded.state, pre: badPre }) },
  });
  assert.equal(r.decision, 'park');
  assert.equal(fs.readFileSync(paths.state, 'utf8'), '{"someone":"else"}\n', '冲突时绝不覆盖');
  const log = readJsonl(paths.log);
  assert.ok(log.some((e) => e.evt === 'state' && e.ok === false && e.code === 'STATE_CONFLICT'));
});

test('kill switch=0：不写 state/log/labels，判定直接放行', () => {
  const home = tmpHome();
  const r = decideWake({ mode: '0', now: Date.now(), peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACK')], pending: 1, throughSeq: 1, env: {}, home });
  assert.equal(r.decision, 'wake');
  assert.equal(r.disabled, true);
  for (const p of [gatePaths(home).state, gatePaths(home).log, gatePaths(home).labels]) {
    assert.equal(fs.existsSync(p), false, `kill switch 不应创建 ${p}`);
  }
});

test('shadow 只记不改执行态；影子预算单独存，on 才真正 park', () => {
  const home = tmpHome();
  const now = Date.now();
  const deps = { readEvents: () => [] };
  const s = decideWake({ mode: 'shadow', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACK')], pending: 1, throughSeq: 1, env: {}, home, deps });
  assert.equal(s.decision, 'park');
  assert.equal(s.applied, false);
  // 影子模式确实唤醒了（waker 照常投递），预算只能记进影子账，不能吃 on 的冷却。
  noteWake({ mode: 'shadow', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACK')], throughSeq: 1, env: {}, home, deps });
  let st = loadGateState(gatePaths(home).state).state;
  assert.deepEqual(st.surfaces, {}, 'shadow 不写 on 执行态');
  assert.equal(st.shadowSurfaces['peer-a'].hourCount, 1, '影子账记“本应唤醒”');
  const o = decideWake({ mode: 'on', now, peer: 'peer-a', base: 'peer-a', pendingRecords: [msg(1, 'ACK')], pending: 1, throughSeq: 1, env: {}, home, deps });
  assert.equal(o.decision, 'park');
  assert.equal(o.applied, true);
  assert.equal(o.reasons.includes('tag:ACK'), true, 'on 不继承影子冷却');
  st = loadGateState(gatePaths(home).state).state;
  assert.deepEqual(st.surfaces, {}, 'on 只有真正 wake 后才写执行态');
});

test('异常 fail-open：依赖抛错也返回 wake 并记 fail_open', () => {
  const home = tmpHome();
  const r = decideWake({
    mode: 'on', now: Date.now(), peer: 'peer-a', base: 'peer-a',
    pendingRecords: [msg(1, 'ACK')], pending: 1, throughSeq: 1, env: {}, home,
    deps: { readEvents: () => { throw new Error('ledger boom'); } },
  });
  assert.equal(r.decision, 'wake');
  assert.equal(r.failOpen, true);
  assert.deepEqual(r.reasons, ['fail_open']);
  const log = readJsonl(path.join(home, 'log', 'jev-gate.jsonl'));
  assert.ok(log.some((e) => e.reasons && e.reasons.includes('fail_open')));
});

test('死活：现场 scanActivity（不读 bridge-status）；cold 降级与 peerIdle 特征', () => {
  const home = tmpHome();
  const now = Date.now();
  const seen = [];
  const deps = {
    readEvents: () => [],
    scanActivity: (target) => { seen.push(target.product.dataDir); return { exists: true, idle: true, latestAgeMs: 999999, activeCount: 0 }; },
  };
  const instance = { kind: 'local-app', port: 2, productId: 'qoder-cn', dataDir: path.join(home, 'fake-qoder-cn') };
  const cold = decideWake({
    mode: 'shadow', now, peer: 'peer-a', base: 'peer-a', instance,
    pendingRecords: [msg(1, 'ACK')], pending: 1, throughSeq: 1, env: {}, home,
    deps: { ...deps, coldStreak: 2, lastWakeProgress: false },
  });
  assert.equal(cold.decision, 'park');
  assert.ok(cold.reasons.includes('cold_park_only'));
  assert.equal(cold.features.peerIdle, true);
  assert.equal(cold.features.livenessKnown, true);
  assert.equal(cold.features.coldStreak, 2);
  assert.ok(seen.length >= 1, '必须现场调用 scanActivity');
  const action = decideWake({
    mode: 'shadow', now, peer: 'peer-a', base: 'peer-a', instance,
    pendingRecords: [msg(2, 'ACTION')], pending: 1, throughSeq: 2, env: {}, home,
    deps: { ...deps, coldStreak: 2 },
  });
  assert.equal(action.decision, 'wake', 'action 不受冷降级压制');
});

test('标签回流：progress_10m / no_progress / read_before_knock / never_read，且不重复写', () => {
  const home = tmpHome();
  const restore = useHome(home);
  const paths = gatePaths(home);
  const t0 = Date.now() - 11 * 60 * 1000;
  const at = new Date(t0).toISOString();
  const entries = [
    { at, evt: 'gate', v: 'jev-gate-v0', mode: 'on', surface: 'p1', base: 'p1', msgId: 'm1', seq: 1, batchThrough: 1, decision: 'wake', score: 0.8, reasons: ['tag:action'], policyVersion: 'jev-rules-v0' },
    { at, evt: 'gate', v: 'jev-gate-v0', mode: 'on', surface: 'p2', base: 'p2', msgId: 'm2', seq: 1, batchThrough: 1, decision: 'wake', score: 0.8, reasons: ['tag:action'], policyVersion: 'jev-rules-v0' },
    { at, evt: 'gate', v: 'jev-gate-v0', mode: 'on', surface: 'p3', base: 'p3', msgId: 'm3', seq: 1, batchThrough: 1, decision: 'park', score: 0.2, reasons: ['tag:reply'], policyVersion: 'jev-rules-v0' },
    { at, evt: 'gate', v: 'jev-gate-v0', mode: 'on', surface: 'p4', base: 'p4', msgId: 'm4', seq: 1, batchThrough: 1, decision: 'park', score: 0.2, reasons: ['tag:reply'], policyVersion: 'jev-rules-v0' },
  ];
  fs.appendFileSync(paths.log, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'log', 'delivery.jsonl'), [
    { at: new Date(t0 + 60_000).toISOString(), evt: 'observed', to: 'p1', upTo: 1 },
    { at: new Date(t0 - 60_000).toISOString(), evt: 'observed', to: 'p3', upTo: 1 },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const r = projectOutcomeLabels({ now: Date.now(), home });
  assert.equal(r.written, 4);
  const labels = readJsonl(paths.labels);
  const by = Object.fromEntries(labels.map((l) => [l.base, l]));
  assert.equal(by.p1.outcome, 'progress_10m');
  assert.equal(by.p2.outcome, 'no_progress');
  assert.equal(by.p3.outcome, 'read_before_knock');
  assert.equal(by.p4.outcome, 'never_read');
  for (const l of labels) {
    assert.equal(l.labelSource, 'ledger_projection');
    assert.ok(l.labelId);
    assert.equal(typeof l.at, 'string');
    assert.ok(['progress_10m', 'no_progress', 'read_before_knock', 'never_read'].includes(l.outcome));
  }
  assert.equal(projectOutcomeLabels({ now: Date.now(), home }).written, 0, '同一判定不重复写标签');
  restore();
});

// ---------------------------------------------------------------- 1d meta.tag + 集成

test('1d：deliver 保留并校验 meta.tag；msgId 重试按 tag 去重/冲突', async () => {
  const home = tmpHome();
  const restore = useHome(home);
  const mb = await import('#delivery/mailbox.mjs');
  try {
    const a = await mb.deliver({ from: 'sender', to: 'peer-a', text: 'x', msgId: 'tag1', meta: { session: 's1', tag: ' ACTION ' } });
    assert.equal(a.ok, true);
    assert.equal(a.message.meta.tag, 'ACTION', 'tag 保留且去首尾空白');
    assert.equal(a.message.meta.session, 's1', '其余 meta 字段原样保留');
    const dup = await mb.deliver({ from: 'sender', to: 'peer-a', text: 'x', msgId: 'tag1', meta: { session: 's1', tag: 'ACTION' } });
    assert.equal(dup.duplicate, true);
    const conflict = await mb.deliver({ from: 'sender', to: 'peer-a', text: 'x', msgId: 'tag1', meta: { session: 's1', tag: 'REPLY' } });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'MSGID_CONFLICT');
    const bad = await mb.deliver({ from: 'sender', to: 'peer-a', text: 'x', meta: { tag: 42 } });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'BAD_INPUT');
    const empty = await mb.deliver({ from: 'sender', to: 'peer-a', text: 'y', meta: { tag: '   ' } });
    assert.equal(empty.ok, true);
    assert.equal(empty.message.meta.tag, undefined, '空白 tag 不落盘');
    assert.equal(tagOf(empty.message), null);
  } finally { restore(); }
});

test('1d：CLI --tag 与 MCP link_send tag 都写进 meta.tag；onboard 指南要求发端打 tag', async () => {
  const home = tmpHome();
  const restore = useHome(home);
  try {
    const r = spawnSync(process.execPath, [LINK, 'mail', '--from', 'cli-sender', '--to', 'peer-a', '--tag', 'ORDER', '--text', 'cli tag'], {
      cwd: REPO, env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree') }, encoding: 'utf8', timeout: 20000,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const rows = readJsonl(path.join(home, 'mailbox', 'peer-a.jsonl'));
    assert.equal(rows[0].meta.tag, 'ORDER');

    const mcp = await import('#protocol/mcp-core.mjs');
    const session = mcp.createSession({ configSnippet: '{}' });
    let res = await mcp.handleRpc(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'link_register', arguments: { name: 'mcp-sender' } } });
    assert.ok(res && res.result);
    res = await mcp.handleRpc(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'link_send', arguments: { to: 'peer-a', text: 'mcp tag', tag: 'ACTION' } } });
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.ok, true, JSON.stringify(body));
    const rows2 = readJsonl(path.join(home, 'mailbox', 'peer-a.jsonl'));
    assert.equal(rows2[rows2.length - 1].meta.tag, 'ACTION');

    const guide = mcp.onboardGuide('{}');
    assert.match(guide.conventions.tags, /meta\.tag/);
    assert.match(guide.conventions.tags, /不允许|绝不|不要.*猜/);
    assert.ok(guide.tools.some((t) => t.name === 'link_send'));
  } finally { restore(); }
});

function runWaker(home, env = {}) {
  return spawnSync(process.execPath, [WAKER, '--once'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'), AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1', ...env },
    encoding: 'utf8',
    timeout: 20000,
  });
}
function seedWakerHome(text, tag) {
  const home = tmpHome('jev-gate-waker-');
  fs.writeFileSync(path.join(home, 'mailbox', 'peer-a.jsonl'), JSON.stringify({
    v: 2, msgId: 'w1', seq: 1, from: 'sender', to: 'peer-a', text, at: new Date().toISOString(), meta: tag ? { tag } : null, scope: 'agent',
  }) + '\n');
  fs.writeFileSync(path.join(home, 'log', 'delivery.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'seeded', to: 'peer-a', upTo: 0 }) + '\n');
  return home;
}

test('waker 集成：shadow 不改行为；on 才 park；hard 规则仍放行；kill switch=0 无闸文件', () => {
  // shadow：reply 标签照常唤醒，闸只记判定
  const h1 = seedWakerHome('[ACK] done', 'ACK');
  let r = runWaker(h1, { AGENT_LINK_JEV_GATE: 'shadow' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  let ledger = readJsonl(path.join(h1, 'log', 'delivery.jsonl'));
  assert.ok(ledger.some((e) => e.evt === 'woke' && e.throughSeq === 1), 'shadow 必须照常唤醒');
  const g1 = readJsonl(path.join(h1, 'log', 'jev-gate.jsonl'));
  assert.equal(g1.at(-1).decision, 'park');
  assert.equal(g1.at(-1).mode, 'shadow');
  const st1 = loadGateState(gatePaths(h1).state).state;
  assert.deepEqual(st1.surfaces, {}, 'shadow 不写 on 执行态');
  assert.equal(st1.shadowSurfaces['peer-a'].hourCount, 1, 'shadow 记账进影子预算');

  // on：reply 标签 park，不唤醒
  const h2 = seedWakerHome('[ACK] done', 'ACK');
  r = runWaker(h2, { AGENT_LINK_JEV_GATE: 'on' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  ledger = readJsonl(path.join(h2, 'log', 'delivery.jsonl'));
  assert.equal(ledger.some((e) => e.evt === 'woke'), false, 'on 模式 reply 不应唤醒');
  const audit2 = readJsonl(path.join(h2, 'log', 'mail-waker-audit.jsonl'));
  assert.ok(audit2.some((e) => e.action === 'jev-park' && e.reasons.includes('tag:ACK')));
  assert.equal(readJsonl(path.join(h2, 'log', 'jev-gate.jsonl')).at(-1).applied, true);

  // on：硬规则 SUMMON 仍唤醒
  const h3 = seedWakerHome('[SUMMON] now', 'SUMMON');
  r = runWaker(h3, { AGENT_LINK_JEV_GATE: 'on' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  ledger = readJsonl(path.join(h3, 'log', 'delivery.jsonl'));
  assert.ok(ledger.some((e) => e.evt === 'woke'), '硬规则必须放行');

  // 0：照常唤醒且不创建任何闸文件
  const h4 = seedWakerHome('[ACK] done', 'ACK');
  r = runWaker(h4, { AGENT_LINK_JEV_GATE: '0' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  ledger = readJsonl(path.join(h4, 'log', 'delivery.jsonl'));
  assert.ok(ledger.some((e) => e.evt === 'woke'));
  assert.equal(fs.existsSync(path.join(h4, 'log', 'jev-gate.jsonl')), false);
  assert.equal(fs.existsSync(path.join(h4, 'run', 'jev-gate-state.json')), false);
  assert.equal(fs.existsSync(path.join(h4, 'log', 'jev-labels.jsonl')), false);
});

test('waker 集成 v1：on 模式下 [ACCEPT-L6] 闭包硬唤醒（seq73 事故回归）', () => {
  const home = seedWakerHome('[ACCEPT-L6] 门五验收通过，可以收工', 'ACCEPT-L6');
  const r = runWaker(home, { AGENT_LINK_JEV_GATE: 'on' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const ledger = readJsonl(path.join(home, 'log', 'delivery.jsonl'));
  assert.ok(ledger.some((e) => e.evt === 'woke' && e.throughSeq === 1), '闭包标签必须叫醒，不能静默 park');
  const audit = readJsonl(path.join(home, 'log', 'mail-waker-audit.jsonl'));
  assert.ok(audit.some((e) => e.action === 'woken' && e.pending === 1), '要留下真实投递记录');
  const gate = readJsonl(path.join(home, 'log', 'jev-gate.jsonl')).at(-1);
  assert.equal(gate.decision, 'wake');
  assert.equal(gate.hardRule, 'hard:tag:ACCEPT-L6');
  assert.equal(gate.policyVersion, 'jev-rules-v1');
});

test('waker 集成 v1：升级唤醒落地失败时清掉 park 记账，不制造新的静默滞留', () => {
  const home = seedWakerHome('[ACK] 仍未读', 'ACK');
  const now = Date.now();
  const statePath = gatePaths(home).state;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    version: 1,
    policyVersion: 'jev-rules-v1',
    surfaces: {},
    shadowSurfaces: {},
    parks: { 'peer-a': { 'peer-a|1|jev-rules-v1': { firstParkAt: now - 5000, lastParkAt: now - 5000, count: 1, escalated: false } } },
    dedupe: {},
  }, null, 2) + '\n');
  const r = runWaker(home, {
    AGENT_LINK_JEV_GATE: 'on', AGENT_LINK_JEV_PARK_ESCALATE_MS: '1000',
    AGENT_LINK_MAIL_WAKER_DRY_RUN: 'fail',
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const ledger = readJsonl(path.join(home, 'log', 'delivery.jsonl'));
  assert.ok(ledger.some((e) => e.evt === 'woke' && e.accepted === false && e.throughSeq === 1), '升级唤醒必须真的尝试投递');
  const st = loadGateState(statePath).state;
  assert.equal(st.parks['peer-a']['peer-a|1|jev-rules-v1'], undefined, '投递失败后清掉 escalated 记录，允许退避重试');
});

test('CLI --wake：link mail 把 mustWake 与 tag 合并进 meta；help 有说明', () => {
  const home = tmpHome();
  const restore = useHome(home);
  const run = (args) => spawnSync(process.execPath, [LINK, ...args], {
    cwd: REPO, env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree') }, encoding: 'utf8', timeout: 20000,
  });
  try {
    let r = run(['mail', '--from', 'cli-sender', '--to', 'peer-a', '--tag', 'ORDER', '--wake', '--text', 'cli wake tag']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    r = run(['mail', '--from', 'cli-sender', '--to', 'peer-a', '--wake', '--text', 'cli wake only']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    r = run(['mail', '--from', 'cli-sender', '--to', 'peer-a', '--tag', 'ACK', '--text', 'cli no wake']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const rows = readJsonl(path.join(home, 'mailbox', 'peer-a.jsonl'));
    assert.deepEqual(rows[0].meta, { tag: 'ORDER', mustWake: true }, '--wake 不能顶掉 --tag');
    assert.deepEqual(rows[1].meta, { mustWake: true });
    assert.deepEqual(rows[2].meta, { tag: 'ACK' }, '不带 --wake 不写 mustWake');
    const help = run(['--help']);
    assert.equal(help.status, 0, help.stderr || help.stdout);
    assert.match(help.stdout, /--wake/);
    assert.match(help.stdout, /mustWake/);
  } finally { restore(); }
});

test('sendWithFallback：--wake 的 meta.mustWake 经信箱兜底原样落盘', async () => {
  const home = tmpHome();
  const restore = useHome(home);
  const noChannel = async () => {
    const e = new Error('未找到 WorkBuddy sidecar 数据管道');
    e.code = 'NO_CHANNEL';
    e.reason = 'pipe_missing';
    throw e;
  };
  const cdpDown = {
    fetchImpl: async () => { const e = new Error('connect ECONNREFUSED 127.0.0.1:9223'); e.code = 'ECONNREFUSED'; throw e; },
    isProcessRunning: () => false,
    autoStart: false,
  };
  try {
    const r = await sendWithFallback('workbuddy', { text: 'wake via mailbox', requestId: 'wake-meta-1' }, {
      probe: false, fallback: true, sender: 'tester', msgId: 'wake-meta-1', meta: { mustWake: true },
      exec: noChannel, cdp: cdpDown, env: {}, timeoutMs: 2000,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.queued, true);
    const rows = readJsonl(path.join(home, 'mailbox', 'workbuddy.jsonl'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, 'wake via mailbox');
    assert.equal(rows[0].meta.mustWake, true, 'meta.mustWake 必须穿过路由落进信箱');
    assert.equal(rows[0].meta.queued, true);
  } finally { restore(); }
});

test('默认模式是 shadow；未知值也回落 shadow', () => {
  assert.equal(gateMode({}), 'shadow');
  assert.equal(gateMode({ AGENT_LINK_JEV_GATE: 'ON' }), 'on');
  assert.equal(gateMode({ AGENT_LINK_JEV_GATE: '0' }), '0');
  assert.equal(gateMode({ AGENT_LINK_JEV_GATE: 'weird' }), 'shadow');
});