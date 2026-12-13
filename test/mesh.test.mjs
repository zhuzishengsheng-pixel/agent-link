import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMesh } from '#delivery/mesh.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('S2 事件驱动：有事件才更新，没事件零动作', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-home-'));
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-watch-'));
  let calls = 0;
  let okFlag = true;
  const probe = async () => { calls += 1; return { ok: okFlag, detail: okFlag ? 'stub ok' : 'stub down', ms: 1 }; };
  const mesh = createMesh({ home, watches: [{ name: 'demo', dir: watchDir, kind: 'local-app', port: 47999 }], probe });
  t.after(() => mesh.stop());

  await mesh.start();
  assert.equal(mesh.state().instances.demo.state, 'ALIVE');
  assert.equal(calls, 1, '启动只探测一次');

  const afterStart = calls;
  await sleep(1200);
  assert.equal(calls, afterStart, '空闲时不得再探测（不是轮询）');

  fs.writeFileSync(path.join(watchDir, 'bridge.log'), 'x');
  await sleep(800);
  assert.ok(calls > afterStart, '文件事件应触发一次探测');
  assert.ok(Date.parse(mesh.state().instances.demo.lastEventAt) > 0, '必须记最后事件时刻');

  await sleep(400);
  const before = calls;
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(watchDir, 'bridge.log'), `y${i}`);
  await sleep(900);
  assert.equal(calls - before, 1, '抖动窗口内多次事件合并成一次');

  okFlag = false;
  fs.writeFileSync(path.join(watchDir, 'bridge.log'), 'z');
  await sleep(800);
  assert.equal(mesh.state().instances.demo.state, 'DEGRADED', '通道死了要降级，不能还挂在 ALIVE');

  const state = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  assert.ok(state.updatedAt);
  assert.ok(fs.existsSync(path.join(home, 'log')));
});

test('E1 报到：registry.json 一变，新实例就出现（不用重启）', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-home-e1-'));
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-watch-e1-'));
  const probe = async (entry) => ({ ok: true, detail: `probe:${entry.name}`, ms: 1 });
  const mesh = createMesh({ home, watches: [{ name: 'demo', dir: watchDir, kind: 'local-app', port: 47998 }], probe });
  t.after(() => mesh.stop());

  await mesh.start();
  assert.equal(Object.keys(mesh.state().instances).length, 1);

  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ instances: { reported: { kind: 'local-app', port: 47997 } } }));
  await sleep(900);
  assert.ok(mesh.state().instances.reported, '报到文件变化后应自动出现新实例');
  assert.equal(mesh.state().instances.reported.state, 'ALIVE');
});

test('零定时器自检', () => {
  const src = fs.readFileSync(new URL('../delivery/mesh.mjs', import.meta.url), 'utf8');
  assert.equal(/setInterval/.test(src), false, 'mesh.mjs 不得使用 setInterval');
  assert.equal(/while\s*\(/.test(src), false, 'mesh.mjs 不得有轮询循环');
});
