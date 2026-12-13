import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'delivery', 'mail-waker.mjs');

const homes = [];
function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-waker-v2-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify({
    instances: {
      'test-self': { kind: 'local-app', port: 1, managementSession: 's1' },
      'peer-a': { kind: 'local-app', port: 2, managementSession: 's2' },
    },
  }, null, 2));
  return home;
}

function seedLegacy(home, name, count) {
  const lines = [];
  for (let i = 1; i <= count; i += 1) {
    lines.push(JSON.stringify({ from: 'sender', to: name, text: `old-${i}`, at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z` }));
  }
  fs.writeFileSync(path.join(home, 'mailbox', `${name}.jsonl`), lines.join('\n') + '\n');
}

let tmp;
test.after(() => {
  // 每个用例都建一个临时 home，after 只删最后一个会把前面全留在 /tmp。
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

test('stalled 旧批次遇到新消息会 reopened 并重试', () => {
  tmp = tmpHome();
  seedLegacy(tmp, 'peer-a', 14);
  fs.writeFileSync(path.join(tmp, 'log', 'delivery.jsonl'), [
    JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', to: 'peer-a', upTo: 13 }),
    JSON.stringify({ at: '2026-01-01T00:01:00Z', evt: 'woke', to: 'peer-a', upTo: 13, throughSeq: 13, attemptNo: 8, ok: true, accepted: true }),
    JSON.stringify({ at: '2026-01-01T00:02:00Z', evt: 'stalled', to: 'peer-a', upTo: 13, stalledUpTo: 13 }),
  ].join('\n') + '\n');
  const r = spawnSync(process.execPath, [SCRIPT, '--once'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: tmp, AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const events = fs.readFileSync(path.join(tmp, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(events.some((e) => e.evt === 'reopened' && e.upTo === 14), '应重开新批次');
  const woke = events.find((e) => e.evt === 'woke' && e.throughSeq === 14);
  assert.ok(woke, '应对第 14 条重新唤醒');
  assert.match(woke.requestId, /^mailwake-peer-a-14-\d+$/);
});

test('新邮件不被旧批次退避拖住：reopened 后立即唤醒', () => {
  tmp = tmpHome();
  seedLegacy(tmp, 'peer-a', 15);
  fs.writeFileSync(path.join(tmp, 'log', 'delivery.jsonl'), [
    JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', to: 'peer-a', upTo: 14 }),
    JSON.stringify({ at: '2026-01-01T00:01:00Z', evt: 'woke', to: 'peer-a', upTo: 14, throughSeq: 14, attemptNo: 6, ok: true, accepted: true }),
  ].join('\n') + '\n');
  const r = spawnSync(process.execPath, [SCRIPT, '--once'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: tmp, AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const events = fs.readFileSync(path.join(tmp, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(events.some((e) => e.evt === 'reopened' && e.upTo === 15 && e.reason === 'new-batch'));
  const woke = events.find((e) => e.evt === 'woke' && e.throughSeq === 15);
  assert.ok(woke, '新批次应立即唤醒，而不是等旧批次退避');
  assert.equal(woke.attemptNo, 1);
});

test('桥已接受两次但对方仍不读：停止再唤醒并标 stalled', () => {
  tmp = tmpHome();
  seedLegacy(tmp, 'peer-a', 1);
  fs.writeFileSync(path.join(tmp, 'log', 'delivery.jsonl'), [
    JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', to: 'peer-a', upTo: 0 }),
    JSON.stringify({ at: '2026-01-01T00:01:00Z', evt: 'woke', to: 'peer-a', upTo: 1, throughSeq: 1, attemptNo: 1, ok: true, accepted: true }),
    JSON.stringify({ at: '2026-01-01T00:11:00Z', evt: 'woke', to: 'peer-a', upTo: 1, throughSeq: 1, attemptNo: 2, ok: true, accepted: true }),
  ].join('\n') + '\n');
  const r = spawnSync(process.execPath, [SCRIPT, '--once'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: tmp, AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const events = fs.readFileSync(path.join(tmp, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(events.filter((e) => e.evt === 'woke' && e.throughSeq === 1).length, 2, '不应再追加第三次唤醒');
  assert.ok(events.some((e) => e.evt === 'stalled' && e.error === 'accepted-no-read'));
});

test('approval-bot 通知只唤醒一次，不追着 ack 形成循环', () => {
  tmp = tmpHome();
  seedLegacy(tmp, 'peer-a', 14);
  fs.appendFileSync(path.join(tmp, 'mailbox', 'peer-a.jsonl'), JSON.stringify({
    v: 2, msgId: 'approval-apv_old-approved', seq: 15, from: 'approval-bot', to: 'peer-a',
    text: '[APPROVAL APPROVED] old', at: '2026-01-01T00:00:15Z', meta: null, scope: 'agent',
  }) + '\n');
  fs.mkdirSync(path.join(tmp, 'project-tree'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'project-tree', 'approval-notifications.jsonl'), JSON.stringify({
    approvalId: 'apv_old', status: 'approved', target: 'peer-a', msgId: 'approval-apv_old-approved', seq: 15,
  }) + '\n');
  fs.writeFileSync(path.join(tmp, 'log', 'delivery.jsonl'), [
    JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', to: 'peer-a', upTo: 14 }),
    JSON.stringify({ at: '2026-01-01T00:01:00Z', evt: 'woke', to: 'peer-a', upTo: 15, throughSeq: 15, attemptNo: 3, ok: true, accepted: true }),
  ].join('\n') + '\n');
  const r = spawnSync(process.execPath, [SCRIPT, '--once'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: tmp, AGENT_LINK_TREE_HOME: path.join(tmp, 'project-tree'), AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const events = fs.readFileSync(path.join(tmp, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(events.filter((e) => e.evt === 'woke' && e.throughSeq === 15).length, 1, '审批通知不应再追加唤醒');
  assert.equal(events.some((e) => e.evt === 'woke' && e.throughSeq > 15), false);
});

test('新 peer 首次积压只 seed，不自动打扰', () => {
  tmp = tmpHome();
  seedLegacy(tmp, 'peer-a', 3);
  const r = spawnSync(process.execPath, [SCRIPT, '--once'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: tmp, AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const events = fs.readFileSync(path.join(tmp, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(events.some((e) => e.evt === 'seeded' && e.upTo === 3));
  assert.equal(events.some((e) => e.evt === 'woke'), false, '首次历史积压不应自动唤醒');
});

test('读收回执后读游标前进：不再重复唤醒；waker 自己不写 ack', () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, 'mailbox', 'peer-a.jsonl'), [
    JSON.stringify({ v: 2, msgId: 'm1', seq: 1, from: 'sender', to: 'peer-a', text: 'one', at: '2026-01-01T00:00:01Z', meta: null, scope: 'agent' }),
    JSON.stringify({ v: 2, msgId: 'm2', seq: 2, from: 'sender', to: 'peer-a', text: 'two', at: '2026-01-01T00:00:02Z', meta: null, scope: 'agent' }),
  ].join('\n') + '\n');
  const ledgerF = path.join(home, 'log', 'delivery.jsonl');
  fs.writeFileSync(ledgerF, JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', to: 'peer-a', upTo: 0 }) + '\n');
  const ackF = path.join(home, 'run', 'inbox-ack-peer-a.json');

  const wakerEnv = { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'), AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' };
  const runWaker = () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--once'], { cwd: REPO, env: wakerEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return fs.readFileSync(ledgerF, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  };

  let events = runWaker();
  assert.equal(events.filter((e) => e.evt === 'woke').length, 1, '未读的新邮件应唤醒一次');
  assert.equal(events.find((e) => e.evt === 'woke').throughSeq, 2);
  assert.equal(fs.existsSync(ackF), false, 'waker 不许替对端发 ack');

  // 把台账时间拨到过去，绕开 10 分钟提醒窗：第二次是否唤醒只由读游标决定。
  fs.writeFileSync(ledgerF, events.map((e) => JSON.stringify({ ...e, at: '2026-01-01T00:00:30Z' })).join('\n') + '\n');

  // 对端读收（读收回执）：link inbox --auto-ack
  const read = spawnSync(process.execPath, [path.join(REPO, 'link.mjs'), 'inbox', '--name', 'peer-a', '--since', '0', '--auto-ack'], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree') },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(read.status, 0, read.stderr);
  const readOut = JSON.parse(read.stdout);
  assert.equal(readOut.autoAck.state, 'acked');
  assert.equal(readOut.autoAck.ackedUpTo, 2);
  const ackBytes = fs.readFileSync(ackF, 'utf8');
  const ackEventsBefore = fs.readFileSync(ledgerF, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.evt === 'ack');

  events = runWaker();
  assert.equal(events.filter((e) => e.evt === 'woke').length, 1, '读游标前进后不许重复唤醒');
  assert.equal(events.filter((e) => e.evt === 'deduped').length, 0);
  assert.equal(events.some((e) => e.evt === 'stalled'), false);
  assert.equal(fs.readFileSync(ackF, 'utf8'), ackBytes, 'waker 不动 ack 游标');
  const ackEventsAfter = fs.readFileSync(ledgerF, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.evt === 'ack');
  assert.deepEqual(ackEventsAfter, ackEventsBefore, 'waker 不写 ack 台账');
});

test('msgId 重投是同一次发送：不长第二行也不推高唤醒目标；换 ID 才算新邮件', async () => {
  tmp = tmpHome();
  fs.writeFileSync(path.join(tmp, 'mailbox', 'peer-a.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'log', 'delivery.jsonl'), JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', to: 'peer-a', upTo: 0 }) + '\n');
  const prevHome = process.env.AGENT_LINK_HOME;
  const rows = () => fs.readFileSync(path.join(tmp, 'mailbox', 'peer-a.jsonl'), 'utf8').split('\n').filter(Boolean);
  const runWaker = () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--once'], {
      cwd: REPO,
      env: { ...process.env, AGENT_LINK_HOME: tmp, AGENT_LINK_SELF: 'test-self', AGENT_LINK_MAIL_WAKER_DRY_RUN: '1', AGENT_LINK_JEV_GATE: '0' },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return fs.readFileSync(path.join(tmp, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  };
  process.env.AGENT_LINK_HOME = tmp;
  const mb = await import('#delivery/mailbox.mjs');
  try {
    const first = await mb.deliver({ from: 'sender', to: 'peer-a', text: '醒一下', msgId: 'msg_wake_1' });
    assert.equal(first.ok, true);
    assert.equal(first.message.seq, 1);
    const retry = await mb.deliver({ from: 'sender', to: 'peer-a', text: '醒一下', msgId: 'msg_wake_1' });
    assert.equal(retry.duplicate, true, '同一 msgId 重投＝同一次逻辑发送，不靠正文哈希');
    assert.equal(rows().length, 1, '重投不许在信箱里长出第二行');
    let events = runWaker();
    const woke = events.filter((e) => e.evt === 'woke');
    assert.equal(woke.length, 1, '一封真邮件只敲一次，重投不追加唤醒');
    assert.equal(woke[0].throughSeq, 1, '唤醒目标只看真实 seq');
    assert.equal(woke[0].upTo, 1);

    const second = await mb.deliver({ from: 'sender', to: 'peer-a', text: '醒一下', msgId: 'msg_wake_2' });
    assert.equal(second.ok, true);
    assert.equal(second.message.seq, 2, '同正文换 msgId 是独立的第二次发送');
    assert.equal(rows().length, 2);
    events = runWaker();
    assert.ok(events.some((e) => e.evt === 'woke' && e.throughSeq === 2), '去重不许把真新邮件当成重投吞掉');
  } finally {
    if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  }
});