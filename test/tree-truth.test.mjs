// TREE-SPEC T2a-T：treeTruth 真值复算（只读审计）。
// 断言：干净树 ok=true；counts/orphans 上报值与节点表复算不符 → 问题项点名；
// fe manifest 现读重哈希漂移 → FE_MANIFEST_DRIFT 且 ok=false；watermark 落后只进 stale，不算失败。
// 全部在临时 TREE_HOME / 临时账本上跑，不碰真实树。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beginBatch, recordFileEvent, endBatch } from '#tree/file-events.mjs';
import { buildTree, treeTruth } from '#core/tree.mjs';

const AGENT = { agentId: 'worker-t2at', instance: 'win-sec' };
const SESSION = { sessionId: 'sess-t2at-0001' };
const MIN_REGISTRY = '# 测试台账\n\n> 唯一事实来源。\n';
const errText = (r) => JSON.stringify(r && (r.error || r));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeEnv(t, prefix = 'tree-t2at-') {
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

function writeManifest(env, batchId, body = { batchId, note: 't2at manifest' }) {
  const dir = path.join(env.home, 'manifests');
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, `${batchId}.json`);
  const text = `${JSON.stringify(body, null, 2)}\n`;
  fs.writeFileSync(abs, text);
  return { path: abs, bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

async function build(env) {
  const { tree } = await buildTree({
    registryMd: env.regPath, repo: env.repo, treeHomeDir: env.home, entriesHome: env.home, withGit: false,
  });
  return tree;
}

async function makeTreeWithBatch(t) {
  const env = makeEnv(t);
  seedEntries(env, [
    entryBase({ id: 'e:truth-task', title: '真值测试任务', status: 'done' }),
    entryBase({ id: 'e:truth-task2', title: '第二个任务' }),
  ]);
  const id = await openBatch(env, { taskId: 'e:truth-task' });
  await record(env, id, { path: path.join(env.material, 'a.md'), bytes: 10, sha256: 'a'.repeat(64) });
  const manifest = writeManifest(env, id);
  await closeBatch(env, id, { evidenceRef: manifest.path });
  const tree = await build(env);
  return { env, tree, batchId: id, manifestAbs: manifest.path };
}

test('T2a-T1 干净树：treeTruth 全过（ok=true，problems/stale 为空）', async (t) => {
  const { env, tree } = await makeTreeWithBatch(t);
  const truth = treeTruth(tree, { treeHomeDir: env.home });
  assert.equal(truth.ok, true, JSON.stringify(truth.problems));
  assert.deepEqual(truth.problems, []);
  assert.deepEqual(truth.stale, []);
  assert.ok(truth.checked && typeof truth.checked === 'object');
  assert.equal(truth.checked.orphans, 0);
});

test('T2a-T2 counts 上报值被改 → TRUTH_COUNTS_MISMATCH，ok=false', async (t) => {
  const { env, tree } = await makeTreeWithBatch(t);
  const bad = JSON.parse(JSON.stringify(tree));
  bad.counts.total += 1;
  const truth = treeTruth(bad, { treeHomeDir: env.home });
  assert.equal(truth.ok, false);
  const hit = truth.problems.find((p) => p.code === 'TRUTH_COUNTS_MISMATCH');
  assert.ok(hit, JSON.stringify(truth.problems));
  assert.ok(String(hit.detail).includes('total'));
});

test('T2a-T3 orphans 报表混入假孤儿 → TRUTH_ORPHANS_MISMATCH', async (t) => {
  const { env, tree } = await makeTreeWithBatch(t);
  const bad = JSON.parse(JSON.stringify(tree));
  bad.orphans.items.push({ id: 'e:ghost', type: 'task', title: '不存在', reason: 'parent_missing', parentId: 'e:no-such' });
  bad.orphans.count += 1;
  bad.orphans.byReason.parent_missing = (bad.orphans.byReason.parent_missing || 0) + 1;
  const truth = treeTruth(bad, { treeHomeDir: env.home });
  assert.equal(truth.ok, false);
  const hits = truth.problems.filter((p) => p.code === 'TRUTH_ORPHANS_MISMATCH');
  assert.ok(hits.length >= 1, JSON.stringify(truth.problems));
  assert.ok(hits.some((p) => String(p.detail).includes('e:ghost')));
});

test('T2a-T4 fe manifest 文件被改 → FE_MANIFEST_DRIFT 且 ok=false（证据漂移是失败不是提示）', async (t) => {
  const { env, tree, manifestAbs } = await makeTreeWithBatch(t);
  assert.equal(treeTruth(tree, { treeHomeDir: env.home }).ok, true, '动手前应该是干净的');

  const before = fs.readFileSync(manifestAbs, 'utf8');
  fs.writeFileSync(manifestAbs, `${before}<!-- 事后被改 -->\n`);
  const truth = treeTruth(tree, { treeHomeDir: env.home });
  assert.equal(truth.ok, false);
  const hit = truth.problems.find((p) => p.code === 'FE_MANIFEST_DRIFT');
  assert.ok(hit, JSON.stringify(truth.problems));
  assert.ok(String(hit.detail).includes('sha256'));
});

test('T2a-T5 watermark 落后（账本在前缀后又被改）→ 只进 stale（FE_WATERMARK_STALE），ok 仍为 true', async (t) => {
  const { env, tree } = await makeTreeWithBatch(t);
  const bad = JSON.parse(JSON.stringify(tree));
  bad.fileEvents.watermark.batches.completeSha256 = 'f'.repeat(64);
  const truth = treeTruth(bad, { treeHomeDir: env.home });
  assert.equal(truth.ok, true, JSON.stringify(truth.problems));
  assert.deepEqual(truth.problems, []);
  const stale = truth.stale.find((s) => s.code === 'FE_WATERMARK_STALE');
  assert.ok(stale, JSON.stringify(truth.stale));
  assert.equal(stale.reason, 'prefix-hash-mismatch');
});

test('T2a-T6 输入不是树（nodes 非数组）→ 结构化 TRUTH_INPUT_INVALID，不抛', () => {
  const truth = treeTruth({ counts: {}, orphans: {} }, { treeHomeDir: null });
  assert.equal(truth.ok, false);
  assert.equal(truth.problems[0].code, 'TRUTH_INPUT_INVALID');
});
