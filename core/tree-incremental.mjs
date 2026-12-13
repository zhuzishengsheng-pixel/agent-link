// G-TREE-07：树源指纹与保守增量补丁。只读探测；任何证不了的状态都交回全量构建。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const VERSION = 'tree-source-v2';

export function treeSourceFingerprint(source) {
  return crypto.createHash('sha256').update(JSON.stringify(source)).digest('hex');
}

function fileStamp(file, withText = false) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { path: file, exists: false, reason: 'not-a-file' };
    const bytes = fs.readFileSync(file);
    const stamp = { path: file, exists: true, bytes: st.size, mtime: st.mtime.toISOString(), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    return withText ? { stamp, text: bytes.toString('utf8') } : stamp;
  } catch (e) {
    const stamp = { path: file, exists: false, reason: String((e && e.code) || (e && e.message) || e).slice(0, 120) };
    return withText ? { stamp, text: '' } : stamp;
  }
}

function artifactPaths(previousTree, entriesRaw) {
  const paths = new Set();
  for (const node of previousTree?.nodes || []) {
    for (const item of node.artifacts || []) if (item && item.path) paths.add(item.path);
    const accepted = node.acceptance && node.acceptance.evidence;
    if (accepted && accepted.kind === 'artifact' && accepted.evidence && accepted.evidence.path) {
      paths.add(accepted.evidence.path);
    }
  }
  for (const line of String(entriesRaw || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      for (const item of entry.artifacts || []) if (typeof item === 'string' && item) paths.add(item);
    } catch { /* 坏行由全量构建如实报告；这里不猜测 */ }
  }
  return [...paths].sort();
}

function artifactStamp(evidence) {
  if (!evidence || !evidence.exists || evidence.directory) return evidence;
  // ≤4 MiB 的证据哈希已算过，直接复用；超过展示上限的产物也必须参与内容指纹。
  if (evidence.sha256) return { ...evidence, sourceSha256: evidence.sha256 };
  try {
    const fd = fs.openSync(evidence.path, 'r');
    try {
      const hash = crypto.createHash('sha256');
      const buf = Buffer.alloc(65536);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
      return { ...evidence, sourceSha256: hash.digest('hex') };
    } finally { fs.closeSync(fd); }
  } catch { return { ...evidence, sourceSha256: null }; }
}

/** 探测当前真源。artifactEvidence/gitRef 由 tree.mjs 注入，避免模块初始化环。 */
export async function inspectTreeSource({ home, registryMd, repo, previousTree = null, withGit = true, artifactEvidence, gitRef }) {
  const entriesFile = path.join(home, 'entries.jsonl');
  const entryFile = fileStamp(entriesFile, true);
  const entries = entryFile.stamp;
  const entriesRaw = entryFile.text;
  const dir = path.join(home, 'agent-file-events');
  const artifacts = [];
  for (const raw of artifactPaths(previousTree, entriesRaw)) {
    if (/^https?:\/\//i.test(raw)) continue;
    artifacts.push(artifactStamp(artifactEvidence(raw, { bases: [repo, path.dirname(registryMd), path.dirname(path.resolve(repo))] })));
  }
  artifacts.sort((a, b) => String(a.path).localeCompare(String(b.path)));
  const source = {
    v: VERSION,
    registry: fileStamp(registryMd),
    entries,
    ledgers: { batches: fileStamp(path.join(dir, 'batches.jsonl')), events: fileStamp(path.join(dir, 'events.jsonl')) },
    artifacts,
    repo: { path: path.resolve(repo), git: withGit ? await gitRef(repo) : null },
    gitDisabled: !withGit,
  };
  return { ok: true, source, fingerprint: treeSourceFingerprint(source) };
}

/** 只有 entries 变化时才补节点；registry/产物/Git/账本任一变化都全量。 */
export function planTreePatch(previousTree, nextTree, previousSource, nextSource) {
  if (!previousTree || !nextTree || !previousSource || !nextSource) return { mode: 'full', reason: 'no-previous' };
  if (previousSource.v !== VERSION || nextSource.v !== VERSION) return { mode: 'full', reason: 'source-version' };
  if (previousTree.sourceFingerprint !== treeSourceFingerprint(previousSource)
    || JSON.stringify(previousTree.source) !== JSON.stringify(previousSource)) {
    return { mode: 'full', reason: 'previous-fingerprint' };
  }
  if ((nextTree.entries?.bad || []).length) return { mode: 'full', reason: 'entries-corrupt' };
  for (const key of ['registry', 'ledgers', 'artifacts', 'repo']) {
    if (JSON.stringify(previousSource[key]) !== JSON.stringify(nextSource[key])) return { mode: 'full', reason: `${key}-changed` };
  }
  const oldNodes = new Map((previousTree.nodes || []).map((n) => [n.id, n]));
  const newIds = new Map((nextTree.nodes || []).map((n) => [n.id, n]));
  const changes = [];
  for (const node of previousTree.nodes || []) if (!newIds.has(node.id)) changes.push({ op: 'remove', nodeId: node.id });
  const semantic = (node) => {
    const copy = { ...node };
    if (copy.provenance) copy.provenance = { ...copy.provenance };
    delete copy.provenance.at;
    return JSON.stringify(copy);
  };
  for (const node of nextTree.nodes || []) {
    const old = oldNodes.get(node.id) || null;
    if (!old || semantic(old) !== semantic(node)) changes.push({ op: old ? 'update' : 'add', nodeId: node.id, node });
  }
  if (changes.length > 500) return { mode: 'full', reason: 'too-many-changes', changes };
  return { mode: 'patch', reason: 'entries-only', changes };
}

/** 保留未变化节点对象，只替换明确变化节点；全局派生字段取本次构建结果。 */
export function applyTreePatch(previousTree, nextTree, plan) {
  const nodes = new Map((previousTree.nodes || []).map((n) => [n.id, n]));
  for (const change of plan.changes) {
    if (change.op === 'remove') nodes.delete(change.nodeId);
    else nodes.set(change.nodeId, change.node);
  }
  const tree = { ...previousTree };
  for (const key of ['version', 'generatedAt', 'treeHome', 'registry', 'entries', 'orphans', 'quarantine', 'fileEvents', 'repo', 'counts', 'roots', 'source', 'sourceFingerprint']) {
    if (nextTree[key] !== undefined) tree[key] = nextTree[key];
  }
  tree.nodes = (nextTree.nodes || []).map((node) => nodes.get(node.id)).filter(Boolean);
  return tree;
}
