// G-ARCH-01 回归：peerHasPending 必须能读到实例级信箱的未读。
// 回归点：早期版本在模块作用域引用了只存在于 processSurface 局部的 getCursor/getAck，
// 运行期抛 ReferenceError 被 catch 吞掉，导致 manifest 唤醒分支恒为「无未读」、审计永不出现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'al-waker-pending-'));
process.env.AGENT_LINK_HOME = HOME;
const { peerHasPending } = await import('#delivery/mail-waker.mjs');

const PEER = 'garch01probe';
const mailboxFile = path.join(HOME, 'mailbox', `${PEER}.jsonl`);
const cursorFile = path.join(HOME, 'run', `inbox-cursor-${PEER}.json`);
const ackFile = path.join(HOME, 'run', `inbox-ack-${PEER}.json`);

function reset({ cursor = 0, ack = 0 } = {}) {
  fs.mkdirSync(path.join(HOME, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(HOME, 'run'), { recursive: true });
  fs.writeFileSync(mailboxFile, [
    JSON.stringify({ v: 2, msgId: 'm1', seq: 1, from: 'x', to: PEER, text: 'a' }),
    JSON.stringify({ v: 2, msgId: 'm2', seq: 2, from: 'x', to: PEER, text: 'b' }),
  ].join('\n') + '\n');
  for (const [f, n] of [[cursorFile, cursor], [ackFile, ack]]) {
    if (n > 0) fs.writeFileSync(f, JSON.stringify({ cursor: n }));
    else fs.rmSync(f, { force: true });
  }
}

test('peerHasPending：未读即为 true，读/ack 追上后为 false', () => {
  reset({ cursor: 1 });
  assert.equal(peerHasPending(PEER), true, '读游标停在 1，seq 2 未读');
  reset({ cursor: 2 });
  assert.equal(peerHasPending(PEER), false, '读游标已到 2');
  reset({ ack: 2 });
  assert.equal(peerHasPending(PEER), false, 'ack 已到 2');
  reset({ cursor: 1, ack: 2 });
  assert.equal(peerHasPending(PEER), false, 'ack 高于读游标时取较大值');
  reset();
  assert.equal(peerHasPending(PEER), true, '无游标即全部未读');
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
