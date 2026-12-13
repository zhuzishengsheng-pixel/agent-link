// 通用补桥算法隔离测：任意槽/catalog 名/schema/flat/多安装根/未知 schema/回滚。
// 全部在临时 fixture 中跑；不碰真实安装根，不重启 App。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVERSE = path.join(REPO, '..', 'reverse-20261101');
const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
const PLUGIN_ID = 'local.session-bridge';

const BACKUP_ROOT = path.join(os.tmpdir(), `bridge-generic-backups-${process.pid}`);
process.env.QODER_BACKUP_DIR = BACKUP_ROOT;
after(() => { try { fs.rmSync(BACKUP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ } });
function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-generic-')); }
function mkExt(root) { const p = path.join(root, 'resources', 'extensions'); fs.mkdirSync(p, { recursive: true }); return p; }
function write(p, o) { fs.writeFileSync(p, JSON.stringify(o, null, 2)); }
function read(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

test('任意命名 catalog + extensions 数组 + 未知字段保留', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Install Alpha');
  const ext = mkExt(path.join(base, '.qoder-versions', '2027.1-beta'));
  const catalog = path.join(ext, 'catalog.v3.json');
  write(catalog, { customRoot: 'keep-root', extensions: [{ id: 'other.plugin', name: 'Other', custom: { keep: true } }] });
  const before = fs.readFileSync(catalog);
  try {
    assert.equal(installer.ensureBridgeState(base).verdict, 'bridge_absent');
    assert.equal(installer.preseedBridgeAt(base, '2027.1-beta').ok, true);
    const r = installer.applyBridgeAt(base, { version: '2027.1-beta' });
    assert.equal(r.ok, true, JSON.stringify(r));
    const j = read(catalog);
    assert.equal(j.customRoot, 'keep-root');
    const ours = j.extensions.find((x) => x.id === PLUGIN_ID);
    assert.ok(ours, '插件条目应写入 extensions 数组');
    assert.deepEqual(ours.custom, { keep: true }, '兄弟条目的未知字段应保留');
    const after = installer.ensureBridgeState(base);
    assert.equal(after.verdict, 'ok');
    assert.equal(after.catalogs[0].schema, 'extensions-array');
    assert.equal(after.version, '2027.1-beta');
    assert.notEqual(Buffer.compare(before, fs.readFileSync(catalog)), 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('对象映射 schema（id→entry）写入正确，未知字段保留', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Install Beta');
  const ext = mkExt(base);
  const catalog = path.join(ext, 'plugins.custom.json');
  write(catalog, { 'other.plugin': { id: 'other.plugin', name: 'Other', x: 1 } });
  try {
    assert.equal(installer.ensureBridgeState(base).layout, 'flat');
    assert.equal(installer.preseedBridgeAt(base, null).ok, true);
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, true, JSON.stringify(r));
    const j = read(catalog);
    assert.ok(j[PLUGIN_ID], 'id-map 应按 id 写入');
    assert.equal(j[PLUGIN_ID].x, 1, '未知字段应保留');
    assert.equal(installer.ensureBridgeState(base).catalogs[0].schema, 'id-map');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('flat 安装根（无 .qoder-versions）被识别并补桥', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Flat Install');
  const ext = mkExt(base);
  write(path.join(ext, 'catalog.v1.json'), { plugins: [] });
  try {
    assert.equal(installer.detectLayout(base).layout, 'flat');
    assert.equal(installer.ensureBridgeState(base).verdict, 'bridge_absent');
    assert.equal(installer.preseedBridgeAt(base, null).ok, true);
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, true, JSON.stringify(r));
    const st = installer.ensureBridgeState(base);
    assert.equal(st.layout, 'flat');
    assert.equal(st.version, null);
    assert.equal(st.verdict, 'ok');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('未知 schema：零写入 + schema_unknown', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Unknown');
  const ext = mkExt(base);
  const catalog = path.join(ext, 'catalog.v1.json');
  fs.writeFileSync(catalog, '{"weird":true,"items":[1,2]}');
  const before = fs.readFileSync(catalog);
  try {
    const st = installer.ensureBridgeState(base);
    assert.equal(st.verdict, 'schema_unknown');
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, false);
    assert.equal(Buffer.compare(before, fs.readFileSync(catalog)), 0, '未知 schema 不得写盘');
    assert.equal(fs.existsSync(path.join(ext, PLUGIN_ID)), false, '不得凭空建插件目录');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('回滚：快照恢复后 catalog sha 与 apply 前一致', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Rollback');
  const ext = mkExt(base);
  const catalog = path.join(ext, 'catalog.v1.json');
  write(catalog, { plugins: [{ id: 'other.plugin', name: 'Other', unknown: { a: 1 } }] });
  const beforeSha = crypto.createHash('sha256').update(fs.readFileSync(catalog)).digest('hex');
  try {
    assert.equal(installer.preseedBridgeAt(base, null).ok, true);
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, true, JSON.stringify(r));
    const snap = installer.findLatestSnapshot(base, null);
    assert.ok(snap, '应有 snapshot');
    fs.writeFileSync(catalog, '{"corrupted":true}');
    const rb = installer.rollbackSnapshot(snap.dir);
    assert.equal(rb.ok, true, JSON.stringify(rb));
    const afterSha = crypto.createHash('sha256').update(fs.readFileSync(catalog)).digest('hex');
    assert.equal(afterSha, beforeSha);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('多个任意安装根：discoverBases 全部纳入（代码不改名）', () => {
  const tmp = mkTmp();
  const roots = [path.join(tmp, 'One'), path.join(tmp, 'Two'), path.join(tmp, 'Three')];
  for (const r of roots) mkExt(r);
  const reg = path.join(tmp, 'instances.json');
  write(reg, { instances: Object.fromEntries(roots.map((r, i) => [`n${i}`, { kind: 'local-app', port: 65010 + i, installRoot: r }])) });
  const saved = { home: process.env.AGENT_LINK_HOME, reg: process.env.AGENT_LINK_REGISTRY_DIR };
  process.env.AGENT_LINK_HOME = path.join(tmp, 'home');
  process.env.AGENT_LINK_REGISTRY_DIR = reg;
  try {
    const found = installer.discoverBases().map((x) => x.replace(/\\/g, '/'));
    for (const r of roots) assert.ok(found.includes(r.replace(/\\/g, '/')), `缺 ${r}: ${found.join(',')}`);
  } finally {
    if (saved.home == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = saved.home;
    if (saved.reg == null) delete process.env.AGENT_LINK_REGISTRY_DIR; else process.env.AGENT_LINK_REGISTRY_DIR = saved.reg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test('根数组 schema（任意 catalog 名）写入正确', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'RootArray');
  const ext = mkExt(base);
  const catalog = path.join(ext, 'any-name.json');
  write(catalog, [{ id: 'other.plugin', name: 'Other', keep: 1 }]);
  try {
    assert.equal(installer.preseedBridgeAt(base, null).ok, true);
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, true, JSON.stringify(r));
    const j = read(catalog);
    const ours = j.find((x) => x.id === PLUGIN_ID);
    assert.ok(ours);
    assert.equal(ours.keep, 1);
    assert.equal(installer.ensureBridgeState(base).catalogs[0].schema, 'root-array');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});


test('兼容账 blocked：ensure 标 plugin_incompatible，不再重装', () => {
  const tmp = mkTmp();
  const home = path.join(tmp, 'home');
  const base = path.join(tmp, 'Compat');
  const ext = mkExt(path.join(base, '.qoder-versions', 'v9'));
  write(path.join(ext, 'catalog.v1.json'), { plugins: [] });
  try {
    assert.equal(installer.preseedBridgeAt(base, 'v9').ok, true);
    assert.equal(installer.applyBridgeAt(base, { version: 'v9' }).ok, true);
    assert.equal(installer.ensureBridgeState(base, { home }).verdict, 'ok');
    installer.recordCompat(home, { hostVersion: 'v9', pluginBuild: installer.pluginBuild(), result: 'blocked', evidence: { test: true } });
    assert.equal(installer.compatBlocked(home, 'v9'), true);
    const st = installer.ensureBridgeState(base, { home });
    assert.equal(st.verdict, 'plugin_incompatible');
    assert.match(st.reason, /blocked/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('默认 apply = 运行版本 + 最新 ready + pending；运行版本槽不被漏掉', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Slots');
  for (const v of ['v1', 'v2']) {
    const ext = mkExt(path.join(base, '.qoder-versions', v));
    write(path.join(ext, 'catalog.v1.json'), { plugins: [] });
  }
  mkExt(path.join(base, '.qoder-versions', 'v3')); // pending，无 catalog
  try {
    const r = installer.applyBridgeAt(base, { runningVersion: 'v1' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.targets.find((t) => t.version === 'v1' && t.verdict === 'ok'), '运行版本 v1 应补');
    assert.ok(r.targets.find((t) => t.version === 'v2' && t.verdict === 'ok'), '最新 ready v2 应补');
    assert.ok(r.targets.find((t) => t.version === 'v3' && t.status === 'pending_catalog'), 'pending v3 应列入但不写');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('非标准扩展根（无 resources/extensions）按结构探测发现', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Weird Layout');
  const ext = path.join(base, 'app', 'data', 'pluginset');
  fs.mkdirSync(ext, { recursive: true });
  write(path.join(ext, 'anything.json'), { plugins: [] });
  try {
    const st = installer.ensureBridgeState(base);
    assert.equal(st.layout, 'flat');
    assert.equal(st.verdict, 'bridge_absent');
    assert.ok(st.extRoots.length >= 1, JSON.stringify(st.extRoots));
    assert.equal(installer.preseedBridgeAt(base, null).ok, true);
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(installer.ensureBridgeState(base).verdict, 'ok');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('布局认不出：零写入 + layout_unknown', () => {
  const tmp = mkTmp();
  const base = path.join(tmp, 'Empty');
  fs.mkdirSync(base, { recursive: true });
  try {
    const st = installer.ensureBridgeState(base);
    assert.equal(st.verdict, 'layout_unknown');
    const r = installer.applyBridgeAt(base);
    assert.equal(r.ok, false);
    assert.equal(fs.readdirSync(base).length, 0, '不得写任何东西');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
