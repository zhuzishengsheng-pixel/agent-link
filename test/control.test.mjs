import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prev = process.env.AGENT_LINK_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'control-test-'));
process.env.AGENT_LINK_HOME = home;
const c = await import('#ops/control.mjs');

test.after(() => {
  if (prev == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev;
  fs.rmSync(home, { recursive: true, force: true });
});

test('pause/resume 按 scope 生效，不误伤别的实例', async () => {
  await c.appendHumanAction({ action: 'pause', scope: 'instance:win-main', reason: '维护', by: 'human:test' });
  assert.equal(c.isPaused({ instance: 'win-main' }), true);
  assert.equal(c.isPaused({ instance: 'win-sec' }), false);
  await c.appendHumanAction({ action: 'resume', scope: 'instance:win-main', by: 'human:test' });
  assert.equal(c.isPaused({ instance: 'win-main' }), false);
});

test('stop_task 不自动恢复；显式 resume task 才清掉', async () => {
  await c.appendHumanAction({ action: 'stop_task', task: 'p:x/i:y/t:1', reason: '人叫停', by: 'human:test' });
  assert.equal(c.isStopped('p:x/i:y/t:1'), true);
  await c.appendHumanAction({ action: 'resume', task: 'p:x/i:y/t:1', by: 'human:test' });
  assert.equal(c.isStopped('p:x/i:y/t:1'), false);
});

test('control-state 可从 append-only 事实重建', async () => {
  const before = c.readControlState();
  assert.ok(Array.isArray(before.paused));
  assert.ok(fs.existsSync(c.actionsPath()));
  fs.rmSync(c.statePath());
  const rebuilt = c.readControlState();
  assert.equal(rebuilt.lastSeq, before.lastSeq);
});