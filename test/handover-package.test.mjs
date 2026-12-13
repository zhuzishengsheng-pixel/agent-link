// TREE-SPEC H1：交接包（handover package）生成与校验。
// 断言：生成只读 TREE_HOME（前后逐字节快照一致，.lock 不算）、写只落 outDir；manifest 是 Baseline
// 最后落盘；校验逐件重哈希，缺/多/坏逐条点名；outDir 落在 TREE_HOME 里直接拒绝；无 tree.json 拒绝打包。
// CLI 变体（tree.mjs build --handover）在临时 TREE_HOME 上跑一遍冒烟：闸门审计也落在临时 home。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beginBatch, recordFileEvent, endBatch } from '#tree/file-events.mjs';
import { buildTree, writeTree } from '#core/tree.mjs';
import { buildHandoverPackage, verifyHandoverPackage } from '#core/tree-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过落盘用例';

const AGENT = { agentId: 'worker-h', instance: 'win-sec' };
const SESSION = { sessionId: 'sess-h-0001' };
const WHO = 'worker-h@win-sec';
const MIN_REGISTRY = '# 测试台账\n\n> 唯一事实来源。\n';
const errText = (r) => JSON.stringify(r && (r.error || r));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeEnv(t, prefix = 'handover-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时区已清 */ } });
  const home = path.join(root, 'tree-home');
  const repo = path.join(root, 'repo');
  const material = path.join(root, 'material');
  for (const d of [home, repo, material]) fs.mkdirSync(d, { recursive: true });
  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, MIN_REGISTRY);
  const rootsConfig = path.join(root, 'agent-roots.json');
  fs.writeFileSync(rootsConfig, `${JSON.stringify({ version: 1, roots: [{ id: 'mat', path: material, policy: 'material' }] }, null, 2)}\n`);
  return { root, home, repo, material, regPath, rootsConfig };
}

function seedEntries(env, entries) {
  fs.writeFileSync(path.join(env.home, 'entries.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function entryBase(over) {
  return {
    id: 'e:x', parentId: null, type: 'task', title: 'x', status: 'pending', action: 'add',
    at: '2026-11-25T00:00:00Z', artifacts: [], provenance: { source: 'test', who: 'tester', text: 'test' },
    ...over,
  };
}

/** TREE_HOME 全目录快照（relPath → bytes+sha256），用于证明「打包不写 TREE_HOME」。 */
function snapshotHome(home) {
  const out = {};
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === '.git') continue;
      const abs = path.join(dir, name);
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs);
      else {
        const buf = fs.readFileSync(abs);
        out[path.relative(home, abs).replace(/\\/g, '/')] = { bytes: buf.length, sha256: sha256(buf) };
      }
    }
  };
  walk(home);
  return out;
}

async function buildTreeToHome(env, { withEntries = true, withBatch = true } = {}) {
  if (withEntries) {
    seedEntries(env, [
      entryBase({ id: 'e:h-task', title: '交接测试任务', status: 'done' }),
      entryBase({ id: 'e:h-task2', title: '第二个任务' }),
    ]);
  }
  if (withBatch) {
    const r = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['mat'], rootsConfig: env.rootsConfig, home: env.home });
    assert.equal(r.ok, true, errText(r));
    const rec = await recordFileEvent({ batchId: r.batchId, action: 'add', home: env.home, path: path.join(env.material, 'a.md'), bytes: 10, sha256: 'a'.repeat(64) });
    assert.equal(rec.ok, true, errText(rec));
    const dir = path.join(env.home, 'manifests');
    fs.mkdirSync(dir, { recursive: true });
    const manifestAbs = path.join(dir, `${r.batchId}.json`);
    const text = `${JSON.stringify({ batchId: r.batchId, note: 'handover manifest' }, null, 2)}\n`;
    fs.writeFileSync(manifestAbs, text);
    const end = await endBatch({ batchId: r.batchId, status: 'completed', home: env.home, evidenceRef: manifestAbs });
    assert.equal(end.ok, true, errText(end));
  }
  const { tree } = await buildTree({
    registryMd: env.regPath, repo: env.repo, treeHomeDir: env.home, entriesHome: env.home, withGit: false,
  });
  const w = await writeTree(tree, { home: env.home, commit: false });
  assert.ok(w && w.ok !== false, `writeTree 失败：${JSON.stringify(w).slice(0, 300)}`);
  return tree;
}

/** 只在本用例期间把 AGENT_LINK_HOME / AGENT_LINK_REGISTRY_MD 指到临时区（registry 引用不指到真家）。 */
function pointRegistryAt(t, env) {
  const saved = { home: process.env.AGENT_LINK_HOME, reg: process.env.AGENT_LINK_REGISTRY_MD };
  process.env.AGENT_LINK_HOME = env.root;
  process.env.AGENT_LINK_REGISTRY_MD = env.regPath;
  t.after(() => {
    if (saved.home === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = saved.home;
    if (saved.reg === undefined) delete process.env.AGENT_LINK_REGISTRY_MD; else process.env.AGENT_LINK_REGISTRY_MD = saved.reg;
  });
}

test('H1 主验收：生成 → 校验 PASS；TREE_HOME 逐字节不变；manifest 最后落盘且带真值摘要', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env);
  const before = snapshotHome(env.home);
  const outDir = path.join(env.root, 'handover-pkg');

  const r = await buildHandoverPackage({ who: WHO, home: env.home, outDir, note: '例行交接' });
  assert.equal(r.ok, true, errText(r));
  assert.equal(r.outDir, outDir);
  assert.ok(fs.existsSync(path.join(outDir, 'manifest.json')));
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.v, 'handover-package-v1');
  assert.equal(manifest.source.treeSeq, r.source.treeSeq);
  assert.equal(manifest.source.treeRev, r.source.treeRev);
  assert.equal(manifest.source.gitHead, null, '临时 home 没有任何 commit → gitHead 如实为 null');
  assert.ok(manifest.source.fileEventsWatermark, '有账本就该带 watermark');
  assert.equal(manifest.who, WHO, 'who 必须是稳定身份');
  const byRole = new Map(manifest.files.map((f) => [f.role, f]));
  assert.ok(!byRole.get('tree-json').absent);
  assert.ok(!byRole.get('entries-jsonl').absent);
  assert.ok(!byRole.get('readme-md').absent);
  assert.ok(!byRole.get('file-events-batches').absent);
  assert.ok(byRole.get('tree-json').sha256, '在册文件必须带 sha256');
  const regRefs = new Map(manifest.source.registryRefs.map((x) => [x.role, x]));
  assert.equal(regRefs.get('registry-md').exists, true);
  assert.equal(regRefs.get('registry-json').exists, false, '临时 AGENT_LINK_HOME 没建 registry.json → exists:false 不编造');

  const v = verifyHandoverPackage({ packageDir: outDir });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.deepEqual(v.problems, []);
  assert.ok(v.filesChecked >= 4, `实际核了 ${v.filesChecked} 件`);
  assert.equal(v.manifest.source.treeSeq, r.source.treeSeq);

  // TREE_HOME 逐字节不变（打包前后同一份快照）。
  const afterSnapshot = snapshotHome(env.home);
  assert.deepEqual(afterSnapshot, before, '打包动了 TREE_HOME——违反零写入');
});

test('H1-A 无 tree.json 的 TREE_HOME → 拒绝打包（HANDOVER_TREE_MISSING），不产出半包', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  const outDir = path.join(env.root, 'pkg-empty');
  const r = await buildHandoverPackage({ who: WHO, home: env.home, outDir });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'HANDOVER_TREE_MISSING');
  assert.ok(!fs.existsSync(outDir), '失败时不应建出目标目录');
});

test('H1-B outDir 落在 TREE_HOME 里面 → HANDOVER_OUT_INVALID（包不能污染树仓库）', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env, { withBatch: false });
  const r = await buildHandoverPackage({ who: WHO, home: env.home, outDir: path.join(env.home, 'pkg-inside') });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'HANDOVER_OUT_INVALID');
});

test('H1-C 身份缺失 → 结构化拒绝，不打包', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env, { withEntries: false, withBatch: false });
  const r = await buildHandoverPackage({ who: null, home: env.home, outDir: path.join(env.root, 'pkg-no-who') });
  assert.equal(r.ok, false, errText(r));
});

test('H1-D 可选件缺失 → absent:true 如实登记，校验仍 PASS（不把缺席当存在）', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env, { withEntries: false, withBatch: false });
  const outDir = path.join(env.root, 'pkg-absent');
  const r = await buildHandoverPackage({ who: WHO, home: env.home, outDir });
  assert.equal(r.ok, true, errText(r));
  const byRole = new Map(r.files.map((f) => [f.role, f]));
  assert.ok(byRole.get('entries-jsonl').absent === true);
  assert.ok(byRole.get('file-events-batches').absent === true);
  assert.ok(byRole.get('file-events-events').absent === true);
  assert.ok(!byRole.get('readme-md').absent, 'README.md 由 writeTree 落盘，应在场');
  assert.equal(r.manifest.source.fileEventsWatermark, null, '无账本 → watermark 为 null');
  const v = verifyHandoverPackage({ packageDir: outDir });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.ok(!byRole.get('entries-jsonl').sha256, 'absent 件不带哈希');
});

test('H1-E 校验抓三类坏包：篡改 → HASH_MISMATCH；删件 → MISSING_FILE；多件 → EXTRA_FILE', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env);
  const outDir = path.join(env.root, 'pkg-tamper');
  const r = await buildHandoverPackage({ who: WHO, home: env.home, outDir });
  assert.equal(r.ok, true, errText(r));

  // ① 篡改 tree.json 内容（大小不变也行，这里直接追加）。
  const treeAbs = path.join(outDir, 'tree.json');
  fs.writeFileSync(treeAbs, `${fs.readFileSync(treeAbs, 'utf8')}<!-- 改 -->\n`);
  let v = verifyHandoverPackage({ packageDir: outDir });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.code === 'HANDOVER_HASH_MISMATCH' && String(p.detail).includes('tree.json')), JSON.stringify(v.problems));

  // ② 删一件（在一份新包上删 entries.jsonl，不污染 tamper 包现场）。
  const reborn = await buildHandoverPackage({ who: WHO, home: env.home, outDir: path.join(env.root, 'pkg-fresh') });
  assert.equal(reborn.ok, true, errText(reborn));
  const freshDir = reborn.outDir;
  fs.rmSync(path.join(freshDir, 'entries.jsonl'));
  v = verifyHandoverPackage({ packageDir: freshDir });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.code === 'HANDOVER_MISSING_FILE' && String(p.detail).includes('entries.jsonl')), JSON.stringify(v.problems));

  // ③ 多一件。
  fs.writeFileSync(path.join(freshDir, 'junk.txt'), '多出来的东西\n');
  v = verifyHandoverPackage({ packageDir: freshDir });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.code === 'HANDOVER_EXTRA_FILE' && String(p.detail).includes('junk.txt')), JSON.stringify(v.problems));
});

test('H1-F manifest 缺失/坏版本 → 校验结构化失败（MANIFEST_MISSING / MANIFEST_INVALID）', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env);
  const r = await buildHandoverPackage({ who: WHO, home: env.home, outDir: path.join(env.root, 'pkg-manifest') });
  assert.equal(r.ok, true, errText(r));
  const dir = r.outDir;

  fs.rmSync(path.join(dir, 'manifest.json'));
  let v = verifyHandoverPackage({ packageDir: dir });
  assert.equal(v.ok, false);
  assert.equal(v.problems[0].code, 'HANDOVER_MANIFEST_MISSING');

  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ v: 'handover-package-v0', files: [] }));
  v = verifyHandoverPackage({ packageDir: dir });
  assert.equal(v.ok, false);
  assert.equal(v.problems[0].code, 'HANDOVER_MANIFEST_INVALID');
});

test('H1-G CLI 冒烟：tree.mjs build --handover（临时 TREE_HOME，闸门审计也落临时区）→ JSON ok 且校验过', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  pointRegistryAt(t, env);
  await buildTreeToHome(env);
  const outDir = path.join(env.root, 'pkg-cli');
  const res = spawnSync(process.execPath, ['core/tree.mjs', 'build', '--handover', outDir, '--who', WHO, '--note', 'CLI 冒烟', '--json'], {
    cwd: HERE, encoding: 'utf8', windowsHide: true, timeout: 120000,
    env: {
      ...process.env,
      AGENT_LINK_TREE_HOME: env.home,
      AGENT_LINK_REGISTRY_MD: env.regPath,
      AGENT_LINK_HOME: env.root,
    },
  });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(res.status, 0, `CLI 退出码 ${res.status}：${out.slice(0, 600)}`);
  // 输出是 pretty JSON（可能混入日志行）：取首个 { 到最后一个 } 整体解析。
  const s = String(res.stdout || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  let payload = null;
  if (start >= 0 && end > start) { try { payload = JSON.parse(s.slice(start, end + 1)); } catch { payload = null; } }
  assert.ok(payload && payload.ok === true, `CLI 输出不是 ok JSON：${out.slice(0, 600)}`);
  assert.equal(payload.outDir, outDir);
  const v = verifyHandoverPackage({ packageDir: outDir });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});
