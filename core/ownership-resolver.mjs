// ownership-resolver.mjs —— append-only 归属迁移的纯解析器。
//
// 输入当前 tree、registry、内容仓 manifest 记录与 Git 证据，只输出计划，不读盘、不写盘、不执行 Git。
// 证据优先级：registry alias/identity → manifest 精确 source_path/target_path + verified_sha256 → Git HEAD/log/show。
// unknown/shared/local-win、主次不明与哈希冲突一律不猜；已登记的具体 owner 保持粘性。
import path from 'node:path';

const ENTRY_TYPES = new Set(['project', 'iteration', 'task']);
const AMBIGUOUS_OWNERS = new Set(['unknown', 'shared', 'local-win']);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const own = (obj, key) => Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function pathKey(value) {
  let raw = text(value);
  if (!raw) return '';
  raw = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  // path.posix.normalize 不访问文件系统，可去掉精确路径中的冗余 ./ 与 ../。
  raw = path.posix.normalize(raw);
  return raw.toLowerCase();
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function addAlias(aliases, alias, target, canonical) {
  const a = text(alias);
  const t = text(target);
  if (!a || !t || !canonical.has(t)) return;
  const key = a.toLowerCase();
  const prev = aliases.get(key);
  if (prev && prev !== t) aliases.set(key, null);
  else aliases.set(key, t);
}

function registryView(registry) {
  const instances = isPlainObject(registry && registry.instances) ? registry.instances : {};
  const names = Object.keys(instances)
    .map((name) => text(name))
    .filter((name) => name && !AMBIGUOUS_OWNERS.has(name.toLowerCase()) && !/[\\/]/.test(name) && !name.includes('..'));
  const provisional = new Set(names);
  const aliases = new Map();

  const addAlias = (alias, target) => {
    const a = text(alias);
    const t = text(target);
    if (!a || !t || !provisional.has(t)) return;
    const key = a.toLowerCase();
    const prev = aliases.get(key);
    if (prev && prev !== t) aliases.set(key, null);
    else aliases.set(key, t);
  };

  for (const name of names) {
    const entry = instances[name];
    if (!isPlainObject(entry)) continue;
    if (Array.isArray(entry.aliases)) for (const alias of entry.aliases) addAlias(alias, name);
    const target = entry.aliasOf || entry.canonicalInstance || entry.canonical || entry.memberOf || entry.instance || entry.migratedTo || entry.targetInstance;
    if (text(target)) addAlias(name, target);
  }

  const addAliasMap = (value) => {
    if (Array.isArray(value)) {
      for (const row of value) {
        if (!isPlainObject(row)) continue;
        addAlias(row.alias || row.memberId || row.name, row.instance || row.target || row.canonical);
      }
      return;
    }
    if (!isPlainObject(value)) return;
    for (const [alias, target] of Object.entries(value)) {
      if (typeof target === 'string') addAlias(alias, target);
      else if (isPlainObject(target)) addAlias(alias, target.instance || target.target || target.canonical);
    }
  };

  addAliasMap(registry && registry.aliases);
  addAliasMap(registry && registry.legacyAliases);
  addAliasMap(registry && registry.legacy);
  addAliasMap(registry && registry.legacy && registry.legacy.aliases);
  addAliasMap(registry && registry.members);

  const resolveAliasTarget = (target, seen = new Set()) => {
    if (!provisional.has(target)) return null;
    const next = aliases.get(target.toLowerCase());
    if (!next) return target;
    if (seen.has(target)) return null;
    seen.add(target);
    return resolveAliasTarget(next, seen);
  };
  for (const [key, target] of aliases) {
    aliases.set(key, target ? resolveAliasTarget(target) : null);
  }

  const canonical = new Set(names.filter((name) => !aliases.has(name.toLowerCase())));
  const identities = new Map();
  const addIdentity = (value, target) => {
    const key = text(value).toLowerCase();
    if (!key || !canonical.has(target)) return;
    const prev = identities.get(key);
    if (prev && prev !== target) identities.set(key, null);
    else identities.set(key, target);
  };
  for (const name of canonical) {
    addIdentity(name, name);
    const entry = instances[name];
    if (isPlainObject(entry)) addIdentity(entry.displayName, name);
  }
  for (const [key, target] of aliases) if (target) addIdentity(key, target);
  return { instances, canonical, aliases, identities };
}

function resolveIdentity(value, view) {
  const raw = text(value);
  if (!raw) return null;
  if (view.canonical.has(raw)) return raw;
  return view.identities.get(raw.toLowerCase()) || null;
}

function resolveAlias(value, view) {
  const raw = text(value);
  if (!raw) return null;
  return view.aliases.get(raw.toLowerCase()) || null;
}

function artifactRows(node) {
  const rows = [];
  for (const artifact of Array.isArray(node.artifacts) ? node.artifacts : []) {
    if (typeof artifact === 'string') rows.push({ path: artifact, sha256: null });
    else if (artifact && typeof artifact === 'object') rows.push({ path: text(artifact.path), sha256: text(artifact.sha256).toLowerCase() || null });
  }
  return rows.filter((row) => row.path);
}

function validManifestRecord(record) {
  return isPlainObject(record)
    && Boolean(text(record.source_path))
    && Boolean(text(record.target_path))
    && SHA256_RE.test(text(record.verified_sha256));
}

function manifestRef(record) {
  if (text(record.evidenceRef)) return text(record.evidenceRef);
  const file = text(record.__manifestPath || record.manifestPath || record.manifest);
  if (file) return `manifest://${encodeURIComponent(file)}${Number.isInteger(record.__line) ? `#L${record.__line}` : ''}`;
  return `manifest://source/${encodeURIComponent(text(record.source_path))}?target=${encodeURIComponent(text(record.target_path))}&sha256=${text(record.verified_sha256).toLowerCase()}`;
}

function gitRef(evidence) {
  if (text(evidence.evidenceRef)) return text(evidence.evidenceRef);
  const repo = text(evidence.repo);
  const head = text(evidence.head);
  const rel = text(evidence.path);
  if (repo && head && rel) return `git://${repo}@${head}/${rel.replace(/\\/g, '/')}`;
  return `git://${head || 'unknown'}/${rel || 'unknown'}`;
}

function latestGitLog(evidence) {
  const raw = evidence.log;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    return raw.split(/\r?\n/).filter(Boolean).map((line) => {
      const [commit, author, email, subject] = line.split('\u0000');
      return { commit, author, email, subject };
    });
  }
  if (isPlainObject(raw) && Array.isArray(raw.entries)) return raw.entries;
  return [];
}

function gitItemsForNode(gitEvidence, node) {
  if (!isPlainObject(gitEvidence)) return [];
  const direct = gitEvidence[node.id];
  if (direct) return Array.isArray(direct.items) ? direct.items : [direct];
  if (isPlainObject(gitEvidence.nodes)) {
    const item = gitEvidence.nodes[node.id];
    if (item) return Array.isArray(item.items) ? item.items : [item];
  }
  const out = [];
  for (const [key, value] of Object.entries(gitEvidence)) {
    if (key === 'nodes' || !isPlainObject(value)) continue;
    if (pathKey(key) === pathKey(node.id)) out.push(value);
  }
  return out;
}

function countReasons(values) {
  const out = {};
  for (const value of values) out[value] = (out[value] || 0) + 1;
  return out;
}

/**
 * 纯函数。manifestRecords 可以是数组；gitEvidence 可按节点 id 索引，或使用 {nodes:{id:evidence}}。
 * 返回 updates[{id,from,to,evidenceRef,reason,confidence}]、skipped[{id,reason}]、orphans[]、summary。
 */
export function resolveOwnership({
  tree,
  registry,
  manifestRecords = [],
  manifests,
  gitEvidence = {},
  contentRepo = null,
  nodeIds = null,
} = {}) {
  const allNodes = Array.isArray(tree && tree.nodes) ? tree.nodes : [];
  const nodes = Array.isArray(nodeIds) ? allNodes.filter((node) => node && nodeIds.includes(node.id)) : allNodes;
  const records = Array.isArray(manifestRecords) ? manifestRecords : (Array.isArray(manifests) ? manifests : []);
  const view = registryView(registry);
  const byPath = new Map();
  for (const record of records) {
    if (!isPlainObject(record) || !text(record.source_path) || !text(record.target_path)) continue;
    for (const key of [pathKey(record.source_path), pathKey(record.target_path)]) {
      if (!key) continue;
      if (!byPath.has(key)) byPath.set(key, []);
      byPath.get(key).push(record);
    }
    if (contentRepo) {
      const absoluteTarget = pathKey(path.resolve(String(contentRepo), text(record.target_path)));
      if (!byPath.has(absoluteTarget)) byPath.set(absoluteTarget, []);
      byPath.get(absoluteTarget).push(record);
    }
  }

  const updates = [];
  const skipped = [];
  const orphans = [];
  const skip = (node, reason, orphan = false) => {
    skipped.push({ id: node.id, reason });
    if (orphan) orphans.push({ id: node.id, owner: text(node.owner) || null, reason });
  };
  const update = (node, to, evidenceRef, reason, confidence) => {
    updates.push({ id: node.id, from: text(node.owner) || null, to, evidenceRef, reason, confidence });
  };

  for (const node of nodes) {
    if (!node || typeof node.id !== 'string') continue;
    if (!ENTRY_TYPES.has(node.type)) {
      skip(node, 'unsupported-node-type');
      continue;
    }
    const owner = text(node.owner);
    if (owner && AMBIGUOUS_OWNERS.has(owner.toLowerCase())) {
      skip(node, 'owner-ambiguous', true);
      continue;
    }
    if (owner && view.aliases.has(owner.toLowerCase()) && !view.aliases.get(owner.toLowerCase())) {
      skip(node, 'registry-alias-conflict', true);
      continue;
    }
    // 已登记的具体 owner 粘性：manifest/Git 不能把它改到另一实例。
    if (owner && view.canonical.has(owner)) {
      skip(node, 'owner-sticky');
      continue;
    }

    const identityValues = [node.owner, node.assignee, node.createdBy, node.provenance && node.provenance.who, node.verifier]
      .map(text).filter(Boolean);
    const aliasTargets = [...new Set(identityValues.map((value) => resolveAlias(value, view)).filter(Boolean))];
    if (aliasTargets.length > 1) {
      skip(node, 'registry-alias-conflict', true);
      continue;
    }
    if (aliasTargets.length === 1) {
      update(node, aliasTargets[0], `registry://alias/${encodeURIComponent(identityValues.find((value) => resolveAlias(value, view) === aliasTargets[0]))}`, 'registry-alias', 'high');
      continue;
    }
    const directCandidates = [
      ['owner', node.owner],
      ['assignee', node.assignee],
      ['createdBy', node.createdBy],
      ['verifier', node.verifier],
      ['provenance.who', node.provenance && node.provenance.who],
    ].map(([field, value]) => ({ field, value: text(value), target: resolveIdentity(value, view) }))
      .filter((item) => item.value && item.target);
    const directTargets = [...new Set(directCandidates.map((item) => item.target))];
    if (directTargets.length > 1) {
      skip(node, 'direct-identity-conflict', true);
      continue;
    }
    if (directTargets.length === 1) {
      const hit = directCandidates.find((item) => item.target === directTargets[0]);
      update(node, directTargets[0], `tree://${encodeURIComponent(node.id)}/${hit.field}`, `direct-${hit.field}`, 'high');
      continue;
    }
    const artifacts = artifactRows(node);
    const manifestCandidates = [];
    let manifestMatched = false;
    let manifestProblem = null;
    for (const artifact of artifacts) {
      const matches = byPath.get(pathKey(artifact.path)) || [];
      if (!matches.length) continue;
      manifestMatched = true;
      if (matches.some((record) => !validManifestRecord(record))) {
        manifestProblem = 'manifest-unverified';
        break;
      }
      const hashes = new Set(matches.map((record) => text(record.verified_sha256).toLowerCase()));
      if (hashes.size !== 1 || (artifact.sha256 && !hashes.has(artifact.sha256))) {
        manifestProblem = 'hash-conflict';
        break;
      }
      const sources = matches.map((record) => text(record.source_instance));
      if (sources.some((source) => !source || AMBIGUOUS_OWNERS.has(source.toLowerCase()))) {
        manifestProblem = 'manifest-owner-ambiguous';
        break;
      }
      const targets = [...new Set(sources.map((source) => resolveIdentity(source, view)).filter(Boolean))];
      if (targets.length !== 1) {
        manifestProblem = targets.length > 1 ? 'manifest-owner-conflict' : 'manifest-owner-ambiguous';
        break;
      }
      manifestCandidates.push({ to: targets[0], evidenceRef: manifestRef(matches[0]) });
    }
    if (manifestProblem) {
      skip(node, manifestProblem, true);
      continue;
    }
    if (manifestMatched) {
      const targets = new Set(manifestCandidates.map((candidate) => candidate.to));
      if (manifestCandidates.length === 0 || targets.size !== 1) {
        skip(node, 'manifest-owner-conflict', true);
        continue;
      }
      update(node, manifestCandidates[0].to, manifestCandidates[0].evidenceRef, 'manifest-source-instance', 'high');
      continue;
    }

    const gitCandidates = [];
    let gitProblem = null;
    for (const evidence of gitItemsForNode(gitEvidence, node)) {
      if (!isPlainObject(evidence) || !text(evidence.head) || !isPlainObject(evidence.show) || evidence.show.ok !== true || !SHA256_RE.test(text(evidence.show.sha256))) {
        continue;
      }
      const showHash = text(evidence.show.sha256).toLowerCase();
      if (artifacts.some((artifact) => artifact.sha256 && artifact.sha256 !== showHash)) {
        gitProblem = 'hash-conflict';
        break;
      }
      const latest = latestGitLog(evidence)[0];
      const author = latest && text(latest.author || latest.authorName || latest.name);
      const target = author ? resolveIdentity(author, view) : null;
      if (!target) {
        gitProblem = 'git-owner-unknown';
        continue;
      }
      gitCandidates.push({ to: target, evidenceRef: gitRef(evidence) });
    }
    if (gitProblem === 'hash-conflict') {
      skip(node, gitProblem, true);
      continue;
    }
    const gitTargets = new Set(gitCandidates.map((candidate) => candidate.to));
    if (gitCandidates.length && gitTargets.size === 1) {
      update(node, gitCandidates[0].to, gitCandidates[0].evidenceRef, 'git-author', 'medium');
      continue;
    }
    if (gitCandidates.length && gitTargets.size > 1) {
      skip(node, 'git-owner-conflict', true);
      continue;
    }
    skip(node, gitProblem || 'no-ownership-evidence', true);
  }

  const skippedReason = new Map(skipped.map((item) => [item.id, item.reason]));
  const children = new Map();
  const nodeById = new Map(nodes.filter((node) => node && typeof node.id === 'string').map((node) => [node.id, node]));
  for (const node of nodeById.values()) {
    if (!node.parentId) continue;
    if (!children.has(node.parentId)) children.set(node.parentId, []);
    children.get(node.parentId).push(node);
  }
  const ownerByNode = new Map(updates.map((item) => [item.id, item.to]));
  const depthOf = (node) => {
    let depth = 0;
    let current = node;
    const seen = new Set();
    while (current && current.parentId && !seen.has(current.id)) {
      seen.add(current.id);
      depth += 1;
      current = nodeById.get(current.parentId) || null;
    }
    return depth;
  };
  const ancestors = nodes
    .filter((node) => node && ['project', 'iteration'].includes(node.type) && skippedReason.get(node.id) === 'no-ownership-evidence')
    .sort((a, b) => depthOf(b) - depthOf(a));
  for (const node of ancestors) {
    const owners = new Set();
    let count = 0;
    const stack = [...(children.get(node.id) || [])];
    while (stack.length) {
      const child = stack.pop();
      if (ownerByNode.has(child.id)) {
        owners.add(ownerByNode.get(child.id));
        count += 1;
      }
      for (const next of children.get(child.id) || []) stack.push(next);
    }
    if (owners.size === 1 && count > 0) {
      const to = [...owners][0];
      update(node, to, `tree://${encodeURIComponent(node.id)}/descendants?owner=${encodeURIComponent(to)}&count=${count}`, 'unanimous-descendants', 'medium');
      ownerByNode.set(node.id, to);
    }
  }

  return {
    updates,
    skipped,
    orphans,
    summary: {
      total: nodes.length,
      considered: nodes.filter((node) => node && ENTRY_TYPES.has(node.type)).length,
      updates: updates.length,
      skipped: skipped.length,
      orphans: orphans.length,
      byReason: countReasons(skipped.map((item) => item.reason)),
      byConfidence: countReasons(updates.map((item) => item.confidence)),
      registryInstances: view.canonical.size,
      registryAliases: [...view.aliases.values()].filter(Boolean).length,
      manifestRecords: records.length,
    },
  };
}

export default resolveOwnership;
