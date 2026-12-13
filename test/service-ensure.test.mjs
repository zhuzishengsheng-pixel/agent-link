// G-ARCH-08：ensure 依赖的两个纯函数（--only 解析、status --tsv 渲染）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOnly, statusLines } from '../service.mjs';

test('parseOnly：去空、去重、未知名如实报', () => {
  assert.deepEqual(parseOnly(' mail-waker, panel ,mail-waker '), { only: ['mail-waker', 'panel'], bad: [] });
  assert.deepEqual(parseOnly(''), { only: null, bad: [] });
  assert.deepEqual(parseOnly('hub,nope', { known: ['hub', 'panel'] }), { only: ['hub', 'nope'], bad: ['nope'] });
});

test('statusLines：managed 与守护统一成 name<TAB>state<TAB>pid', () => {
  const st = {
    services: [
      { name: 'hub', alive: true, pid: 100 },
      { name: 'panel', alive: false, pid: null },
    ],
    bridgeWatch: { enabled: true, alive: true, pid: 200 },
    wbNotify: { enabled: false, alive: false, pid: null },
    mailWaker: { enabled: true, alive: false, pid: 300 },
    resumeWatch: { enabled: true, alive: true, pid: 400 },
    effectRunner: { enabled: true, alive: true, pid: 500 },
  };
  assert.equal(statusLines(st), [
    'hub\trunning\t100',
    'panel\tstopped\t',
    'bridge-watch\trunning\t200',
    'wb-notify\tdisabled\t',
    'mail-waker\tstopped\t300',
    'resume-watch\trunning\t400',
    'effect-runner\trunning\t500',
  ].join('\n'));
});
