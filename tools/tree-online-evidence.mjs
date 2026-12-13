#!/usr/bin/env node
// G-TREE-01：在真实 TREE_HOME 的临时副本里验证「事件追加 → 投影 → 重建」。
// 真实树只读；证据写入独立 --out，临时副本用后即删。重复跑测必须换新目录。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginBatch, recordFileEvent, endBatch } from '#tree/file-events.mjs';
import { buildTree, defaultRegistryPath, readTreeEvents, treeHome, writeTree } from '#core/tree.mjs';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const COPY_FILES = ['entries.jsonl', 'tree.json', 'tree-events.jsonl', 'README.md', 'human-tree.json', 'approvals.json', 'approval-notifications.jsonl'];
const COPY_DIRS = ['ledger', 'agent-file-events'];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha12 = (hex) => hex.slice(0, 12);

export function parseArgs(argv) {
  const out = { source: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (key !== '--source' && key !== '--out') throw new Error(`未知参数：${key}`);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${key} 需要路径`);
    out[key.slice(2)] = path.resolve(value);
  }
  if (!out.source || !out.out) throw new Error('用法：node tools/tree-online-evidence.mjs --source <TREE_HOME> --out <新证据目录>');
  return out;
}

function within(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** 全文件清单：路径、size、mtime、内容哈希；用于证明真实树前后未变。 */
export function snapshotTreeFiles(root) {
  const files = [];
  const walk = (dir, rel = '') => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, ent.name);
      const next = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) walk(abs, next);
      else if (ent.isFile()) {
        const st = fs.statSync(abs);
        const hash = sha256(fs.readFileSync(abs));
        files.push({ path: next, bytes: st.size, mtimeMs: st.mtimeMs, sha256: hash });
      }
    }
  };
  walk(root);
  const digest = sha256(files.map((f) => `${f.path}\0${f.bytes}\0${f.mtimeMs}\0${f.sha256}\n`).join(''));
  return { fileCount: files.length, totalBytes: files.reduce((n, f) => n + f.bytes, 0), sha256: digest, sha12: sha12(digest), files };
}

function copyState(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const name of COPY_FILES) {
    const from = path.join(source, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(target, name));
  }
  for (const name of COPY_DIRS) {
    const from = path.join(source, name);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(target, name), { recursive: true });
  }
}

async function buildAndWrite(home, now) {
  const built = await buildTree({
    registryMd: defaultRegistryPath(), repo: HERE, treeHomeDir: home, entriesHome: home, withGit: false, now,
  });
  const written = await writeTree(built.tree, { home, commit: false, message: 'tree-online-evidence' });
  if (!written.ok) throw new Error(`重建落盘失败：${written.error?.code || written.git?.error || 'unknown'}`);
  return { tree: built.tree, written };
}

export async function runEvidence({ source, out }) {
  source = path.resolve(source);
  out = path.resolve(out);
  if (!fs.existsSync(path.join(source, 'entries.jsonl'))) throw new Error(`源树缺少 entries.jsonl：${source}`);
  if (within(out, source) || within(source, out)) throw new Error('证据目录与源树必须互不包含');
  if (fs.existsSync(path.join(out, 'results.json'))) throw new Error(`拒绝覆盖既有证据：${path.join(out, 'results.json')}`);
  fs.mkdirSync(out, { recursive: true });

  const before = snapshotTreeFiles(source);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-tree01-'));
  const home = path.join(temp, 'tree-home');
  const material = path.join(temp, 'material');
  const result = { ok: false, source, out, temp, sourceBefore: before, sourceAfter: null, steps: {}, error: null };
  try {
    copyState(source, home);
    fs.mkdirSync(material, { recursive: true });
    const rootsConfig = path.join(temp, 'agent-roots.json');
    fs.writeFileSync(rootsConfig, `${JSON.stringify({ version: 1, roots: [{ id: 'mat', path: material, policy: 'material' }] }, null, 2)}\n`);

    const baseline = await buildAndWrite(home, new Date());
    result.steps.baseline = { seq: baseline.tree.seq, rev: baseline.tree.rev, delta: baseline.written.delta, fileEvents: baseline.tree.fileEvents };

    // 投影只认能命中的 taskId：没有归属的批次只计数、不成节点。取基线树里一个真实任务作锚点。
    const anchorTask = baseline.tree.nodes.find((n) => n.type === 'task');
    if (!anchorTask) throw new Error('基线树里没有任务节点，无法验证 taskId 归属投影');

    const opened = await beginBatch({
      agentRef: { agentId: 'worker-tree01', instance: 'win-sec' }, sessionRef: { sessionId: 'sess-tree01-evidence' },
      taskId: anchorTask.id, roots: ['mat'], rootsConfig, home,
    });
    if (!opened.ok) throw new Error(`beginBatch 失败：${opened.error?.code}`);
    const batchId = opened.batchId;
    const materialFile = path.join(material, 'evidence.txt');
    const body = 'G-TREE-01 temporary-copy evidence\n';
    fs.writeFileSync(materialFile, body);
    const recorded = await recordFileEvent({
      batchId, action: 'add', path: materialFile, bytes: Buffer.byteLength(body), sha256: sha256(body), home,
    });
    if (!recorded.ok) throw new Error(`recordFileEvent 失败：${recorded.error?.code}`);
    const manifestPath = path.join(home, 'agent-file-events', 'manifests', `${batchId}.json`);
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    const manifest = { batchId, purpose: 'G-TREE-01 temporary-copy online evidence', file: materialFile, bytes: Buffer.byteLength(body), sha256: sha256(body) };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const closed = await endBatch({ batchId, status: 'completed', evidenceRef: manifestPath, home });
    if (!closed.ok) throw new Error(`endBatch 失败：${closed.error?.code}`);
    result.steps.append = { batchId, eventId: recorded.event.eventId, eventCount: closed.batch.eventCount, status: closed.batch.status, manifestPath, manifestSha256: sha256(fs.readFileSync(manifestPath)) };

    const projected = await buildAndWrite(home, new Date());
    const node = projected.tree.nodes.find((n) => n.id === `fe:${batchId}`);
    const item = projected.tree.fileEvents.items.find((it) => it.batchId === batchId);
    if (!node || !item) throw new Error('已完成批次未投影为 fe 节点');
    if (node.parentId !== anchorTask.id) throw new Error(`fe 节点未挂到 taskId 命中的任务（parentId=${node.parentId}，期望 ${anchorTask.id}）`);
    if (node.evidenceRef !== manifestPath || node.fileEvents.manifestSha256 !== result.steps.append.manifestSha256) throw new Error('fe 节点 manifest 指针或哈希不一致');
    const events = readTreeEvents(home, { since: baseline.tree.seq });
    const addEvent = events.events.find((e) => e.nodeId === node.id && e.op === 'add');
    if (!addEvent) throw new Error('tree-events 中没有 fe 节点 add 事件');
    result.steps.projection = {
      nodeId: node.id, parentId: node.parentId, evidenceRef: node.evidenceRef, manifestSha256: node.fileEvents.manifestSha256,
      eventCount: node.artifacts[0].eventCount, seq: projected.tree.seq, rev: projected.tree.rev,
      delta: projected.written.delta, addEvent,
    };

    const repeated = await buildAndWrite(home, new Date());
    if (repeated.written.delta.mode !== 'none' || repeated.tree.seq !== projected.tree.seq || repeated.tree.rev !== projected.tree.rev) throw new Error('无变化重建未保持幂等');
    if (repeated.tree.nodes.filter((n) => n.id === `fe:${batchId}`).length !== 1) throw new Error('重复重建后 fe 节点不唯一');
    result.steps.idempotent = { seq: repeated.tree.seq, rev: repeated.tree.rev, delta: repeated.written.delta, feNodeCount: 1 };
    result.ok = true;
  } catch (error) {
    result.error = String(error?.message || error);
  } finally {
    result.sourceAfter = snapshotTreeFiles(source);
    result.sourceUnchanged = JSON.stringify(before) === JSON.stringify(result.sourceAfter);
    fs.rmSync(temp, { recursive: true, force: true });
    result.tempRemoved = !fs.existsSync(temp);
    if (result.ok && !result.sourceUnchanged) {
      result.ok = false;
      result.error = '真实 TREE_HOME 前后清单不一致；证据不通过';
    }
    fs.writeFileSync(path.join(out, 'results.json'), `${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log('node tools/tree-online-evidence.mjs --source <TREE_HOME> --out <新证据目录>');
    } else {
      const result = await runEvidence(args);
      console.log(JSON.stringify({ ok: result.ok, sourceUnchanged: result.sourceUnchanged, batchId: result.steps.append?.batchId, nodeId: result.steps.projection?.nodeId, delta: result.steps.projection?.delta?.mode, results: path.join(result.out, 'results.json'), error: result.error }, null, 2));
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 2;
  }
}
