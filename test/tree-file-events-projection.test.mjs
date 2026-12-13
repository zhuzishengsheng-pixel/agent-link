// TREE-SPEC T2a（G-TREE-01）：file-events 已完成批次 → 树的只读投影。
// 全部在临时 TREE_HOME / 临时声明根里跑：不碰真实树、不碰真实账本、不重启任何服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beginBatch, recordFileEvent, endBatch, batchesPath, eventsPath } from '#tree/file-events.mjs';
import { buildTree, renderOutline, writeTree } from '#core/tree.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过落盘用例';

const AGENT = { agentId: 'worker-t2a', instance: 'win-sec' };
const SESSION = { sessionId: 'sess-t2a-0001' };
const MIN_REGISTRY = '# 测试台账\n\n> 唯一事实来源。\n';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const errText = (r) => JSON.stringify(r && (r.error || r));

/** 一套临时环境：TREE_HOME（账本落这里）+ 临时代码仓库 + 一个声明材料根 + 最小 registry.md。 */
function makeEnv(t, prefix = 'tree-t2a-') {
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
  fs.mkdirSync(env.home, { recursive: true });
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

/** 真 manifest 文件（内容随意，只要可读、sha256 可算）。 */
function writeManifest(env, batchId, body = { batchId, note: 't2a manifest' }) {
  const dir = path.join(env.home, 'manifests');
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, `${batchId}.json`);
  const text = `${JSON.stringify(body, null, 2)}\n`;
  fs.writeFileSync(abs, text);
  return { path: abs, bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

async function build(env, over = {}) {
  const { tree } = await buildTree({
    registryMd: env.regPath, repo: env.repo, treeHomeDir: env.home, entriesHome: env.home, withGit: false, ...over,
  });
  return tree;
}

const feArtifacts = (tree) => tree.nodes.filter((n) => n.type === 'artifact' && String(n.id).startsWith('fe:'));

// ---------- A. 主验收：只投影「已完成且 manifest 可核验」的批次 ----------

test('T2a 主验收：1 个有效批次投影成 1 个 artifact 节点并挂到 taskId 命中的任务；半开批次不投影且报 not_completed', async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:t2a-task', title: '被批次挂靠的任务' })]);

  // 有效批次：3 条事件（2 写 + 1 删除带墓碑），关成 completed，manifest 真存在。
  const good = await openBatch(env, { taskId: 'e:t2a-task' });
  await record(env, good, { path: path.join(env.material, 'a.md'), bytes: 10, sha256: 'a'.repeat(64) });
  await record(env, good, { action: 'modify', path: path.join(env.material, 'a.md'), bytes: 20, sha256: 'b'.repeat(64) });
  await record(env, good, { action: 'delete', path: path.join(env.material, 'gone.md'), tombstone: '测试删除' });
  const manifest = writeManifest(env, good);
  await closeBatch(env, good, { evidenceRef: manifest.path });

  // 半开批次：只有 begin + 1 条事件，没关。
  const half = await openBatch(env, { taskId: 'e:t2a-task' });
  await record(env, half, { path: path.join(env.material, 'b.md') });

  // 完成但 manifest 指向不存在文件：跳过而不是伪造 sha256。
  const noManifest = await openBatch(env);
  await record(env, noManifest, { path: path.join(env.material, 'c.md') });
  await closeBatch(env, noManifest, { evidenceRef: path.join(env.root, 'no-such-manifest.json') });

  const tree = await build(env);

  assert.equal(tree.fileEvents.batchesRead, 3);
  assert.equal(tree.fileEvents.projected, 1);
  assert.equal(tree.fileEvents.missing, false);
  assert.equal(tree.counts.fileEventBatches, 1);
  assert.equal(tree.counts.fileEventBatchesRead, 3);
  assert.equal(tree.counts.fileEventBatchesSkipped, 2);
  assert.deepEqual(
    tree.fileEvents.skipped.map((s) => `${s.batchId}:${s.reason}`).sort(),
    [`${half}:not_completed`, `${noManifest}:manifest_missing`].sort(),
  );
  const halfSkip = tree.fileEvents.skipped.find((s) => s.batchId === half);
  assert.equal(halfSkip.status, 'open');

  // 只有一个 fe 节点；half / noManifest 都不建节点。
  const feNodes = feArtifacts(tree);
  assert.equal(feNodes.length, 1, JSON.stringify(feNodes.map((n) => n.id)));
  const node = feNodes[0];
  assert.equal(node.id, `fe:${good}`);
  assert.equal(node.type, 'artifact');
  assert.equal(node.title, `文件批次 ${good}`);
  assert.equal(node.status, null);
  assert.equal(node.parentId, 'e:t2a-task', 'taskId 命中任务 → 挂在任务下');
  assert.equal(node.evidenceRef, manifest.path, 'T1 evidenceRef = 批次 manifest 路径');
  assert.equal(node.owner, 'worker-t2a@win-sec');
  assert.equal(node.retention, null);
  assert.deepEqual(node.links, [{ type: 'file-events-batch', to: 'e:t2a-task' }]);
  assert.equal(node.provenance.source, 'file-events');
  assert.equal(node.provenance.text, manifest.path);
  assert.ok(node.createdAt && node.updatedAt, '起止时间来自批次 open/close 行');

  // 批次摘要留在 artifacts[]（与老产物证据字段兼容：path/exists/bytes/sha256）。
  assert.equal(node.artifacts.length, 1);
  const art = node.artifacts[0];
  assert.equal(art.path, manifest.path);
  assert.equal(art.kind, 'file-events-batch');
  assert.equal(art.exists, true);
  assert.equal(art.bytes, manifest.bytes, 'bytes 描述 path 这个 manifest 文件本身');
  assert.equal(art.sha256, manifest.sha256, 'sha256 = manifest 文件的真实哈希');
  assert.match(art.sha256, /^[0-9a-f]{64}$/);
  assert.equal(art.count, 3);
  assert.equal(art.eventCount, 3);
  assert.equal(art.tombstoneCount, 1);
  assert.equal(art.totalBytes, 30, '事件里报的 bytes 合计');
  assert.deepEqual(art.roots, ['mat']);

  // node.fileEvents 只是指针，不是全量详情（makeNode 把 builder 的 extra 包摊平到节点顶层）。
  assert.deepEqual(node.fileEvents, {
    batchId: good, manifestPath: manifest.path, manifestSha256: manifest.sha256,
    eventCount: 3, tombstoneCount: 1,
  });

  // 挂接关系双向都对：任务 children 里有它，且它到得了 root。
  const task = tree.nodes.find((n) => n.id === 'e:t2a-task');
  assert.ok(task.children.includes(`fe:${good}`), '父任务 children 含 fe 节点');
  assert.equal(tree.fileEvents.items.length, 1);
  assert.equal(tree.fileEvents.items[0].mount, 'task');
  assert.deepEqual(tree.fileEvents.unmounted, []);

  // 幂等：重建一遍，节点数不变、fe 节点不翻倍。
  const again = await build(env);
  assert.equal(feArtifacts(again).length, 1);
  assert.equal(again.counts.total, tree.counts.total);
  assert.equal(again.counts.fileEventBatches, 1);
});

// ---------- B. 落点：无归属批次不投影，只计数（不建兜底轮次） ----------

test('T2a 无归属不投影：taskId 为空或找不到任务时只计数，不建节点、不建兜底轮次', async (t) => {
  const env = makeEnv(t);
  const missing = await openBatch(env, { taskId: 'e:no-such-task' });
  await record(env, missing, { path: path.join(env.material, 'x.md'), bytes: 5 });
  await closeBatch(env, missing, { evidenceRef: writeManifest(env, missing).path });

  // 周期扫描的典型形态：压根没有 taskId。
  const noTask = await openBatch(env);
  await record(env, noTask, { path: path.join(env.material, 'y.md'), bytes: 7 });
  await closeBatch(env, noTask, { evidenceRef: writeManifest(env, noTask).path });

  const tree = await build(env);
  assert.equal(tree.fileEvents.projected, 0, '无归属批次不进结构');
  assert.equal(tree.counts.fileEventBatches, 0);
  assert.equal(tree.counts.fileEventBatchesUnmounted, 2);
  assert.equal(tree.fileEvents.unmountedCount, 2);
  assert.deepEqual(
    tree.fileEvents.unmounted.map((u) => `${u.batchId}:${u.reason}`).sort(),
    [`${missing}:task_missing`, `${noTask}:no_task`].sort(),
  );
  assert.deepEqual(feArtifacts(tree), [], '不建 fe 节点');
  assert.equal(tree.nodes.filter((n) => n.id === 'fe:fallback-iteration').length, 0, '不再建兜底轮次');

  // 账本仍可回查（不是删数据，只是不投影）。
  const ledger = fs.readFileSync(path.join(env.home, 'agent-file-events', 'batches.jsonl'), 'utf8');
  assert.ok(ledger.includes(missing) && ledger.includes(noTask), '两个批次仍在账本');

  // 重建稳定：计数不翻倍、节点数不变。
  const again = await build(env);
  assert.equal(again.fileEvents.unmountedCount, 2);
  assert.equal(again.counts.total, tree.counts.total);
});

// ---------- C. manifest 解析：相对路径按 treeHomeDir 解析；目录不是 manifest ----------

test('T2a manifest 核验：相对 evidenceRef 按 TREE_HOME 解析出绝对路径；目录被判 manifest_unreadable 并跳过', async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:t2a-rel', title: '相对路径批次挂靠的任务' })]);

  const rel = await openBatch(env, { taskId: 'e:t2a-rel' });
  await record(env, rel, { path: path.join(env.material, 'r.md') });
  const manifest = writeManifest(env, rel);
  const relRef = path.relative(env.home, manifest.path).replace(/\\/g, '/');
  await closeBatch(env, rel, { evidenceRef: relRef });

  const dirRef = await openBatch(env);
  await record(env, dirRef, { path: path.join(env.material, 'd.md') });
  await closeBatch(env, dirRef, { evidenceRef: env.material });

  const tree = await build(env);
  assert.equal(tree.fileEvents.projected, 1);
  const skip = tree.fileEvents.skipped.find((s) => s.batchId === dirRef);
  assert.equal(skip.reason, 'manifest_unreadable');

  const node = feArtifacts(tree)[0];
  assert.equal(node.id, `fe:${rel}`);
  assert.equal(node.evidenceRef, manifest.path, '相对 evidenceRef 落成解析后的绝对路径');
  assert.equal(node.fileEvents.manifestSha256, manifest.sha256);
});

// ---------- D. 跳过原因：事件数对不上 / 关闭后账本变坏 / 批次账本本身坏 ----------

test('T2a 跳过原因：event_count_mismatch、events_corrupt、batches_ledger_corrupt 都只报告不建节点', async (t) => {
  // D1：关批后从 events.jsonl 删掉一条事件 → 现读条数少 1。
  {
    const env = makeEnv(t, 'tree-t2a-mismatch-');
    const b = await openBatch(env);
    await record(env, b, { path: path.join(env.material, 'm1.md') });
    await record(env, b, { path: path.join(env.material, 'm2.md') });
    await closeBatch(env, b, { evidenceRef: writeManifest(env, b).path });
    const file = eventsPath(env.home);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
    assert.equal(lines.length, 2);
    fs.writeFileSync(file, `${lines[0]}\n`);
    const tree = await build(env);
    assert.equal(tree.fileEvents.projected, 0);
    assert.deepEqual(tree.fileEvents.skipped.map((s) => s.reason), ['event_count_mismatch']);
    assert.equal(feArtifacts(tree).length, 0);
    assert.equal(tree.counts.fileEventBatchesSkipped, 1);
  }

  // D2：关批后 events.jsonl 出现坏行（关闭时 corruptEvents=0）→ 无法归因，整批跳过。
  {
    const env = makeEnv(t, 'tree-t2a-corrupt-');
    const b = await openBatch(env);
    await record(env, b, { path: path.join(env.material, 'c1.md') });
    await closeBatch(env, b, { evidenceRef: writeManifest(env, b).path });
    fs.appendFileSync(eventsPath(env.home), 'not-json-corrupt-line\n');
    const tree = await build(env);
    assert.equal(tree.fileEvents.projected, 0);
    assert.equal(tree.fileEvents.skipped[0].reason, 'events_corrupt');
    assert.equal(feArtifacts(tree).length, 0);
  }

  // D3：batches.jsonl 有坏行 → 折叠不可信，所有批次都不投影。
  {
    const env = makeEnv(t, 'tree-t2a-batchcorrupt-');
    const b = await openBatch(env);
    await record(env, b, { path: path.join(env.material, 'bc1.md') });
    await closeBatch(env, b, { evidenceRef: writeManifest(env, b).path });
    fs.appendFileSync(batchesPath(env.home), 'broken-batches-line\n');
    const tree = await build(env);
    assert.equal(tree.fileEvents.batchesRead, 1);
    assert.equal(tree.fileEvents.projected, 0);
    assert.equal(tree.fileEvents.skipped[0].reason, 'batches_ledger_corrupt');
    assert.equal(feArtifacts(tree).length, 0);
  }
});

// ---------- E. 外露：tree.json / 大纲 / `tree.mjs show --json` ----------

test('T2a 外露：fileEvents 进 tree.json 与 show --json，大纲有投影行；无账本时报告为空', { skip: NO_GIT }, async (t) => {
  const env = makeEnv(t);
  seedEntries(env, [entryBase({ id: 'e:visible', title: '落盘可见的任务' })]);
  const b = await openBatch(env, { taskId: 'e:visible' });
  await record(env, b, { path: path.join(env.material, 'v.md'), bytes: 7 });
  const manifest = writeManifest(env, b);
  await closeBatch(env, b, { evidenceRef: manifest.path });

  const tree = await build(env);
  const w = await writeTree(tree, { home: env.home, commit: false });
  assert.equal(w.ok, true, JSON.stringify(w.git || {}));
  const onDisk = JSON.parse(fs.readFileSync(path.join(env.home, 'tree.json'), 'utf8'));
  assert.equal(onDisk.fileEvents.projected, 1);
  assert.equal(onDisk.counts.fileEventBatches, 1);
  assert.equal(onDisk.nodes.filter((n) => n.id === `fe:${b}`).length, 1);

  const outline = renderOutline(tree);
  assert.match(outline, /file-events 批次：读取 1 \/ 投影 1 \/ 跳过 0/);
  assert.match(outline, new RegExp(`文件批次 ${b}`));

  const cli = spawnSync(process.execPath, [path.join(HERE, 'core', 'tree.mjs'), 'show', '--json', '--no-git', '--registry', env.regPath, '--home', env.home], {
    env: { ...process.env, AGENT_LINK_TREE_HOME: env.home, AGENT_LINK_REPO: env.repo },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr);
  const shown = JSON.parse(cli.stdout);
  assert.equal(shown.fileEvents.projected, 1);
  assert.equal(shown.counts.fileEventBatches, 1);
  assert.equal(shown.nodes.find((n) => n.id === `fe:${b}`).evidenceRef, manifest.path);

  // 无账本的 TREE_HOME：报告字段齐全、零投影、不建任何 fe 节点（老树行为不变）。
  const bare = makeEnv(t, 'tree-t2a-bare-');
  const bareTree = await build(bare);
  assert.equal(bareTree.fileEvents.batchesRead, 0);
  assert.equal(bareTree.fileEvents.projected, 0);
  assert.deepEqual(bareTree.fileEvents.skipped, []);
  assert.equal(bareTree.fileEvents.missing, true);
  assert.equal(feArtifacts(bareTree).length, 0);
});