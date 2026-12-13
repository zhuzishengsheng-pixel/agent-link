// mixed 安装布局隔离测：Qoder 更新后 App 从安装根运行、旧 .qoder-versions/<v> 还留在盘上。
// 全部在临时 fixture 里跑，进程证据以参数注入；不碰真实安装根，不启停 App，不重启服务。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVERSE = path.join(REPO, '..', 'reverse-20261101');
// 夹具/备份/state 全归本任务临时根，且经 TEMP/TMP 传给子进程：任何 ensure/check 的写都不落真实目录或仓库。
const FIX_ROOT = path.join(REPO, '..', 'tmp', 'agent-link-bridge-mixed-20261118', 'fixtures');
fs.mkdirSync(FIX_ROOT, { recursive: true });
process.env.TEMP = FIX_ROOT;
process.env.TMP = FIX_ROOT;
process.env.QODER_BACKUP_DIR = path.join(FIX_ROOT, `backups-${process.pid}`);
process.env.QODER_ENSURE_STATE_DIR = path.join(FIX_ROOT, `state-${process.pid}`);
process.env.AGENT_LINK_HOME = path.join(FIX_ROOT, `home-${process.pid}`);
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mixed-'));
const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
const health = await import(pathToFileURL(path.join(REPO, 'delivery', 'bridge-health.mjs')).href);
const watch = await import(pathToFileURL(path.join(REPO, 'delivery', 'bridge-watch.mjs')).href);
const PLUGIN_ID = 'local.session-bridge';
const EXE = 'Qoder.exe';

after(() => {
  for (const p of [TMP_ROOT, process.env.QODER_BACKUP_DIR, process.env.QODER_ENSURE_STATE_DIR, process.env.AGENT_LINK_HOME]) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function tmpDir(name) { return fs.mkdtempSync(path.join(TMP_ROOT, `${name}-`)); }
function touch(p) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'stub'); }
function write(p, o) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2)); }
function mkExt(slotRoot, catalogObj) {
  const p = path.join(slotRoot, 'resources', 'extensions');
  fs.mkdirSync(p, { recursive: true });
  if (catalogObj !== undefined) fs.writeFileSync(path.join(p, 'catalog.v1.json'), JSON.stringify(catalogObj, null, 2));
  return p;
}
function read(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function entryCount(p) { return (read(p).plugins || []).length; }

/**
 * 造 mixed 安装根：根槽自带 resources/extensions（catalog 里没桥）+ 旧版本槽（catalog 里已有桥）。
 * 返回 { base, rootExe, oldExe, rootCatalog, oldCatalog }，exe 只是占位文件，证据靠参数注入。
 */
function mkMixed(dir, { oldSlotHasBridge = true } = {}) {
  const base = path.join(dir, 'Qoder');
  const oldSlot = path.join(base, '.qoder-versions', '0.5.12');
  const rootExt = mkExt(base, { plugins: [] });
  const oldExt = mkExt(oldSlot, { plugins: [] });
  touch(path.join(base, EXE));
  touch(path.join(oldSlot, EXE));
  const r = { base, rootExe: path.join(base, EXE), oldExe: path.join(oldSlot, EXE), rootCatalog: path.join(rootExt, 'catalog.v1.json'), oldCatalog: path.join(oldExt, 'catalog.v1.json') };
  if (oldSlotHasBridge) {
    assert.equal(installer.preseedBridgeAt(base, '0.5.12').ok, true);
    assert.equal(installer.applyBridgeAt(base, { version: '0.5.12' }).ok, true, '旧槽先补好，模拟"更新前一切正常"');
  }
  return r;
}

/** 纯 versioned 安装根：根里没有自带 resources/extensions，只有版本目录。返回该版本槽的 exe 路径。 */
function mkVersioned(base, version = '9.9.9') {
  const slot = path.join(base, '.qoder-versions', version);
  mkExt(slot, { plugins: [] });
  return path.join(slot, EXE);
}

// ---------------------------------------------------------------- 布局发现

test('detectLayout：flat / versioned / mixed 三种，根目录存在本身不算根槽', () => {
  const flat = path.join(tmpDir('flat'), 'App');
  mkExt(flat, { plugins: [] });
  assert.equal(installer.detectLayout(flat).layout, 'flat');

  const ver = path.join(tmpDir('ver'), 'App');
  mkExt(path.join(ver, '.qoder-versions', '0.5.12'), { plugins: [] });
  const vl = installer.detectLayout(ver);
  assert.equal(vl.layout, 'versioned', '只有版本目录时根不算槽（根没有自带 resources/extensions）');
  assert.deepEqual(vl.slots.map((s) => s.id), ['0.5.12']);

  const mixed = path.join(tmpDir('mixed'), 'App');
  mkExt(mixed, { plugins: [] });
  mkExt(path.join(mixed, '.qoder-versions', '0.5.12'), { plugins: [] });
  const ml = installer.detectLayout(mixed);
  assert.equal(ml.layout, 'mixed');
  assert.deepEqual(ml.slots.map((s) => s.id), [null, '0.5.12'], '根槽与版本槽同时被发现');
  assert.equal(ml.slots[0].kind, 'root');
  assert.ok(ml.slots[0].evidence, '根槽必须带自己的安装资源证据');

  assert.equal(installer.detectLayout(path.join(tmpDir('nope'), 'Absent')).layout, 'unknown');
});

test('根槽探测不穿进版本槽：其他槽的扩展根不会混进根槽结果', () => {
  const dir = tmpDir('no-cross');
  const { base, rootCatalog } = mkMixed(dir);
  const roots = installer.discoverExtRoots(base, null).extRoots.map((x) => x.replace(/\\/g, '/'));
  assert.equal(roots.length, 1, JSON.stringify(roots));
  assert.equal(roots[0], path.dirname(rootCatalog).replace(/\\/g, '/'));
  assert.ok(!roots.some((r) => r.includes('.qoder-versions')), '不得穿入其它槽');
});

// ---------------------------------------------------------------- 自动档：证据优先，无证据不猜

test('mixed 无运行证据：pending_evidence，零写入，不退到旧槽伪报正常', () => {
  const dir = tmpDir('no-evidence');
  const { base, rootCatalog, oldCatalog } = mkMixed(dir);
  const before = sha(rootCatalog);
  const st = installer.ensureBridgeState(base);
  assert.equal(st.verdict, 'layout_unknown');
  assert.deepEqual(st.selection, { how: 'unknown', status: 'mixed_evidence_required', mode: 'none', reason: 'mixed_layout_needs_running_exe_evidence', evidence: null });
  assert.equal(st.authorization.decision, 'pending_evidence');
  assert.equal(st.authorization.allowed, false);
  const r = installer.applyBridgeAt(base);
  assert.equal(r.ok, false);
  assert.equal(r.authorization.decision, 'pending_evidence', 'apply 只认同一个决定，不再自己拼 slot_unknown');
  assert.equal(r.errors.length, 1, JSON.stringify(r.errors));
  assert.equal(sha(rootCatalog), before, '没有证据时一个字都不许写');
  assert.equal(fs.existsSync(path.join(path.dirname(rootCatalog), PLUGIN_ID)), false);
  assert.equal(entryCount(oldCatalog), 1, '旧槽也不该被动');
});

test('mixed + 根 exe 证据：选根槽并把桥补进根槽', () => {
  const dir = tmpDir('root-evidence');
  const { base, rootExe, rootCatalog } = mkMixed(dir);
  const st = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(st.slotKind, 'root');
  assert.equal(st.selection.status, 'running_exe_matched');
  assert.equal(st.selection.mode, 'runtime_evidence');
  assert.equal(st.verdict, 'bridge_absent', '桥跑在根槽，根槽没插件 ⇒ 这正是原来漏掉的故障');
  assert.equal(st.authorization.decision, 'selected', 'explicit 之外只有运行 exe 证据能开写；没桥就不算 ready');

  const r = installer.applyBridgeAt(base, { runningExes: [rootExe] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.authorization.decision, 'selected');
  assert.equal(r.sameSelection, true, '写后复验必须回到同一个选定槽');
  assert.equal(r.verify.decision, 'selected_ready', '复验：证据证明的槽 + 就绪证明 ⇒ selected_ready');
  const after = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(after.verdict, 'ok');
  assert.equal(after.version, null);
  assert.equal(after.authorization.decision, 'selected_ready');
  assert.ok(read(rootCatalog).plugins.some((p) => p.id === PLUGIN_ID), '根 catalog 应登记桥');
});

test('mixed + 旧槽 exe 证据：只动旧槽，根槽零写入', () => {
  const dir = tmpDir('old-evidence');
  const { base, oldExe, rootCatalog, oldCatalog } = mkMixed(dir);
  const rootBefore = sha(rootCatalog);
  const st = installer.ensureBridgeState(base, { runningExes: [oldExe] });
  assert.equal(st.slotKind, 'version');
  assert.equal(st.version, '0.5.12');
  assert.equal(st.verdict, 'ok', 'App 真跑在旧槽 ⇒ 旧槽 ok 就是实况，不是伪报');
  assert.equal(st.authorization.decision, 'selected_ready');
  const r = installer.applyBridgeAt(base, { runningExes: [oldExe] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.verify.decision, 'selected_ready');
  assert.equal(sha(rootCatalog), rootBefore, '根槽 catalog 不得被顺带改写');
  assert.equal(fs.existsSync(path.join(path.dirname(rootCatalog), PLUGIN_ID)), false);
  assert.ok(oldExe);
});

test('冲突证据（根槽与版本槽同时在跑）：报 unknown 且零写入', () => {
  const dir = tmpDir('conflict');
  const { base, rootExe, oldExe, rootCatalog } = mkMixed(dir);
  const before = sha(rootCatalog);
  const sel = installer.selectSlot(base, { runningExes: [rootExe, oldExe] });
  assert.equal(sel.unknown, true);
  assert.equal(sel.status, 'running_exe_conflict');
  assert.equal(sel.mode, 'none');
  assert.match(sel.reason, /conflicting_running_exe_evidence/);
  assert.equal(installer.authorizeSlotSelection(sel, 'apply').decision, 'rejected_ambiguous');
  const st = installer.ensureBridgeState(base, { runningExes: [rootExe, oldExe] });
  assert.equal(st.authorization.decision, 'rejected_ambiguous');
  const r = installer.applyBridgeAt(base, { runningExes: [rootExe, oldExe] });
  assert.equal(r.ok, false);
  assert.equal(r.authorization.decision, 'rejected_ambiguous');
  assert.equal(r.errors.length, 1, JSON.stringify(r.errors));
  assert.equal(sha(rootCatalog), before);
});

test('exe 归槽取最深前缀：版本槽的 exe 不被根槽吞掉', () => {
  const dir = tmpDir('deepest');
  const { base, rootExe, oldExe } = mkMixed(dir);
  const l = installer.detectLayout(base);
  assert.equal(installer.slotForExe(l, rootExe).kind, 'root');
  assert.equal(installer.slotForExe(l, oldExe).kind, 'version');
  assert.equal(installer.slotForExe(l, 'C:/Elsewhere/Qoder.exe'), null, '安装根外的 exe 不构成证据');
});

// ---------------------------------------------------------------- null / undefined / 显式选槽

test('null=显式根槽，undefined=自动；不存在的版本明确报错', () => {
  const dir = tmpDir('null-vs-undef');
  const { base, rootExe } = mkMixed(dir);
  assert.equal(installer.selectSlot(base, { version: null }).slot.kind, 'root');
  assert.equal(installer.selectSlot(base, { version: null }).status, 'selected_pending');
  assert.equal(installer.selectSlot(base, { version: null }).mode, 'explicit');
  assert.equal(installer.slotRootOf(base, null), installer.detectLayout(base).rootSlot.root, 'null 必须落在根槽自己的资源目录');
  assert.equal(installer.slotRootOf(base, undefined), null, 'undefined 走自动档：mixed 无证据 ⇒ 不选任何槽');
  assert.equal(installer.selectSlot(base, { version: undefined }).status, 'mixed_evidence_required', 'undefined 走自动档');
  const missing = installer.selectSlot(base, { version: '9.9.9' });
  assert.equal(missing.slot, null);
  assert.equal(missing.status, 'install_layout_not_recognized');
  assert.equal(missing.mode, 'none', '点名落空就没有选择权：how 记下来源是 explicit，mode 不给授权');
  assert.match(missing.reason, /^slot_absent:/);
  assert.equal(installer.authorizeSlotSelection(missing, 'apply').decision, 'rejected_not_applicable');
  // 纯 versioned 里没有根槽：显式 null 要报"根槽不存在"，不能悄悄挑一个版本槽
  const vdir = tmpDir('purever');
  const vbase = path.join(vdir, 'App');
  mkExt(path.join(vbase, '.qoder-versions', '1.0.0'), { plugins: [] });
  const s = installer.selectSlot(vbase, { version: null });
  assert.equal(s.slot, null);
  assert.equal(s.reason, 'root_slot_absent');
  assert.equal(installer.preseedBridgeAt(vbase, null).ok, false, '显式点名不存在的根槽 ⇒ 预置也不写');
  assert.equal(installer.preseedBridgeAt(vbase, null).authorization.decision, 'rejected_not_applicable');
  assert.ok(rootExe);
});

test('纯 versioned 无证据仍沿用旧契约：最新就绪槽 + pending，不因新逻辑变瞎', () => {
  const dir = tmpDir('versioned-contract');
  const base = path.join(dir, 'App');
  for (const v of ['v1', 'v2']) mkExt(path.join(base, '.qoder-versions', v), { plugins: [] });
  mkExt(path.join(base, '.qoder-versions', 'v3'), undefined); // 解包中：还没有 catalog
  const r = installer.applyBridgeAt(base, { runningVersion: 'v1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.authorization.status, 'running_exe_matched');
  assert.equal(r.authorization.decision, 'selected');
  const bySlot = Object.fromEntries(r.targets.map((t) => [t.version, t]));
  assert.equal(bySlot.v1.verdict, 'ok');
  assert.equal(bySlot.v2.verdict, 'ok', '最新就绪槽照旧一起补');
  assert.equal(bySlot.v3.status, 'pending_catalog');
});

// ---------------------------------------------------------------- catalog 缺失 / 未知

test('根槽 catalog 缺失：catalog_absent，预置只放插件不建 catalog', () => {
  const dir = tmpDir('no-catalog');
  const base = path.join(dir, 'App');
  const rootExt = path.join(base, 'resources', 'extensions');
  fs.mkdirSync(rootExt, { recursive: true });
  mkExt(path.join(base, '.qoder-versions', '0.5.12'), { plugins: [] });
  const rootExe = path.join(base, EXE);
  touch(rootExe);
  const st = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(st.slotKind, 'root');
  assert.equal(st.verdict, 'catalog_absent');
  const r = installer.applyBridgeAt(base, { runningExes: [rootExe] });
  assert.equal(r.targets.find((t) => t.version === null).status, 'pending_catalog');
  assert.equal(fs.existsSync(path.join(rootExt, 'catalog.v1.json')), false, '不许凭空造 catalog');
});

test('根槽未知 schema：schema_unknown 且零写入', () => {
  const dir = tmpDir('unknown-schema');
  const base = path.join(dir, 'App');
  const rootExt = mkExt(base, undefined);
  fs.writeFileSync(path.join(rootExt, 'catalog.v1.json'), '{"weird":true,"items":[1,2]}');
  mkExt(path.join(base, '.qoder-versions', '0.5.12'), { plugins: [] });
  const rootExe = path.join(base, EXE);
  touch(rootExe);
  const before = fs.readFileSync(path.join(rootExt, 'catalog.v1.json'));
  const st = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(st.verdict, 'schema_unknown');
  const r = installer.applyBridgeAt(base, { runningExes: [rootExe] });
  assert.equal(r.ok, false);
  assert.equal(Buffer.compare(before, fs.readFileSync(path.join(rootExt, 'catalog.v1.json'))), 0);
});

test('mixed fail-closed：缺运行证据时整链零写入，只报待取证', () => {
  const dir = tmpDir('fail-closed');
  const { base, rootExe, rootCatalog } = mkMixed(dir);
  const snap = () => {
    const m = new Map();
    const stack = [dir];
    while (stack.length) {
      const d = stack.pop();
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) stack.push(p); else m.set(norm(p), sha(p).slice(0, 12));
      }
    }
    return m;
  };
  const diff = (a, b) => {
    const rows = [];
    for (const [p, h] of b) if (a.get(p) !== h) rows.push(`${a.has(p) ? 'changed' : 'added'} ${p}`);
    for (const p of a.keys()) if (!b.has(p)) rows.push(`removed ${p}`);
    return rows;
  };
  const before = snap();

  // 只读探测：槽位没证明时不报任何伪 ok
  const st = installer.ensureBridgeState(base);
  assert.equal(st.layout, 'mixed');
  assert.equal(st.authorization.allowed, false);
  assert.equal(st.authorization.decision, 'pending_evidence');
  assert.equal(st.verdict, 'layout_unknown');
  assert.equal(st.slotKind, null, '没证明就没有选定槽');
  assert.equal(st.selection.status, 'mixed_evidence_required');
  assert.equal(st.selection.mode, 'none');
  assert.deepEqual(diff(before, snap()), [], 'ensure 是只读的');

  // 写入口在没有授权时一律拒，并且拒完不留半成品
  const pre = installer.preseedBridgeAt(base);
  assert.equal(pre.authorization.allowed, false);
  assert.equal(pre.authorization.decision, 'pending_evidence');
  assert.equal(pre.ok, false);
  const r = installer.applyBridgeAt(base);
  assert.equal(r.authorization.decision, 'pending_evidence');
  assert.equal(r.ok, false);
  assert.ok(r.errors.every((e) => e.startsWith('pending_evidence:')), JSON.stringify(r.errors));
  assert.deepEqual(diff(before, snap()), [], '缺证据时 mixed 必须零写入：一个字节都不许变');
  assert.equal(entryCount(rootCatalog), 0, '根槽 catalog 未被登记');

  // 消费端同一结论：不自动补桥、不给启动候选、不许重启
  const target = { base, name: 'fake-mixed', port: 47997 };
  const p = health.pluginState(installer, target, { runningExes: [] });
  assert.equal(p.authorized, false);
  assert.equal(p.decision, 'pending_evidence');
  assert.equal(p.ready, false);
  assert.equal(watch.decideRepair(p.latest), null);
  const launch = health.chooseLaunchExe({ layout: st.layout, rootExe, newestExe: null, authorization: p.auth });
  assert.equal(launch.exe, null);
  assert.equal(launch.source, null);
  assert.equal(launch.blocked, 'slot_pending_evidence');
  assert.deepEqual(diff(before, snap()), [], '取证判定本身也不许写盘');
});

// ---------------------------------------------------------------- R2：状态表（decision × ready × 自愈 × 启动）

test('状态表：同一份授权结论驱动四列——决策、就绪、守护是否补桥、启动是否放行', () => {
  const rows = [];
  const mk = (label, build, evidence, want) => rows.push({ label, build, evidence, want });

  mk('正向：mixed + 根 exe 证据且根槽已补好', (dir) => {
    const f = mkMixed(dir);
    assert.equal(installer.applyBridgeAt(f.base, { runningExes: [f.rootExe] }).ok, true);
    return f;
  }, (f) => ({ runningExes: [f.rootExe] }), { decision: 'selected_ready', status: 'running_exe_matched', mode: 'runtime_evidence', ready: true, repair: null, launch: 'running-exe' });

  mk('无证据：mixed 只有目录结构', (dir) => mkMixed(dir), () => ({}),
    { decision: 'pending_evidence', status: 'mixed_evidence_required', mode: 'none', ready: false, repair: null, launch: null });

  mk('冲突：根槽与版本槽的 exe 同时在跑', (dir) => mkMixed(dir), (f) => ({ runningExes: [f.rootExe, f.oldExe] }),
    { decision: 'rejected_ambiguous', status: 'running_exe_conflict', mode: 'none', ready: false, repair: null, launch: null });

  mk('资源暂缺：根 exe 在跑但根 resources 被整目录换掉', (dir) => {
    const f = mkMixed(dir);
    fs.rmSync(path.join(f.base, 'resources', 'extensions'), { recursive: true, force: true });
    return f;
  }, (f) => ({ runningExes: [f.rootExe] }),
    { decision: 'rejected_ambiguous', status: 'running_exe_not_resolved', mode: 'none', ready: false, repair: null, launch: null });

  mk('安装根不可识别：目录根本不存在', (dir) => ({ base: path.join(dir, 'NoSuchInstall'), rootExe: path.join(dir, 'NoSuchInstall', EXE), oldExe: null }), () => ({}),
    { decision: 'rejected_not_applicable', status: 'install_layout_not_recognized', mode: 'none', ready: false, repair: null, launch: null });

  mk('旧契约：flat 单槽无运行证据', (dir) => {
    const base = path.join(dir, 'flat');
    mkExt(base, { plugins: [] });
    touch(path.join(base, EXE));
    return { base, rootExe: path.join(base, EXE), oldExe: null };
  }, () => ({}), { decision: 'selected', status: 'selected_pending', mode: 'layout_default', ready: false, repair: 'selected', launch: 'flat-root-exe' });

  mk('旧契约：versioned 单槽无运行证据', (dir) => {
    const base = path.join(dir, 'ver');
    const exe = mkVersioned(base);
    return { base, rootExe: exe, oldExe: exe };
  }, () => ({}), { decision: 'selected', status: 'selected_pending', mode: 'layout_default', ready: false, repair: 'selected', launch: 'version-scan-newest' });

  for (const [i, r] of rows.entries()) {
    const dir = tmpDir(`table-${i}`);
    const fixture = r.build(dir);
    const ev = r.evidence(fixture);
    const target = { base: fixture.base, name: `tbl-${i}`, port: 47950 + i };
    const p = health.pluginState(installer, target, ev);
    assert.equal(p.decision, r.want.decision, `${r.label}｜decision`);
    assert.equal(p.status, r.want.status, `${r.label}｜status`);
    assert.equal(p.mode, r.want.mode, `${r.label}｜mode`);
    assert.equal(p.ready, r.want.ready, `${r.label}｜ready`);
    assert.equal(watch.decideRepair(p.latest), r.want.repair, `${r.label}｜守护自愈`);
    const launch = health.chooseLaunchExe({
      layout: p.latest.layout, rootExe: fixture.rootExe, newestExe: fixture.oldExe,
      runningExes: ev.runningExes || [], authorization: p.auth,
    });
    if (r.want.launch) {
      assert.equal(launch.blocked, null, `${r.label}｜启动应放行`);
      assert.equal(launch.source, r.want.launch, `${r.label}｜启动来源`);
    } else {
      assert.equal(launch.exe, null, `${r.label}｜不许给启动候选`);
      assert.equal(launch.blocked, `slot_${p.decision}`, `${r.label}｜启动拦在和授权同一个结论上`);
    }
  }
});

// ---------------------------------------------------------------- 写集与幂等

test('mixed 默认写集不因根槽扩大：preseedAllSlots/revert 不点根槽名就不碰它', () => {
  const dir = tmpDir('write-set');
  const { base, rootExe, oldExe, rootCatalog } = mkMixed(dir);
  const rootExt = path.dirname(rootCatalog);
  const before = sha(rootCatalog);
  const rows = installer.preseedAllSlots(base);
  assert.deepEqual(rows.map((x) => x.version), ['0.5.12'], '默认只预置版本槽');
  assert.deepEqual([...new Set(rows.map((x) => x.authorization.decision))], ['selected'], '显式点名=explicit 授权');
  assert.equal(fs.existsSync(path.join(rootExt, PLUGIN_ID)), false);
  assert.equal(sha(rootCatalog), before);
  const withRoot = installer.preseedAllSlots(base, { includeRoot: true });
  assert.deepEqual(withRoot.map((x) => x.version), [null, '0.5.12']);
  assert.equal(fs.existsSync(path.join(rootExt, PLUGIN_ID)), true, '点名要根槽才写');
  // 撤销同样是写操作：mixed 没有证据就零撤，不许靠"默认排除根槽"绕过去
  const auto = installer.revertBridgeAt(base);
  assert.equal(auto.authorization.decision, 'pending_evidence');
  assert.deepEqual(auto.rows, [], '没证明就没有可撤销的槽');
  assert.equal(fs.existsSync(path.join(rootExt, PLUGIN_ID)), true);
  const rv = installer.revertBridgeAt(base, { runningExes: [oldExe] });
  assert.equal(rv.authorization.decision, 'selected');
  assert.deepEqual(rv.rows.map((x) => x.version), ['0.5.12'], '撤销同样不动默认写集之外的根槽');
  assert.equal(fs.existsSync(path.join(rootExt, PLUGIN_ID)), true, '根槽插件仍在');
  const rvRoot = installer.revertBridgeAt(base, { version: null });
  assert.deepEqual(rvRoot.rows.map((x) => x.version), [null]);
  assert.equal(fs.existsSync(path.join(rootExt, PLUGIN_ID)), false);
  assert.ok(rootExe);
});

test('重复 apply 零新增条目、catalog 内容不变', () => {
  const dir = tmpDir('idempotent');
  const { base, rootExe, rootCatalog } = mkMixed(dir);
  assert.equal(installer.applyBridgeAt(base, { runningExes: [rootExe] }).ok, true);
  const sha1 = sha(rootCatalog);
  const n1 = entryCount(rootCatalog);
  const again = installer.applyBridgeAt(base, { runningExes: [rootExe] });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(sha(rootCatalog), sha1, '重复 apply 不该改动 catalog 内容');
  assert.equal(entryCount(rootCatalog), n1, '不得出现重复条目');
  assert.equal(installer.ensureBridgeState(base, { runningExes: [rootExe] }).verdict, 'ok');
});

test('两个安装根互不串写：各自证据只作用自己的槽', () => {
  const dirA = tmpDir('instA');
  const dirB = tmpDir('instB');
  const A = mkMixed(dirA);
  const B = mkMixed(dirB);
  const bRootBefore = sha(B.rootCatalog);
  const bOldBefore = sha(B.oldCatalog);
  assert.equal(installer.applyBridgeAt(A.base, { runningExes: [A.rootExe] }).ok, true);
  assert.ok(read(A.rootCatalog).plugins.some((p) => p.id === PLUGIN_ID));
  assert.equal(sha(B.rootCatalog), bRootBefore, 'B 的根 catalog 不受 A 影响');
  assert.equal(sha(B.oldCatalog), bOldBefore, 'B 的旧槽不受 A 影响');
  assert.equal(installer.ensureBridgeState(B.base, { runningExes: [B.rootExe] }).verdict, 'bridge_absent', 'B 仍是没桥的根槽');
});

test('资源被整目录替换后重新发现：根没了资源就退回 versioned，重建又变回 mixed', () => {
  const dir = tmpDir('replace');
  const { base, rootCatalog, rootExe } = mkMixed(dir);
  assert.equal(installer.applyBridgeAt(base, { runningExes: [rootExe] }).ok, true);
  const rootExt = path.dirname(rootCatalog);
  fs.rmSync(rootExt, { recursive: true, force: true }); // 更新器把根资源整目录换掉
  const l1 = installer.detectLayout(base);
  assert.equal(l1.layout, 'versioned', '根槽资源证据没了就不该再算根槽');
  mkExt(base, { plugins: [] });
  const l2 = installer.detectLayout(base);
  assert.equal(l2.layout, 'mixed');
  assert.equal(l2.slots[0].kind, 'root');
  // 替换后的根槽是"没桥"的，必须被读路径重新看见，而不是沿用上一次结论
  assert.equal(installer.ensureBridgeState(base, { runningExes: [path.join(base, EXE)] }).verdict, 'bridge_absent');
});

// ---------------------------------------------------------------- 消费端合同

test('bridge-health.pluginState 把运行证据透传给同一选槽入口，且缺证据时不报 ready', () => {
  const dir = tmpDir('consumer');
  const { base, rootExe, oldExe } = mkMixed(dir);
  const seen = [];
  const stub = { ensureBridgeState: (b, opts) => { seen.push(opts); return installer.ensureBridgeState(b, opts); } };
  const target = { base, name: 'stub', port: 47999 };

  const noEv = health.pluginState(stub, target, { runningExes: [] });
  assert.equal(noEv.ready, false, 'mixed 无证据不许判 ready');
  assert.equal(noEv.authorized, false);
  assert.equal(noEv.decision, 'pending_evidence');
  assert.match(noEv.why, /status=mixed_evidence_required/);
  assert.match(noEv.why, /mixed_layout_needs_running_exe_evidence/);

  const rootRun = health.pluginState(stub, target, { runningExes: [rootExe] });
  assert.equal(rootRun.latest.slotKind, 'root', '证据必须原样传到安装器');
  assert.equal(seen.at(-1).runningExes[0], rootExe);

  const oldRun = health.pluginState(stub, target, { runningExes: [oldExe] });
  assert.equal(oldRun.ready, true, 'App 真跑在旧槽时旧槽 ok 就是实况');
  assert.equal(oldRun.authorized, true);
  assert.equal(oldRun.decision, 'selected_ready');
  assert.equal(oldRun.latest.version, '0.5.12');

  // 老调用形态（第三个参数直接给版本字符串）不能被打断
  const legacy = health.pluginState(stub, target, '0.5.12');
  assert.equal(legacy.latest.version, '0.5.12');
});

// ---------------------------------------------------------------- R2：证据在但槽认不出

test('有运行证据但槽认不出 ≠ 没有证据：不许退 single/newest-ready/runningVersion', () => {
  const dir = tmpDir('unresolved');
  const base = path.join(dir, 'App');
  const oldExt = mkExt(path.join(base, '.qoder-versions', 'old'), { plugins: [] });
  const oldCatalog = path.join(oldExt, 'catalog.v1.json');
  const oldExe = path.join(base, '.qoder-versions', 'old', EXE);
  touch(path.join(base, EXE));
  touch(oldExe);
  // 根 exe 在跑但根没有资源（更新中 resources 被整目录换掉）
  const s1 = installer.selectSlot(base, { runningExes: [path.join(base, EXE)] });
  assert.equal(s1.slot, null);
  assert.equal(s1.unknown, true);
  assert.equal(s1.status, 'running_exe_not_resolved');
  assert.equal(s1.mode, 'none');
  assert.equal(s1.reason, 'running_exe_slot_unresolved');
  assert.equal(installer.authorizeSlotSelection(s1, 'apply').decision, 'rejected_ambiguous');
  // 同一场景再带上旧槽版本号，也不能被旧槽翻案
  const s2 = installer.selectSlot(base, { runningExes: [path.join(base, EXE)], runningVersion: 'old' });
  assert.equal(s2.slot, null);
  assert.equal(s2.reason, 'running_exe_slot_unresolved');
  const r = installer.applyBridgeAt(base, { runningExes: [path.join(base, EXE)], runningVersion: 'old' });
  assert.equal(r.ok, false);
  assert.equal(r.authorization.decision, 'rejected_ambiguous');
  assert.equal(fs.existsSync(path.join(oldExt, PLUGIN_ID)), false, '残局下旧槽也不许被顺带补桥');
  assert.equal(entryCount(oldCatalog), 0);
  // 真正没有证据（空列表）时纯 versioned 旧契约不变
  const s3 = installer.selectSlot(base, { runningExes: [] });
  assert.equal(s3.slot.id, 'old');
  assert.equal(s3.status, 'selected_pending');
  assert.equal(s3.mode, 'layout_default');
  assert.equal(installer.authorizeSlotSelection(s3, 'apply').decision, 'selected');
});

test('mixed 根资源移除→恢复全链路：移除期零写不误选旧槽，恢复后只补根槽且启动候选同槽', () => {
  const dir = tmpDir('gap-restore');
  const { base, rootExe, oldExe, oldCatalog } = mkMixed(dir);
  const rootExt = path.join(base, 'resources', 'extensions');
  const rootCatalog = path.join(rootExt, 'catalog.v1.json');
  const oldSha = sha(oldCatalog);
  // ① 更新中：根 resources 整目录暂缺，App 仍从根 exe 跑（有 exe 证据，缺的是资源槽）
  fs.rmSync(path.join(base, 'resources'), { recursive: true, force: true });
  const gapSel = installer.selectSlot(base, { runningExes: [rootExe] });
  assert.equal(gapSel.status, 'running_exe_not_resolved');
  assert.equal(gapSel.reason, 'running_exe_slot_unresolved', '暂缺资源不能退旧槽');
  const gap = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(gap.verdict, 'layout_unknown');
  assert.equal(gap.authorization.decision, 'rejected_ambiguous');
  const oldExt = path.dirname(oldCatalog);
  const gapApply = installer.applyBridgeAt(base, { runningExes: [rootExe] });
  assert.equal(gapApply.ok, false);
  assert.equal(gapApply.authorization.decision, 'rejected_ambiguous');
  assert.deepEqual(gapApply.targets, [], '证据认不出的空窗不得产生任何写目标');
  assert.equal((gapApply.snapshots || []).length, 0, '零快照=零复制');
  assert.equal(fs.existsSync(path.join(base, 'resources')), false, '不许凭空造出根 resources 当已恢复');
  assert.equal(fs.existsSync(path.join(oldExt, PLUGIN_ID)), true, '旧槽原有插件目录保持原样（不是被写过）');
  assert.equal(sha(oldCatalog), oldSha, '暂缺期旧槽 catalog 一字不动');
  // ② 恢复：根资源回来了（catalog 空、没桥）⇒ 同一入口自动回到根槽
  mkExt(base, { plugins: [] });
  const back = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(back.slotKind, 'root');
  assert.equal(back.verdict, 'bridge_absent');
  assert.equal(back.authorization.decision, 'selected', '恢复后证据重新指到根槽，但还没就绪');
  const r = installer.applyBridgeAt(base, { runningExes: [rootExe] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sameSelection, true);
  assert.equal(r.verify.decision, 'selected_ready');
  assert.ok(r.targets.some((t) => t.version === null && t.copied > 0), '恢复后必须真的把文件复制进根槽');
  const done = installer.ensureBridgeState(base, { runningExes: [rootExe] });
  assert.equal(done.verdict, 'ok');
  assert.equal(done.version, null, '复验仍停在根槽，不许滑回版本槽');
  assert.equal(done.authorization.decision, 'selected_ready');
  assert.equal(sha(oldCatalog), oldSha, '全程旧槽 catalog 未被动过');
  // ③ 启动候选跟着同一个证据槽走：空窗期 blocked，恢复后才拿到根 exe
  const blocked = health.chooseLaunchExe({ layout: 'versioned', rootExe, newestExe: oldExe, runningExes: [rootExe], authorization: gap.authorization });
  assert.equal(blocked.exe, null);
  assert.equal(blocked.blocked, 'slot_rejected_ambiguous');
  const launch = health.chooseLaunchExe({ layout: 'mixed', rootExe, newestExe: oldExe, runningExes: [rootExe], authorization: done.authorization });
  assert.equal(launch.source, 'running-exe');
  assert.equal(launch.blocked, null);
  assert.equal(norm(launch.exe), norm(rootExe), '启动候选=证据指向的根 exe');
});

function norm(p) { return String(p).replace(/\\/g, '/').replace(/\/+$/, ''); }

// ---------------------------------------------------------------- R2：消费端不得用别的槽翻案

test('pluginState：只消费安装器的授权结论，不许自己拿 verdict/layout 翻案', () => {
  const dir = tmpDir('no-override');
  const { base, rootExe, oldExe } = mkMixed(dir);
  const target = { base, name: 'stub', port: 47998 };
  const mkFake = (sel, verdict, version, slotKind) => ({
    ensureBridgeState: () => {
      const selection = installer.selectionView(sel);
      return {
        base, layout: sel.layout, version, slotKind, catalogs: [], expectedFiles: 3, matched: 0, verdict,
        selection, authorization: installer.authorizeSlotSelection(sel, 'read', { ready: verdict === 'ok' }),
      };
    },
  });
  // ① 冲突证据：证据指向两个槽，装到哪都算伪报
  const conflict = installer.selectSlot(base, { runningExes: [rootExe, oldExe] });
  const p1 = health.pluginState(mkFake(conflict, 'ok', '0.5.12', 'version'), target, { runningExes: [rootExe, oldExe] });
  assert.equal(p1.authorized, false);
  assert.equal(p1.decision, 'rejected_ambiguous');
  assert.match(p1.why, /conflicting_running_exe_evidence/);
  // ② 显式点名根槽但根槽没桥：另一个槽的 ok 不算 ready（就绪只看被点名的那个槽）
  const explicit = installer.selectSlot(base, { version: null });
  const p2 = health.pluginState(mkFake(explicit, 'bridge_absent', null, 'root'), target, { runningVersion: '0.5.12' });
  assert.equal(p2.ready, false);
  assert.equal(p2.authorized, true);
  assert.equal(p2.decision, 'selected');
  // ③ 布局不可识别：既没授权也没就绪
  const unknownSel = installer.selectSlot(path.join(dir, 'Absent'));
  const p3 = health.pluginState(mkFake(unknownSel, 'layout_unknown', null, null), target, { runningVersion: '0.5.12' });
  assert.equal(p3.ready, false);
  assert.equal(p3.authorized, false);
  assert.equal(p3.decision, 'rejected_not_applicable');
  // ④ 反向对照：证据槽自己 ok 才算 selected_ready
  const matched = installer.selectSlot(base, { runningExes: [rootExe] });
  const p4 = health.pluginState(mkFake(matched, 'ok', null, 'root'), target, { runningExes: [rootExe] });
  assert.equal(p4.ready, true);
  assert.equal(p4.authorized, true);
  assert.equal(p4.decision, 'selected_ready');
});

// ---------------------------------------------------------------- R2：状态层不把「没核到安装」当「插件坏」

test('bridgeStatusAll：mixed 槽位没证明时端口关=install_unverified、端口开=online_unverified，都不许自动重启', async () => {
  const dir = tmpDir('status');
  const { base } = mkMixed(dir);
  const reg = path.join(dir, 'instances.json');
  const net = await import('node:net');
  // 端口号现取现还，避免撞机上别的监听；夹具端口从没被真服务占用过
  const port = await new Promise((res, rej) => {
    const p = net.createServer();
    p.once('error', rej);
    p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => res(n)); });
  });
  write(reg, { instances: { fake: { kind: 'local-app', port, installRoot: base, exe: path.join(base, EXE) } } });
  const savedReg = process.env.AGENT_LINK_REGISTRY_DIR;
  process.env.AGENT_LINK_REGISTRY_DIR = reg;
  const seen = [];
  // 假安装器只演示合同字段：真机证据（本夹具里没有安装内进程）永远走 pending_evidence 分支
  const fakeInstaller = {
    ensureBridgeState: (b, o = {}) => {
      seen.push({ runningExes: (o.runningExes || []).length, runningVersion: o.runningVersion ?? null });
      const rootEvidence = (o.runningExes || []).some((e) => norm(e) === norm(base));
      const sel = {
        base: b, layout: 'mixed', slots: [], slot: rootEvidence ? { id: null, kind: 'root' } : null,
        how: rootEvidence ? 'evidence' : 'unknown',
        status: rootEvidence ? 'running_exe_matched' : 'mixed_evidence_required',
        mode: rootEvidence ? 'runtime_evidence' : 'none',
        reason: rootEvidence ? null : 'mixed_layout_needs_running_exe_evidence', unknown: !rootEvidence,
      };
      return {
        base: b, layout: 'mixed', version: rootEvidence ? null : '0.5.12', slotKind: rootEvidence ? 'root' : 'version',
        catalogs: [], expectedFiles: 3, matched: rootEvidence ? 3 : 0,
        selection: installer.selectionView(sel),
        authorization: installer.authorizeSlotSelection(sel, 'read', { ready: rootEvidence }),
        verdict: rootEvidence ? 'ok' : 'layout_unknown',
        reason: rootEvidence ? null : 'mixed 布局没有运行 exe 证据',
      };
    },
  };
  try {
    const closed = await health.bridgeStatusAll({ installer: fakeInstaller, home: path.join(dir, 'home'), write: false, now: Date.now() });
    const row = closed.targets.find((x) => x.name === 'fake');
    assert.equal(row.state, 'install_unverified', JSON.stringify(row));
    assert.equal(row.portOpen, false);
    assert.equal(row.plugin.layout, 'mixed');
    assert.equal(row.plugin.decision, 'pending_evidence');
    assert.equal(row.plugin.selection.status, 'mixed_evidence_required');
    assert.equal(row.plugin.selection.mode, 'none');
    assert.equal(row.selfHeal.safeNow, false);
    assert.ok(row.selfHeal.blockers.includes('install_unverified'));
    assert.match(row.reason, /槽位没证明（decision=pending_evidence status=mixed_evidence_required mode=none，mixed_layout_needs_running_exe_evidence）/);

    const server = net.createServer();
    await new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', res); });
    try {
      const open = await health.bridgeStatusAll({ installer: fakeInstaller, home: path.join(dir, 'home'), write: false, now: Date.now() });
      const o = open.targets.find((x) => x.name === 'fake');
      assert.equal(o.portOpen, true);
      // 桥口在听但槽没证明：既不叫 loaded，也不叫插件坏
      assert.equal(o.state, 'online_unverified', JSON.stringify(o));
      assert.equal(o.plugin.decision, 'pending_evidence');
      assert.equal(o.launch.exe, null);
      assert.equal(o.launch.blocked, 'slot_pending_evidence');
      assert.equal(o.selfHeal.safeNow, false);
      assert.match(o.reason, /先取证再判插件/);
      assert.ok(seen.length >= 2, '端口开着也要取证，不许直接放弃安装核对');
    } finally {
      server.close();
    }
  } finally {
    if (savedReg == null) delete process.env.AGENT_LINK_REGISTRY_DIR; else process.env.AGENT_LINK_REGISTRY_DIR = savedReg;
  }
});

// ---------------------------------------------------------------- R2：启动候选与安装选择一致

test('chooseLaunchExe：启动候选只认同一个授权结论，没授权就不给 exe', () => {
  const dir = tmpDir('launch');
  const { base, rootExe, oldExe } = mkMixed(dir);
  const vbase = path.join(dir, 'v-only'); // 只有版本槽的安装：根里的 exe 归属不到槽
  const vNewest = mkVersioned(vbase);
  const gapDir = tmpDir('launch-gap'); // 更新中根 resources 被整目录换掉：exe 在根内但认不出槽
  const gap = mkMixed(gapDir);
  fs.rmSync(path.join(gap.base, 'resources', 'extensions'), { recursive: true, force: true });
  const registered = oldExe; // 注册表停在旧槽——最常见的情形
  const auth = (b, opts) => installer.authorizeSlotSelection(installer.selectSlot(b, opts), 'health');
  const cases = [
    ['mixed 有根 exe 证据', base, { rootExe, newestExe: oldExe, runningExes: [rootExe] }, { decision: 'selected', blocked: null, source: 'running-exe', exe: norm(rootExe) }],
    ['mixed 无证据', base, { rootExe, newestExe: oldExe }, { decision: 'pending_evidence', blocked: 'slot_pending_evidence', source: null, exe: null }],
    ['mixed 证据冲突', base, { rootExe, newestExe: oldExe, runningExes: [rootExe, oldExe] }, { decision: 'rejected_ambiguous', blocked: 'slot_rejected_ambiguous', source: null, exe: null }],
    ['运行 exe 在安装根内但归属不到槽', gap.base, { rootExe: gap.rootExe, newestExe: gap.oldExe, runningExes: [gap.rootExe] }, { decision: 'rejected_ambiguous', blocked: 'slot_rejected_ambiguous', source: null, exe: null }],
    ['安装根外进程不构成证据', base, { rootExe, newestExe: oldExe, runningExes: ['C:/Other/Qoder.exe'] }, { decision: 'pending_evidence', blocked: 'slot_pending_evidence', source: null, exe: null }],
    ['versioned 单槽无 exe（旧契约）', vbase, { rootExe, newestExe: vNewest }, { decision: 'selected', blocked: null, source: 'version-scan-newest', exe: norm(vNewest) }],
    ['versioned 但跑着根里的 exe（槽证明不了）', vbase, { rootExe, newestExe: vNewest, runningExes: [path.join(vbase, EXE)] }, { decision: 'rejected_ambiguous', blocked: 'slot_rejected_ambiguous', source: null, exe: null }],
  ];
  for (const [label, b, arg, want] of cases) {
    const l = health.chooseLaunchExe({
      layout: installer.detectLayout(b).layout, rootExe: arg.rootExe, newestExe: arg.newestExe,
      registered, runningExes: arg.runningExes || [], authorization: auth(b, { runningExes: arg.runningExes }),
    });
    assert.equal(l.decision, want.decision, label);
    assert.equal(l.blocked, want.blocked, label);
    assert.equal(l.source, want.source, label);
    assert.equal(l.exe, want.exe, label);
  }
  // 布局不可识别：授权先拦，连候选都不算
  const gone = health.chooseLaunchExe({ layout: 'unknown', rootExe, newestExe: null, registered, authorization: auth(path.join(dir, 'Absent'), {}) });
  assert.equal(gone.decision, 'rejected_not_applicable');
  assert.equal(gone.blocked, 'slot_rejected_not_applicable');
  assert.equal(gone.exe, null);
  // flat 单槽：布局默认授权 + 根 exe ⇒ 直接可启动（不因为「没有运行证据」而卡住）
  const flat = path.join(dir, 'flat');
  fs.mkdirSync(path.join(flat, 'resources', 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(flat, EXE), '');
  const fl = health.chooseLaunchExe({ layout: 'flat', rootExe: path.join(flat, EXE), newestExe: null, registered: null, authorization: auth(flat, {}) });
  assert.equal(fl.decision, 'selected');
  assert.equal(fl.status, 'selected_pending');
  assert.equal(fl.source, 'flat-root-exe');
  assert.equal(fl.blocked, null);
  // resolveTargets 没有取证，必须把授权留在原地：不给 exe，只报「缺授权」
  const reg = path.join(dir, 'instances.json');
  write(reg, { instances: { fake: { kind: 'local-app', port: 65042, installRoot: base, exe: registered } } });
  const savedReg = process.env.AGENT_LINK_REGISTRY_DIR;
  process.env.AGENT_LINK_REGISTRY_DIR = reg;
  try {
    const t = health.resolveTargets()[0];
    assert.equal(t.layout, 'mixed');
    assert.equal(t.exe, null);
    assert.equal(t.launch.blocked, 'slot_missing_authorization');
    assert.equal(t.launch.decision, 'missing_authorization');
    assert.equal(t.newestExe, norm(oldExe), '候选仍在，只是没证据不许自动用');
  } finally {
    if (savedReg == null) delete process.env.AGENT_LINK_REGISTRY_DIR; else process.env.AGENT_LINK_REGISTRY_DIR = savedReg;
  }
});

