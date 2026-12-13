// 兼容回滚竞态 fixture：不依赖真实 App 进程，用注入时间/假进程验证“必须重启证据 + 30s 间隔 + 20s 稳定”。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probeGate, evaluateCompat } from '#delivery/bridge-watch.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVERSE = path.join(REPO, '..', 'reverse-20261101');
const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

test('A 旧进程在跑：桥口 down 多次，只等待，不计数/不回滚/不 blocked', () => {
  const apply = { at: 1_000_000, version: 'v1' };
  const appOld = [{ pid: 11, version: 'v1', startedAt: 900_000 }];
  let prev = null;
  for (let i = 0; i < 6; i += 1) {
    const d = evaluateCompat({ now: 1_100_000 + i * 5_000, portOpen: false, stateVerdict: 'ok', app: appOld, apply, previous: prev });
    assert.equal(d.action, 'waiting', JSON.stringify(d));
    assert.equal(d.reason, 'process_started_before_apply');
    prev = null; // 等待分支不产生 count 状态
  }
});

test('B 重启后连续两次（间隔>=30s）→ rollback；快照恢复 sha 一致；可记 blocked', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
  const home = path.join(tmp, 'home');
  const base = path.join(tmp, 'Install');
  const ext = path.join(base, '.qoder-versions', 'v1', 'resources', 'extensions');
  fs.mkdirSync(ext, { recursive: true });
  const catalog = path.join(ext, 'catalog.any.json');
  fs.writeFileSync(catalog, JSON.stringify({ plugins: [] }, null, 2));
  const before = sha(catalog);
  const savedBackup = process.env.QODER_BACKUP_DIR;
  process.env.QODER_BACKUP_DIR = path.join(tmp, 'backups');
  try {
    assert.equal(installer.preseedBridgeAt(base, 'v1').ok, true);
    assert.equal(installer.applyBridgeAt(base, { version: 'v1' }).ok, true);
    const snap = installer.findLatestSnapshot(base, 'v1');
    assert.ok(snap);
    const apply = { at: Date.now(), version: 'v1', snapshot: snap.dir };
    const app = [{ pid: 21, version: 'v1', startedAt: apply.at + 1_000 }];
    const t1 = app[0].startedAt + 25_000; // 稳定 25s
    const d1 = evaluateCompat({ now: t1, portOpen: false, stateVerdict: 'ok', app, apply, previous: null });
    assert.equal(d1.action, 'count', JSON.stringify(d1));
    const prev = { count: 1, lastAt: t1, appStartedAt: app[0].startedAt };
    const d2 = evaluateCompat({ now: t1 + 29_999, portOpen: false, stateVerdict: 'ok', app, apply, previous: prev });
    assert.equal(d2.action, 'waiting');
    assert.equal(d2.reason, 'count_interval');
    const d3 = evaluateCompat({ now: t1 + 30_000, portOpen: false, stateVerdict: 'ok', app, apply, previous: prev });
    assert.equal(d3.action, 'rollback', JSON.stringify(d3));
    const rb = installer.rollbackSnapshot(snap.dir);
    assert.equal(rb.ok, true, JSON.stringify(rb));
    assert.equal(sha(catalog), before, '回滚后 catalog sha 应与 apply 前一致');
    installer.recordCompat(home, { base, hostVersion: 'v1', result: 'blocked', rolledBack: rb.ok, snapshot: snap.dir });
    assert.equal(installer.compatBlocked(home, 'v1', base), true);
  } finally {
    if (savedBackup == null) delete process.env.QODER_BACKUP_DIR; else process.env.QODER_BACKUP_DIR = savedBackup;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C 探口限频：app-event 永远 >=60s；startup 一次；post-apply 仅本次 apply 后一次', () => {
  const now = 10_000_000;
  assert.equal(probeGate({ trigger: 'app-event', now, lastAt: now - 59_999, applyAt: now - 1, startupDone: true }), false);
  assert.equal(probeGate({ trigger: 'app-event', now, lastAt: now - 60_000, applyAt: now - 1, startupDone: true }), true);
  // armed 不是参数：app-event 不会因自动重启闸而绕过
  assert.equal(probeGate({ trigger: 'startup', now, lastAt: now - 1, startupDone: false }), true);
  assert.equal(probeGate({ trigger: 'startup', now, lastAt: now - 1, startupDone: true }), false);
  assert.equal(probeGate({ trigger: 'post-apply', now, lastAt: now - 100_000, applyAt: now - 1_000 }), true);
  assert.equal(probeGate({ trigger: 'post-apply', now, lastAt: now - 1_000, applyAt: now - 2_000 }), false);
});

test('D 版本不匹配/不稳定不计数', () => {
  const apply = { at: 1_000_000, version: 'v2' };
  const wrong = [{ pid: 1, version: 'v1', startedAt: 1_100_000 }];
  assert.equal(evaluateCompat({ now: 1_200_000, portOpen: false, stateVerdict: 'ok', app: wrong, apply }).reason, 'version_mismatch');
  const young = [{ pid: 2, version: 'v2', startedAt: 1_190_000 }];
  assert.equal(evaluateCompat({ now: 1_200_000, portOpen: false, stateVerdict: 'ok', app: young, apply }).reason, 'app_not_stable');
  assert.equal(evaluateCompat({ now: 1_200_000, portOpen: true, stateVerdict: 'ok', app: young, apply }).action, 'clear');
});