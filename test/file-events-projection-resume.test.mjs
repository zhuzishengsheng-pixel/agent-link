// TREE-SPEC T2a-R（G-TREE-01 续）：file-events 增量续推（watermark resume）——确定性与全量兜底。
// 核心断言：同一账本状态下，增量续推的输出 ≡ 全量重建（逐节点 deepEqual，只有 watermark.takenAt /
// resume 元数据允许不同）；任何不可证明状态（前缀字节被改 / 账本缺件 / 旧树无 watermark / manifest 漂移）
// 一律退回全量，绝不拿旧摘要硬撑。全部在临时 TREE_HOME 里跑，不碰真实树。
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过落盘用例';

const AGENT = { agentId: 'worker-t2ar', instance: 'win-sec' };
const SESSION = { sessionId: 'sess-t2ar-0001' };
const MIN_REGISTRY = '# 测试台账\n\n> 唯一事实来源。\n';
const errText = (r) => JSON.stringify(r && (r.error || r));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));

function makeEnv(t, prefix = 'tree-t2ar-') {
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

async function openBatch(env, extra = {}) {
  const r = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['mat'], rootsConfig: env.rootsConfig, home: env.home, ...extra });
  assert.equal(r.ok, true, errText(r));
  return r.batchId;
}

async function record(env, batchId, over) {
  const r = await recordFileEvent({ batchId, action: 'add', home: env.home, ...over });
  assert.equal(r.ok, true, errText(r));
  return r.event;
}

async function closeBatch(env, batchId, extra = {}) {
  const r = await endBatch({ batchId, status: 'completed', home: env.home, ...extra });
  assert.equal(r.ok, true, errText(r));
  return r.batch;
}

function writeManifest(env, batchId, body = { batchId, note: 't2ar manifest' }) {
  const dir = path.join(env.home, 'manifests');
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, `${batchId}.json`);
  const text = `${JSON.stringify(body, null, 2)}\n`;
  fs.writeFileSync(abs, text);
  return { path: abs, bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

// 固定时钟：两次 buildTree 的 generatedAt / provenance.at 必须一致，确定性断言才可比。
const FIXED_NOW = new Date('2026-11-25T12:00:00Z');

async function build(env, over = {}) {
  const { tree } = await buildTree({
    registryMd: env.regPath, repo: env.repo, treeHomeDir: env.home, entriesHome: env.home, withGit: false, now: FIXED_NOW, ...over,
  });
  return tree;
}

/** 全量建树并把 tree.json 落到临时 TREE_HOME（断言写入成功；无 git 的机器跳过用例）。 */
async function buildAndWrite(env) {
  const tree = await build(env);
  const snapshot = clone(tree);
  const w = await writeTree(tree, { home: env.home, commit: false });
  assert.ok(w && w.ok !== false, `writeTree 失败：${JSON.stringify(w).slice(0, 300)}`);
  return { tree, snapshot };
}

/** 造一个标准有效批次（3 条事件 + 真 manifest + completed 关闭）。 */
async function seedGoodBatch(env, taskId, note = 't2ar manifest') {
  const id = await openBatch(env, { taskId });
  await record(env, id, { path: path.join(env.material, 'a.md'), bytes: 10, sha256: 'a'.repeat(64) });
  await record(env, id, { action: 'modify', path: path.join(env.material, 'a.md'), bytes: 20, sha256: 'b'.repeat(64) });
  await record(env, id, { action: 'delete', path: path.join(env.material, 'gone.md'), tombstone: '测试删除' });
  const manifest = writeManifest(env, id, { batchId: id, note });
  await closeBatch(env, id, { evidenceRef: manifest.path });
  return id;
}

test('T2a-R1 主验收：同账本重建两次，第二次走增量且逐节点等于全量重建', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task', title: '续推挂靠任务' })]);
  await seedGoodBatch(env, 'e:r-task');

  const { tree: t1, snapshot: t1Clean } = await buildAndWrite(env);
  assert.equal(t1.fileEvents.projected, 1);
  // 首建没有上一棵树 → 如实报 no-previous 全量，不假装增量。
  assert.deepEqual(t1.fileEvents.resume, { mode: 'full', reason: 'no-previous', carriedItems: 0 });
  assert.ok(t1.fileEvents.watermark, '全量轮也要落 watermark');
  assert.equal(t1.fileEvents.watermark.v, 'fe-watermark-v1');
  assert.ok(Number.isInteger(t1.fileEvents.watermark.batches.completeBytes) && t1.fileEvents.watermark.batches.completeBytes > 0);
  assert.ok(t1.fileEvents.watermark.events && Number.isInteger(t1.fileEvents.watermark.events.completeBytes));

  // 第二轮：账本一个字节没动 → 增量续推，旧批次不重算。
  const t2 = await build(env);
  assert.deepEqual(
    t2.fileEvents.resume,
    { mode: 'incremental', reason: null, carriedItems: 1 },
    `增量续推没认上前缀：${JSON.stringify(t2.fileEvents.resume)}`,
  );
  assert.equal(t2.fileEvents.projected, 1);
  assert.deepEqual(t2.fileEvents.skipped, []);

  // 确定性：除 fileEvents 外逐节点 deepEqual；fileEvents 除 watermark/resume 外 deepEqual。
  const a = clone(t1Clean); const b = clone(t2);
  delete a.fileEvents; delete b.fileEvents;
  assert.deepEqual(b, a, '增量输出与全量重建不等（节点/计数层）');
  const fa = clone(t1Clean.fileEvents); const fb = clone(t2.fileEvents);
  delete fa.watermark; delete fa.resume; delete fb.watermark; delete fb.resume;
  assert.deepEqual(fb, fa, '增量输出与全量重建不等（fileEvents 层）');
  // watermark 本体（除 takenAt 时刻）必须一致：同一账本前缀的指纹唯一。
  assert.deepEqual(
    { ...clone(t2.fileEvents.watermark), takenAt: null },
    { ...clone(t1Clean.fileEvents.watermark), takenAt: null },
  );
});

test('T2a-R2 已消耗前缀被改 → 整轮退全量：行外字节炸前缀指纹，行内字节炸行哈希', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task2' })]);
  await seedGoodBatch(env, 'e:r-task2');
  await buildAndWrite(env);
  const ledgerAbs = path.join(env.home, 'agent-file-events', 'batches.jsonl');
  const before = fs.readFileSync(ledgerAbs, 'utf8');

  // ① 行外字节（第一行行尾插一个空格）：行仍合法、recHash 仍对，但前缀指纹必炸。
  fs.writeFileSync(ledgerAbs, before.replace('\n', ' \n'));
  let t3 = await build(env);
  assert.equal(t3.fileEvents.resume.mode, 'full');
  assert.equal(t3.fileEvents.resume.reason, 'prefix-hash-mismatch');
  assert.equal(t3.fileEvents.resume.carriedItems, 0);
  assert.equal(t3.fileEvents.projected, 1, '全量按现读真算：内容仍有效的批次照常投影');

  // ② 行内字节（sessionRef 值）：行的 recHash 对不上 → ledger-corrupt，同样退全量。
  fs.writeFileSync(ledgerAbs, before.replace('"sess-t2ar-0001"', '"sess-t2ar-0002"'));
  t3 = await build(env);
  assert.equal(t3.fileEvents.resume.mode, 'full');
  assert.equal(t3.fileEvents.resume.reason, 'ledger-corrupt');
  assert.equal(t3.fileEvents.resume.carriedItems, 0);
});

test('T2a-R3 账本缺件 → 全量兜底：events.jsonl 缺报 ledger-missing；batches.jsonl 缺则不投影且 missing=true', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task3' })]);
  await seedGoodBatch(env, 'e:r-task3');
  await buildAndWrite(env);

  fs.rmSync(path.join(env.home, 'agent-file-events', 'events.jsonl'));
  const t4 = await build(env);
  assert.equal(t4.fileEvents.resume.mode, 'full');
  assert.equal(t4.fileEvents.resume.reason, 'ledger-missing');
  assert.equal(t4.fileEvents.resume.carriedItems, 0);
});

test('T2a-R3b batches.jsonl 整本没了 → 读不到批次，resume 保持 full、missing 如实上报', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task3b' })]);
  await seedGoodBatch(env, 'e:r-task3b');
  await buildAndWrite(env);

  fs.rmSync(path.join(env.home, 'agent-file-events', 'batches.jsonl'));
  const t5 = await build(env);
  assert.equal(t5.fileEvents.batchesRead, 0);
  assert.equal(t5.fileEvents.missing, true);
  assert.equal(t5.fileEvents.projected, 0);
  assert.equal(t5.fileEvents.resume.mode, 'full');
  assert.equal(t5.fileEvents.resume.carriedItems, 0);
});

test('T2a-R4 上一棵树没有 watermark（旧格式）→ 不猜，退全量 no-previous，输出仍正确', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task4' })]);
  await seedGoodBatch(env, 'e:r-task4');
  const { tree: t1, snapshot: t1Clean } = await buildAndWrite(env);

  const oldTree = clone(t1);
  delete oldTree.fileEvents.watermark;
  const w = await writeTree(oldTree, { home: env.home, commit: false });
  assert.ok(w && w.ok !== false, JSON.stringify(w).slice(0, 200));

  const t6 = await build(env);
  assert.equal(t6.fileEvents.resume.mode, 'full');
  assert.equal(t6.fileEvents.resume.reason, 'no-previous');
  assert.equal(t6.fileEvents.projected, 1);
  // 全量兜底的输出仍然等于第一次全量（除 fileEvents 元数据）。
  const a = clone(t1Clean); const b = clone(t6);
  delete a.fileEvents; delete b.fileEvents;
  assert.deepEqual(b, a);
});

test('T2a-R5 追加新批次后重建 → 旧批次续推、新批次全算（carriedItems=1，projected=2）', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task5', title: '追加批次前的任务' })]);
  await seedGoodBatch(env, 'e:r-task5');
  await buildAndWrite(env);

  seedEntries(env, [
    entryBase({ id: 'e:r-task5', title: '追加批次前的任务' }),
    entryBase({ id: 'e:r-task5b', title: '追加批次后的任务' }),
  ]);
  await seedGoodBatch(env, 'e:r-task5b', 't2ar manifest B');

  const t7 = await build(env);
  assert.deepEqual(t7.fileEvents.resume, { mode: 'incremental', reason: null, carriedItems: 1 });
  assert.equal(t7.fileEvents.projected, 2);
  const feNodes = t7.nodes.filter((n) => n.type === 'artifact' && String(n.id).startsWith('fe:'));
  assert.equal(feNodes.length, 2);
  assert.ok(feNodes.some((n) => n.parentId === 'e:r-task5'));
  assert.ok(feNodes.some((n) => n.parentId === 'e:r-task5b'));
});

test('T2a-R6 已消耗批次的 manifest 内容被改 → manifest-drift 整轮退全量（信任前缀≠信任证据）', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:r-task6' })]);
  await seedGoodBatch(env, 'e:r-task6');
  const { tree: t1 } = await buildAndWrite(env);
  const manifestAbs = t1.fileEvents.items[0].manifestPath;
  assert.ok(manifestAbs && fs.existsSync(manifestAbs));

  const before = fs.readFileSync(manifestAbs, 'utf8');
  fs.writeFileSync(manifestAbs, `${before}<!-- 改了一笔 -->\n`);

  const t8 = await build(env);
  assert.equal(t8.fileEvents.resume.mode, 'full');
  assert.equal(t8.fileEvents.resume.reason, 'manifest-drift');
  assert.equal(t8.fileEvents.resume.carriedItems, 0);
});
