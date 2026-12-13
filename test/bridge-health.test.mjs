// 补桥可靠性隔离测：全部在临时目录/假端口上做，不重启任何 App、不碰真实安装根。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  probeTcp, scanActivity, evaluateSafety, readRestartHistory,
  launchRestart, resolveTargets, autoRestartArmed,
} from '#delivery/bridge-health.mjs';
import { pendingVersionDirs } from '#delivery/bridge-watch.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVERSE = path.join(REPO, '..', 'reverse-20261101');
const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 隔离合同（与 bridge-mixed / bridge-watch 同一套）：夹具与安装器写面全钉在本任务临时根下。
// 父进程不读 ~/.agent-link 的兼容账，也不往 reverse-20261101/{state,backup} 里落 fixture 记录。
const FIX_ROOT = path.join(REPO, '..', 'tmp', 'agent-link-bridge-mixed-20261118', 'fixtures', 'health');
fs.mkdirSync(FIX_ROOT, { recursive: true });
const PINNED = {
  TEMP: FIX_ROOT,
  TMP: FIX_ROOT,
  AGENT_LINK_HOME: path.join(FIX_ROOT, `home-${process.pid}`),
  QODER_BACKUP_DIR: path.join(FIX_ROOT, `backups-${process.pid}`),
  QODER_ENSURE_STATE_DIR: path.join(FIX_ROOT, `state-${process.pid}`),
};
for (const [k, v] of Object.entries(PINNED)) process.env[k] = v;
fs.mkdirSync(PINNED.AGENT_LINK_HOME, { recursive: true });
after(() => {
  for (const v of Object.values(PINNED)) {
    try { fs.rmSync(v, { recursive: true, force: true }); } catch { /* 留给收尾人工查 */ }
  }
});

function mkTmp(prefix = 'brh-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
/** 端口一律现取现放：不去连真实桥口，也不占固定端口段。 */
async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}
function mkVersion(base, version, withCatalog = true) {
  const ext = path.join(base, '.qoder-versions', version, 'resources', 'extensions');
  fs.mkdirSync(ext, { recursive: true });
  if (withCatalog) {
    fs.writeFileSync(path.join(ext, 'catalog.v1.json'), JSON.stringify({ plugins: [] }, null, 2));
  }
  return ext;
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(150);
  }
}
function readAudit(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
}

test('预置→登记：catalog.v1 + catalog.v2 都备份、都登记，三方 sha 全对', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'base');
  const ext = mkVersion(base, '9.9.9');
  fs.writeFileSync(path.join(ext, 'catalog.v2.json'), JSON.stringify({ plugins: [] }, null, 2));
  const savedBackup = process.env.QODER_BACKUP_DIR;
  try {
    assert.equal(installer.ensureBridgeState(base, { home: PINNED.AGENT_LINK_HOME }).verdict, 'bridge_absent');
    const pre = installer.preseedBridgeAt(base, '9.9.9');
    assert.equal(pre.ok, true, JSON.stringify(pre));
    assert.equal(pre.copied, true);
    assert.equal(pre.files, 3);
    assert.equal(installer.ensureBridgeState(base, { home: PINNED.AGENT_LINK_HOME }).verdict, 'catalog_absent');
    process.env.QODER_BACKUP_DIR = path.join(tmp, 'backups');
    const r = installer.applyBridgeAt(base, { version: '9.9.9' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.backups.length, 2, 'catalog.v1 与 catalog.v2 都应各有一份备份');
    const st = installer.ensureBridgeState(base, { home: PINNED.AGENT_LINK_HOME });
    assert.equal(st.verdict, 'ok');
    assert.equal(st.matched, st.expectedFiles);
    assert.equal(st.catalogs.length, 2);
    assert.ok(st.catalogs.every((c) => c.registered));
    for (const b of r.backups) assert.ok(fs.existsSync(b), b);
  } finally {
    process.env.QODER_BACKUP_DIR = savedBackup; // 回到本文件钉住的 fixture 备份区，别把隔离弄丢
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pendingVersionDirs：catalog 未就绪的新版本目录也能被看见（修竞态的关键）', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'base');
  mkVersion(base, '1.0.0');
  mkVersion(base, '2.0.0', false);
  try {
    assert.deepEqual(installer.versionDirs(base), ['1.0.0']);
    assert.deepEqual(pendingVersionDirs(installer, base), ['2.0.0']);
    const pre = installer.preseedBridgeAt(base, '2.0.0');
    assert.equal(pre.ok, true, JSON.stringify(pre));
    assert.ok(fs.existsSync(path.join(base, '.qoder-versions', '2.0.0', 'resources', 'extensions', 'local.session-bridge', 'dist', 'node', 'main.cjs')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('probeTcp：真监听判 open、关掉后判 down', async () => {
  const srv = net.createServer((s) => s.end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const up = await probeTcp(port);
  assert.equal(up.open, true);
  await new Promise((r) => srv.close(r));
  const down = await probeTcp(port);
  assert.equal(down.open, false);
  assert.ok(down.error);
});

test('scanActivity：近窗写盘算 ACTIVE，全部变旧才算 idle', () => {
  const tmp = mkTmp();
  const dataDir = path.join(tmp, '.qoder-fake');
  const ws = path.join(dataDir, 'projects', 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  const s = path.join(ws, 'session.jsonl');
  fs.writeFileSync(s, '{}\n');
  const target = { name: 'fake', base: tmp, port: 1, product: { dataDir } };
  const now = Date.now();
  const hot = scanActivity(target, { idleMs: 10 * 60 * 1000, now });
  assert.equal(hot.idle, false);
  assert.ok(hot.activeCount >= 1);
  assert.equal(hot.latestFile, s);
  const old = new Date(now - 60 * 60 * 1000);
  fs.utimesSync(s, old, old);
  const cold = scanActivity(target, { idleMs: 10 * 60 * 1000, now });
  assert.equal(cold.idle, true);
  assert.equal(cold.activeCount, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('evaluateSafety：每个事实都能单独拦下重启，全满足才放行', () => {
  const idle = { idle: true, activeCount: 0, latestAgeMs: 600000, idleMs: 600000 };
  const base = { portOpen: false, appCount: 3, pluginReady: true, activity: idle, history: [], now: 1_000_000_000 };
  assert.deepEqual(evaluateSafety(base), []);
  assert.ok(evaluateSafety({ ...base, portOpen: true }).includes('bridge_online'));
  assert.ok(evaluateSafety({ ...base, appCount: 0 }).includes('app_not_running'));
  assert.ok(evaluateSafety({ ...base, pluginReady: false }).includes('plugin_not_ready'));
  assert.ok(evaluateSafety({ ...base, activity: { ...idle, idle: false, activeCount: 2 } }).some((r) => r.startsWith('active_writes')));
  const hist2 = [{ atMs: 999_999_000 }, { atMs: 999_999_500 }];
  assert.ok(evaluateSafety({ ...base, history: hist2 }).some((r) => r.startsWith('restart_budget')));
  const recent = [{ atMs: 1_000_000_000 - 1000 }];
  assert.ok(evaluateSafety({ ...base, history: recent }).some((r) => r.startsWith('restart_cooldown')));
});

test('readRestartHistory：只统计近 1 小时的 launched 记录', () => {
  const tmp = mkTmp();
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  const now = Date.parse('2026-11-14T00:00:00Z');
  const lines = [
    { at: new Date(now - 10 * 60 * 1000).toISOString(), action: 'launched' },
    { at: new Date(now - 70 * 60 * 1000).toISOString(), action: 'launched' },
    { at: new Date(now - 5 * 60 * 1000).toISOString(), action: 'skipped' },
  ];
  fs.writeFileSync(path.join(home, 'run', 'bridge-restart-history.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const rows = readRestartHistory(home, now);
  assert.equal(rows.length, 1);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('launchRestart：安全闸不过时只返回 unsafe，绝不拉起助手', () => {
  const tmp = mkTmp();
  const target = { name: 'fake', base: tmp, port: 1, exe: path.join(tmp, 'nope.exe'), product: { dataDir: tmp } };
  const r = launchRestart(target, { safe: false, reasons: ['active_writes'], app: [{ pid: 1 }] }, { home: tmp });
  assert.equal(r.launched, false);
  assert.equal(r.error, 'unsafe');
  assert.equal(fs.existsSync(path.join(tmp, 'run')), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('默认不自动重启（安全默认）：未设 env 时 autoRestartArmed=false', () => {
  const saved = process.env.AGENT_LINK_BRIDGE_AUTORESTART;
  delete process.env.AGENT_LINK_BRIDGE_AUTORESTART;
  assert.equal(autoRestartArmed(), false);
  process.env.AGENT_LINK_BRIDGE_AUTORESTART = '1';
  assert.equal(autoRestartArmed(), true);
  if (saved == null) delete process.env.AGENT_LINK_BRIDGE_AUTORESTART;
  else process.env.AGENT_LINK_BRIDGE_AUTORESTART = saved;
});

test('resolveTargets：读 AGENT_LINK_REGISTRY_DIR 的假实例，只收盘上存在的安装根', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'base');
  mkVersion(base, '1.0.0');
  const reg = path.join(tmp, 'instances.json');
  fs.writeFileSync(reg, JSON.stringify({
    instances: {
      fake: { kind: 'local-app', port: 65001, installRoot: base, exe: path.join(base, 'Qoder CN.exe') },
      gone: { kind: 'local-app', port: 65002, installRoot: path.join(tmp, 'missing'), exe: null },
      remote: { kind: 'local-app', port: 65003, installRoot: '/opt/Qoder' },
    },
  }));
  const saved = process.env.AGENT_LINK_REGISTRY_DIR;
  process.env.AGENT_LINK_REGISTRY_DIR = reg;
  try {
    const rows = resolveTargets();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, 'fake');
    assert.equal(rows[0].port, 65001);
    assert.equal(rows[0].product.id, 'qoder-cn');
    assert.equal(rows[0].product.dataDir, path.join(os.homedir(), '.qoder-cn'));
  } finally {
    if (saved == null) delete process.env.AGENT_LINK_REGISTRY_DIR;
    else process.env.AGENT_LINK_REGISTRY_DIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bridge-watch 端到端（隔离）：新版本目录先预置，catalog 后到立刻登记', { timeout: 90000 }, async () => {
  const tmp = mkTmp('bw-race-');
  const home = path.join(tmp, 'home');
  const base = path.join(tmp, 'base');
  mkVersion(base, '1.0.0');
  const reg = path.join(tmp, 'instances.json');
  fs.writeFileSync(reg, JSON.stringify({
    instances: { fake: { kind: 'local-app', port: await freePort(), installRoot: base, exe: path.join(base, 'fake', 'Qoder CN.exe') } },
  }));
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  const logFile = path.join(home, 'log', 'bridge-watch.log');
  const auditFile = path.join(home, 'log', 'bridge-watch-audit.jsonl');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(REPO, 'delivery', 'bridge-watch.mjs')], {
    cwd: REPO, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    env: {
      ...process.env,
      AGENT_LINK_HOME: home,
      AGENT_LINK_REGISTRY_DIR: reg,
      AGENT_LINK_REVERSE_DIR: REVERSE,
      AGENT_LINK_BRIDGE_AUTORESTART: '0',
      AGENT_LINK_BASES_ONLY: '1',
      QODER_BACKUP_DIR: path.join(tmp, 'backups'),
      QODER_ENSURE_STATE_DIR: path.join(tmp, 'state'),
      TEMP: tmp,
      TMP: tmp,
    },
  });
  child.unref();
  try {
    await waitFor(() => {
      try { return fs.readFileSync(logFile, 'utf8').includes('进入事件监听'); } catch { return false; }
    }, 25000, '守护进入事件监听');
    assert.equal(installer.ensureBridgeState(base, { home }).verdict, 'ok', '启动时 1.0.0 应已补好');

    // 新版本目录出现但 catalog 还没写：应先看到 version_seen / preseed，并把插件预置进去。
    const ext2 = mkVersion(base, '2.0.0', false);
    await waitFor(() => readAudit(auditFile).find((r) => r.action === 'preseed' && r.version === '2.0.0'), 20000, '预置 2.0.0');
    assert.ok(fs.existsSync(path.join(ext2, 'local.session-bridge', 'dist', 'node', 'main.cjs')), '插件文件应已预置');
    assert.equal(installer.ensureBridgeState(base, { home }).version, '1.0.0', 'catalog 未到前，活的版本仍是 1.0.0');

    // catalog 后到：守护应在短重试窗口里立刻登记，不需要人工 --apply。
    fs.writeFileSync(path.join(ext2, 'catalog.v1.json'), JSON.stringify({ plugins: [] }, null, 2));
    const applyRow = await waitFor(
      () => readAudit(auditFile).find((r) => r.action === 'apply' && r.version === '2.0.0' && r.ok === true),
      25000, 'catalog 到达后自动登记 2.0.0',
    );
    assert.equal(applyRow.verdictBefore, 'catalog_absent');
    const st = installer.ensureBridgeState(base, { home });
    assert.equal(st.version, '2.0.0');
    assert.equal(st.verdict, 'ok');
    assert.equal(st.matched, st.expectedFiles);
  } finally {
    try { fs.closeSync(fd); } catch { /* 已关 */ }
    try { process.kill(child.pid); } catch { /* 已退出 */ }
    const exited = new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) r(true);
      else child.once('exit', () => r(true));
    });
    const gone = await Promise.race([exited, sleep(8000).then(() => false)]);
    assert.equal(gone, true, '自己起的守护子进程必须先真退出，否则删 tmp 只会留残留');
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    assert.equal(fs.existsSync(tmp), false, '本用例 fixture 必须删净');
  }
});