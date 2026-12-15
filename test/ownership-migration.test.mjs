import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveOwnership } from '#core/ownership-resolver.mjs';
import { migrateOwnership } from '#core/tree-store.mjs';
import { runOwnershipMigration } from '../tools/migrate-ownership.mjs';
import { createSession, TOOLS } from '#protocol/mcp-core.mjs';
import { decideApproval } from '#protocol/action-tier.mjs';
import { buildTree, writeTree } from '#core/tree.mjs';
import { removeTempDir } from './helpers/temp-dir.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TASK_ID = 'p:ownership/i:round/e:task';
const ENTRY_KEYS = ['id', 'parentId', 'type', 'title', 'status', 'assignee', 'createdBy', 'creatorSessionId', 'owner', 'evidenceRef', 'at', 'artifacts', 'action', 'provenance'];
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function git(cwd, args) {
  return spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
}

function commitCount(repo) {
  const result = git(repo, ['rev-list', '--count', 'HEAD']);
  assert.equal(result.status, 0, result.stderr);
  return Number(result.stdout.trim());
}

function readTree(treeHome) {
  return JSON.parse(fs.readFileSync(path.join(treeHome, 'tree.json'), 'utf8'));
}

function readEntries(treeHome) {
  return fs.readFileSync(path.join(treeHome, 'entries.jsonl'), 'utf8');
}

function makeFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ownership-migration-'));
  const home = path.join(root, 'home');
  const treeHome = path.join(home, 'project-tree');
  const contentRepo = path.join(root, 'content-repo');
  const registryPath = path.join(home, 'registry.json');
  const registryMd = path.join(root, 'registry.md');
  const sourcePath = path.join(root, 'sources', 'a.txt');
  const targetRel = 'instances/local-win/agent-link/a.txt';
  const targetPath = path.join(contentRepo, ...targetRel.split('/'));
  const handoverDir = path.join(root, 'handover');
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.mkdirSync(treeHome, { recursive: true });
  fs.mkdirSync(path.join(contentRepo, 'manifest'), { recursive: true });
  fs.mkdirSync(handoverDir, { recursive: true });
  fs.writeFileSync(sourcePath, 'alpha\n');
  fs.copyFileSync(sourcePath, targetPath);
  fs.writeFileSync(registryMd, '# ownership fixture\n');

  const registry = {
    instances: {
      'win-main': { displayName: 'WIN-MAIN', source: 'mcp-register', reportedAt: '2026-11-30T00:00:00Z' },
      'win-sec': { displayName: 'WIN-SEC', source: 'mcp-register', reportedAt: '2026-11-30T00:00:00Z' },
      workbuddy: { displayName: 'workbuddy', source: 'mcp-register', reportedAt: '2026-11-30T00:00:00Z' },
    },
    aliases: { 'agent-link-p1-main': 'win-main' },
    members: [{ memberId: 'agent-link-p1-main', instance: 'win-main' }],
    legacyAliases: ['agent-link-p1-main'],
  };
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');

  assert.equal(git(contentRepo, ['init']).status, 0);
  assert.equal(git(contentRepo, ['add', '-A']).status, 0);
  assert.equal(git(contentRepo, ['-c', 'user.name=win-main', '-c', 'user.email=win-main@example.test', 'commit', '-m', 'fixture content']).status, 0);

  const artifactPath = options.artifact === 'target' ? targetPath : sourcePath;
  const owner = Object.prototype.hasOwnProperty.call(options, 'owner') ? options.owner : null;
  const now = '2026-11-30T00:00:00.000Z';
  const entries = [
    {
      id: 'p:ownership', parentId: 'root', type: 'project', title: '归属项目', status: null,
      assignee: null, createdBy: 'original-creator', at: now, artifacts: [], action: 'add',
      provenance: { source: 'fixture', who: 'original-creator', text: '建项目' },
    },
    {
      id: 'p:ownership/i:round', parentId: 'p:ownership', type: 'iteration', title: '测试轮次', status: null,
      assignee: null, createdBy: 'original-creator', at: now, artifacts: [], action: 'add',
      provenance: { source: 'fixture', who: 'original-creator', text: '建轮次' },
    },
    {
      id: TASK_ID, parentId: 'p:ownership/i:round', type: 'task', title: '待迁移任务', status: 'done',
      assignee: 'legacy-assignee', createdBy: 'original-creator', owner, evidenceRef: 'evidence://old',
      at: now, artifacts: [artifactPath], action: 'add', project: '归属项目', iteration: '测试轮次',
      provenance: { source: 'fixture', who: 'original-creator', text: '原始说明' },
      delivery: { at: now, by: 'original-creator', artifact: artifactPath, note: '已交付' },
      acceptance: { status: 'accepted', at: now, by: 'human:reviewer', evidence: { kind: 'human' }, note: '已验收' },
    },
  ];
  fs.writeFileSync(path.join(treeHome, 'entries.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');

  const env = {
    AGENT_LINK_HOME: home,
    AGENT_LINK_TREE_HOME: treeHome,
    AGENT_LINK_REPO: contentRepo,
    AGENT_LINK_REGISTRY_MD: registryMd,
  };
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeTempDir(root);
  });

  const content = fs.readFileSync(targetPath);
  const manifestRecord = {
    source_instance: options.sourceInstance || 'win-main',
    source_path: sourcePath,
    target_path: targetRel,
    verified_bytes: content.length,
    verified_sha256: options.manifestHash || sha256(content),
  };
  const manifestPath = path.join(contentRepo, 'manifest', 'imported-fixture.jsonl');
  if (options.includeManifest !== false) fs.writeFileSync(manifestPath, JSON.stringify(manifestRecord) + '\n');

  return {
    root, home, treeHome, contentRepo, registryPath, registryMd, sourcePath, targetPath, targetRel,
    handoverDir, manifestPath, manifestRecord, registry, artifactPath,
    async baseline() {
      const built = await buildTree({ registryMd, repo: contentRepo, treeHomeDir: treeHome, entriesHome: treeHome, withGit: false });
      const written = await writeTree(built.tree, { home: treeHome, commit: true, message: 'fixture baseline' });
      assert.equal(written.ok, true, JSON.stringify(written));
      return built.tree;
    },
  };
}

function taskNode(tree) {
  return tree.nodes.find((node) => node.id === TASK_ID);
}

test('resolver：manifest 精确路径 + verified_sha256 产生高置信迁移', async (t) => {
  const fixture = await makeFixture(t);
  const tree = await fixture.baseline();
  const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [fixture.manifestRecord], contentRepo: fixture.contentRepo, nodeIds: [TASK_ID] });
  assert.equal(result.updates.length, 1);
  assert.deepEqual(result.updates[0], {
    id: TASK_ID,
    from: null,
    to: 'win-main',
    evidenceRef: result.updates[0].evidenceRef,
    reason: 'manifest-source-instance',
    confidence: 'high',
  });
  assert.match(result.updates[0].evidenceRef, /^manifest:\/\//);
  assert.equal(result.summary.updates, 1);
});

test('resolver：registry alias 合并到 canonical owner', async (t) => {
  const fixture = await makeFixture(t, { owner: 'agent-link-p1-main', includeManifest: false });
  const tree = await fixture.baseline();
  const registry = {
    instances: {
      ...fixture.registry.instances,
      'agent-link-p1-main': { aliasOf: 'win-main', source: 'legacy' },
    },
  };
  const result = resolveOwnership({ tree, registry, manifestRecords: [], nodeIds: [TASK_ID] });
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].from, 'agent-link-p1-main');
  assert.equal(result.updates[0].to, 'win-main');
  assert.equal(result.updates[0].reason, 'registry-alias');
});

test('resolver：已登记 source_instance owner 粘性，不被 manifest 改走', async (t) => {
  const fixture = await makeFixture(t, { owner: 'win-main', sourceInstance: 'win-sec' });
  const tree = await fixture.baseline();
  const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [fixture.manifestRecord], nodeIds: [TASK_ID] });
  assert.equal(result.updates.length, 0);
  assert.deepEqual(result.skipped.filter((row) => row.id === TASK_ID), [{ id: TASK_ID, reason: 'owner-sticky' }]);
});

test('resolver：直接 assignee/createdBy/verifier 身份可高置信定性', async (t) => {
  const fixture = await makeFixture(t, { includeManifest: false });
  const tree = await fixture.baseline();
  taskNode(tree).assignee = 'win-sec';
  const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [] });
  const task = result.updates.find((row) => row.id === TASK_ID);
  assert.equal(task.to, 'win-sec');
  assert.equal(task.reason, 'direct-assignee');
  assert.equal(task.confidence, 'high');
  assert.match(task.evidenceRef, /^tree:\/\//);
});

test('resolver：后代归属一致才上推项目/轮次，混合则不猜', async (t) => {
  const fixture = await makeFixture(t, { includeManifest: false });
  const tree = await fixture.baseline();
  taskNode(tree).assignee = 'win-sec';
  const unanimous = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [] });
  for (const id of [TASK_ID, 'p:ownership/i:round', 'p:ownership']) {
    assert.equal(unanimous.updates.find((row) => row.id === id)?.to, 'win-sec', id);
  }
  assert.equal(unanimous.updates.find((row) => row.id === 'p:ownership').reason, 'unanimous-descendants');

  tree.nodes.push({
    id: 'p:ownership/i:round/e:other', parentId: 'p:ownership/i:round', type: 'task', title: '另一实例任务',
    assignee: 'win-main', createdBy: 'original-creator', owner: null, artifacts: [],
    provenance: { source: 'fixture', who: 'original-creator', text: '混合归属' },
  });
  const mixed = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [] });
  assert.equal(mixed.updates.some((row) => row.id === 'p:ownership' || row.id === 'p:ownership/i:round'), false);
});

test('resolver：unknown/shared/local-win 不猜并进 orphan', async (t) => {
  for (const owner of ['unknown', 'shared', 'local-win']) {
    const fixture = await makeFixture(t, { owner });
    const tree = await fixture.baseline();
    const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [fixture.manifestRecord], nodeIds: [TASK_ID] });
    assert.equal(result.updates.length, 0, owner);
    assert.equal(result.skipped.find((row) => row.id === TASK_ID).reason, 'owner-ambiguous');
    assert.equal(result.orphans.find((row) => row.id === TASK_ID).owner, owner);
  }
  const fixture = await makeFixture(t, { sourceInstance: 'shared' });
  const tree = await fixture.baseline();
  const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [fixture.manifestRecord], nodeIds: [TASK_ID] });
  assert.equal(result.updates.length, 0);
  assert.equal(result.skipped.find((row) => row.id === TASK_ID).reason, 'manifest-owner-ambiguous');
  assert.equal(result.orphans.filter((row) => row.id === TASK_ID).length, 1);
});

test('resolver：manifest 哈希冲突拒绝，不降级到 Git', async (t) => {
  const fixture = await makeFixture(t, { manifestHash: sha256('different\n') });
  const tree = await fixture.baseline();
  const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [fixture.manifestRecord], nodeIds: [TASK_ID] });
  assert.equal(result.updates.length, 0);
  assert.equal(result.skipped.find((row) => row.id === TASK_ID).reason, 'hash-conflict');
  assert.equal(result.orphans.find((row) => row.id === TASK_ID).reason, 'hash-conflict');
});

test('resolver：Git HEAD/log/show 可作为中置信兜底', async (t) => {
  const fixture = await makeFixture(t, { artifact: 'target', includeManifest: false });
  const tree = await fixture.baseline();
  const head = git(fixture.contentRepo, ['rev-parse', 'HEAD']).stdout.trim();
  const evidence = {
    [TASK_ID]: {
      repo: fixture.contentRepo,
      path: fixture.targetRel,
      head,
      log: [{ commit: head, author: 'win-main', email: 'win-main@example.test', subject: 'fixture content' }],
      show: { ok: true, bytes: fs.statSync(fixture.targetPath).size, sha256: sha256(fs.readFileSync(fixture.targetPath)) },
    },
  };
  const result = resolveOwnership({ tree, registry: fixture.registry, manifestRecords: [], gitEvidence: evidence, nodeIds: [TASK_ID] });
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].to, 'win-main');
  assert.equal(result.updates[0].reason, 'git-author');
  assert.equal(result.updates[0].confidence, 'medium');
});

test('migrateOwnership：历史不变、仅 owner/evidenceRef 业务变化、一次 commit、seq/rev 推进', async (t) => {
  const fixture = await makeFixture(t);
  const beforeTree = await fixture.baseline();
  const beforeNode = taskNode(beforeTree);
  const beforeEntries = readEntries(fixture.treeHome);
  const beforeCommits = commitCount(fixture.treeHome);
  assert.equal(beforeTree.seq, 1);
  assert.equal(beforeTree.rev, 1);

  const result = await migrateOwnership({
    updates: [{ id: TASK_ID, to: 'win-main', evidenceRef: 'manifest://fixture/a.txt', from: null, reason: 'manifest-source-instance', confidence: 'high' }],
    who: 'migrator',
    note: '迁移测试',
  });
  assert.equal(result.ok, true, JSON.stringify(result.error || result.treeError || {}));
  assert.equal(result.appended.length, 1);
  assert.equal(result.results[0].status, 'appended');
  assert.equal(result.tree.commit.ok, true);
  assert.ok(result.tree.seq > beforeTree.seq);
  assert.ok(result.tree.rev > beforeTree.rev);
  assert.equal(commitCount(fixture.treeHome), beforeCommits + 1);

  const afterEntries = readEntries(fixture.treeHome);
  assert.ok(afterEntries.startsWith(beforeEntries), 'entries 历史逐字节不变');
  const lines = afterEntries.trim().split(/\r?\n/);
  assert.equal(lines.length, beforeEntries.trim().split(/\r?\n/).length + 1);
  const update = JSON.parse(lines.at(-1));
  assert.deepEqual(Object.keys(update).sort(), [...ENTRY_KEYS].sort());
  assert.equal(update.action, 'update');
  assert.equal(update.owner, 'win-main');
  assert.equal(update.evidenceRef, 'manifest://fixture/a.txt');
  for (const key of ['id', 'parentId', 'type', 'title', 'status', 'assignee', 'createdBy', 'provenance']) {
    assert.deepEqual(update[key], beforeNode[key], `${key} 必须保持原值`);
  }
  assert.deepEqual(update.artifacts, beforeNode.artifacts.map((artifact) => artifact.path), 'artifacts 路径必须保持原值');
  assert.equal('delivery' in update, false);
  assert.equal('acceptance' in update, false);

  const afterNode = taskNode(readTree(fixture.treeHome));
  for (const key of ['id', 'parentId', 'type', 'title', 'status', 'assignee', 'createdBy', 'artifacts', 'delivery', 'acceptance']) {
    assert.deepEqual(afterNode[key], beforeNode[key], `${key} 业务事实必须保持原值`);
  }
  for (const key of ['source', 'line', 'text', 'who', 'entryId']) {
    assert.deepEqual(afterNode.provenance[key], beforeNode.provenance[key], `provenance.${key} 必须保持原值`);
  }
  assert.equal('ownershipMigration' in afterNode.provenance, false, '不得向 provenance 注入迁移字段');
  assert.equal(afterNode.owner, 'win-main');
  assert.equal(afterNode.evidenceRef, 'manifest://fixture/a.txt');
  assert.equal(afterNode.history.length, beforeNode.history.length + 1, '只追加一条迁移事件');
});

test('migrateOwnership：重复 id 去重，只追加一条', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const before = readEntries(fixture.treeHome);
  const update = { id: TASK_ID, owner: 'win-main', evidenceRef: 'manifest://dedupe', from: null };
  const result = await migrateOwnership({ updates: [update, { ...update }], who: 'migrator' });
  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(result.appended.length, 1);
  assert.deepEqual(result.results.map((row) => row.status), ['duplicate', 'appended']);
  assert.equal(readEntries(fixture.treeHome).trim().split(/\r?\n/).length, before.trim().split(/\r?\n/).length + 1);
});

test('migrateOwnership：坏 owner 拒绝且零写入、零新 commit', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const before = readEntries(fixture.treeHome);
  const commits = commitCount(fixture.treeHome);
  const result = await migrateOwnership({ updates: [{ id: TASK_ID, to: 'not-registered', evidenceRef: 'manifest://bad' }], who: 'migrator' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_INPUT');
  assert.equal(result.error.details[0].code, 'OWNER_NOT_REGISTERED');
  assert.equal(readEntries(fixture.treeHome), before);
  assert.equal(commitCount(fixture.treeHome), commits);
});

test('CLI：默认 dry-run 不写树；显式 --apply 才迁移并追加证据', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const before = readEntries(fixture.treeHome);
  const beforeTreeJson = fs.readFileSync(path.join(fixture.treeHome, 'tree.json'), 'utf8');
  const commits = commitCount(fixture.treeHome);
  const baseArgs = [
    path.join(HERE, 'tools', 'migrate-ownership.mjs'),
    '--tree-home', fixture.treeHome,
    '--content-repo', fixture.contentRepo,
    '--registry', fixture.registryPath,
    '--handover-dir', fixture.handoverDir,
    '--node-id', TASK_ID,
  ];
  const env = { ...process.env, AGENT_LINK_HOME: fixture.home, AGENT_LINK_TREE_HOME: fixture.treeHome };
  const dry = spawnSync(process.execPath, baseArgs, { env, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(dry.status, 0, dry.stderr);
  const dryReport = JSON.parse(dry.stdout);
  assert.equal(dryReport.mode, 'dry-run');
  assert.equal(dryReport.apply, false);
  assert.match(dryReport.dryRunId, /^dry_/);
  assert.equal(dryReport.resolution.updates.length, 1);
  assert.equal(readEntries(fixture.treeHome), before);
  assert.equal(fs.readFileSync(path.join(fixture.treeHome, 'tree.json'), 'utf8'), beforeTreeJson);
  assert.equal(commitCount(fixture.treeHome), commits);
  const evidencePath = path.join(fixture.handoverDir, 'ownership-migration-evidence.jsonl');
  assert.equal(fs.readFileSync(evidencePath, 'utf8').trim().split(/\r?\n/).length, 1);

  const applied = spawnSync(process.execPath, [...baseArgs, '--apply', '--confirm', 'true', '--dry-run-id', dryReport.dryRunId, '--who', 'win-main'], { env, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(applied.status, 0, applied.stderr);
  const applyReport = JSON.parse(applied.stdout);
  assert.equal(applyReport.mode, 'apply');
  assert.equal(applyReport.applyResult.ok, true);
  assert.equal(applyReport.applyResult.appended.length, 1);
  assert.ok(readEntries(fixture.treeHome).startsWith(before));
  assert.equal(commitCount(fixture.treeHome), commits + 1);
  assert.equal(fs.readFileSync(evidencePath, 'utf8').trim().split(/\r?\n/).length, 2);
});

function runLink(fixture, args, env = {}) {
  return spawnSync(process.execPath, [path.join(HERE, 'link.mjs'), 'ownership', ...args], {
    env: { ...process.env, AGENT_LINK_HOME: fixture.home, AGENT_LINK_TREE_HOME: fixture.treeHome, AGENT_LINK_INSTANCE_NAME: '', ...env },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000,
  });
}

function linkOwnershipArgs(fixture, extra = []) {
  return ['plan', '--content-repo', fixture.contentRepo, '--handover-dir', fixture.handoverDir, '--by', 'win-main', ...extra];
}

function payload(result) {
  return JSON.parse(result.stdout);
}

test('CLI 接线：plan 注册身份成功、dryRunId 稳定、零写 entries/tree；匿名拒绝', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const beforeEntries = readEntries(fixture.treeHome);
  const beforeTree = fs.readFileSync(path.join(fixture.treeHome, 'tree.json'), 'utf8');
  const first = payload(runLink(fixture, linkOwnershipArgs(fixture)));
  assert.equal(first.ok, true, JSON.stringify(first.error || {}));
  assert.equal(first.tier, 0);
  assert.equal(first.mode, 'dry-run');
  assert.match(first.dryRunId, /^dry_/);
  const second = payload(runLink(fixture, linkOwnershipArgs(fixture)));
  assert.equal(second.ok, true, JSON.stringify(second.error || {}));
  assert.equal(second.dryRunId, first.dryRunId, '相同树与候选应生成稳定 dryRunId');
  assert.equal(readEntries(fixture.treeHome), beforeEntries);
  assert.equal(fs.readFileSync(path.join(fixture.treeHome, 'tree.json'), 'utf8'), beforeTree);

  const anonymous = payload(runLink(fixture, ['plan', '--content-repo', fixture.contentRepo, '--handover-dir', fixture.handoverDir]));
  assert.equal(anonymous.ok, false);
  assert.equal(anonymous.error.code, 'IDENTITY_REQUIRED', JSON.stringify(anonymous));
  assert.equal(readEntries(fixture.treeHome), beforeEntries);
});

test('CLI 接线：apply 缺身份/缺 confirm/缺 dry-run-id 预检拒绝；坏证据过 L5 后拒绝', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const before = readEntries(fixture.treeHome);
  const common = ['apply', '--content-repo', fixture.contentRepo, '--handover-dir', fixture.handoverDir, '--apply'];

  const noIdentity = payload(runLink(fixture, [...common, '--confirm', 'true', '--dry-run-id', 'dry_nope']));
  assert.equal(noIdentity.ok, false);
  assert.equal(noIdentity.error.code, 'IDENTITY_REQUIRED');

  const noConfirm = payload(runLink(fixture, [...common, '--by', 'win-main', '--dry-run-id', 'dry_nope']));
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.error.code, 'BAD_INPUT');
  assert.match(noConfirm.error.message, /--confirm true/);

  const noDryRunId = payload(runLink(fixture, [...common, '--by', 'win-main', '--confirm', 'true']));
  assert.equal(noDryRunId.ok, false);
  assert.equal(noDryRunId.error.code, 'BAD_INPUT');
  assert.match(noDryRunId.error.message, /--dry-run-id/);

  const applyArgs = [...common, '--by', 'win-main', '--confirm', 'true', '--dry-run-id', 'dry_nope'];
  const pending = payload(runLink(fixture, applyArgs));
  assert.equal(pending.ok, false);
  assert.equal(pending.error.code, 'NEEDS_APPROVAL');
  assert.equal(pending.tier, 5);
  assert.equal(readEntries(fixture.treeHome), before);
  const approved = await decideApproval({ approvalId: pending.error.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const badEvidence = payload(runLink(fixture, [...applyArgs, '--approval', pending.error.approvalId]));
  assert.equal(badEvidence.ok, false);
  assert.equal(badEvidence.error.code, 'DRY_RUN_EVIDENCE_NOT_FOUND');
  assert.equal(readEntries(fixture.treeHome), before);
});

test('MCP 接线：工具数 41、schema 无 who；匿名 plan/apply 拒绝', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  // 有意的摩擦：新增或删除 MCP 工具必须同步这个数字，逼调用方确认工具面变了。
  // 41 = 38 + link_project_claim（项目级占用闸，2026-12-11）+ link_closeout / link_closeout_list（工作收尾，+2，2026-12-11）。
  assert.equal(TOOLS.length, 41);
  for (const name of ['link_ownership_plan', 'link_ownership_apply']) {
    const tool = TOOLS.find((row) => row.name === name);
    assert.ok(tool, name);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'who'), false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'by'), false);
  }
  const session = createSession({ configSnippet: { type: 'stdio' } });
  const plan = JSON.parse((await session.callTool('link_ownership_plan', { contentRepo: fixture.contentRepo, handoverDir: fixture.handoverDir })).content[0].text);
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, 'IDENTITY_REQUIRED');
  const apply = JSON.parse((await session.callTool('link_ownership_apply', { contentRepo: fixture.contentRepo, handoverDir: fixture.handoverDir, confirm: true, dryRunId: 'dry_nope' })).content[0].text);
  assert.equal(apply.ok, false);
  assert.equal(apply.error.code, 'IDENTITY_REQUIRED');
});

test('MCP 接线：注册身份 plan 成功；apply 过 L5 审批并验证 dry-run 证据', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const before = readEntries(fixture.treeHome);
  const session = createSession({ configSnippet: { type: 'stdio' } });
  const registered = JSON.parse((await session.callTool('link_register', { name: 'win-main', sessionId: 's4-mcp-session' })).content[0].text);
  assert.equal(registered.ok, true, JSON.stringify(registered));

  const plan = JSON.parse((await session.callTool('link_ownership_plan', {
    contentRepo: fixture.contentRepo,
    handoverDir: fixture.handoverDir,
    manifestPaths: [fixture.manifestPath],
    nodeIds: [TASK_ID],
    note: 'S4 MCP plan',
  })).content[0].text);
  assert.equal(plan.ok, true, JSON.stringify(plan.error || {}));
  assert.equal(plan.tier, 0);
  assert.match(plan.dryRunId, /^dry_/);
  assert.equal(readEntries(fixture.treeHome), before);

  const args = { contentRepo: fixture.contentRepo, handoverDir: fixture.handoverDir, confirm: true, dryRunId: plan.dryRunId };
  const pending = JSON.parse((await session.callTool('link_ownership_apply', args)).content[0].text);
  assert.equal(pending.ok, false);
  assert.equal(pending.error.code, 'NEEDS_APPROVAL');
  assert.equal(pending.tier, 5);
  assert.equal(readEntries(fixture.treeHome), before);
  const approved = await decideApproval({ approvalId: pending.error.approvalId, decision: 'approve', by: 'human:test' });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const applied = JSON.parse((await session.callTool('link_ownership_apply', { ...args, approvalId: pending.error.approvalId })).content[0].text);
  assert.equal(applied.ok, true, JSON.stringify(applied.error || {}));
  assert.equal(applied.tier, 5);
  assert.equal(applied.applyResult.appended.length, 1);
  assert.ok(readEntries(fixture.treeHome).startsWith(before));
  const evidence = fs.readFileSync(path.join(fixture.handoverDir, 'ownership-migration-evidence.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(evidence.filter((row) => row.report.mode === 'dry-run').length, 1);
  assert.equal(evidence.filter((row) => row.report.mode === 'apply').length, 1);
});

test('证据绑定：树 seq/rev 变化拒绝旧 dry-run，且不隐式补做 plan', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const options = {
    treeHome: fixture.treeHome,
    contentRepo: fixture.contentRepo,
    registryPath: fixture.registryPath,
    handoverDir: fixture.handoverDir,
    manifestPaths: [fixture.manifestPath],
    nodeIds: [TASK_ID],
    who: 'win-main',
  };
  const plan = await runOwnershipMigration(options);
  assert.equal(plan.ok, true, JSON.stringify(plan.error || {}));
  const migrated = await migrateOwnership({ updates: plan.resolution.updates, who: 'win-main', home: fixture.treeHome });
  assert.equal(migrated.ok, true, JSON.stringify(migrated.error || {}));
  const beforeRejectedApply = readEntries(fixture.treeHome);
  const rejected = await runOwnershipMigration({ ...options, apply: true, confirm: true, dryRunId: plan.dryRunId });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'DRY_RUN_EVIDENCE_STALE');
  assert.equal(readEntries(fixture.treeHome), beforeRejectedApply);
  const records = fs.readFileSync(path.join(fixture.handoverDir, 'ownership-migration-evidence.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(records.filter((row) => row.report.mode === 'dry-run').length, 1, 'apply 不得补写 dry-run 证据');
});

test('证据绑定：树未变但 manifest 候选变化时拒绝旧 dry-run', async (t) => {
  const fixture = await makeFixture(t);
  await fixture.baseline();
  const options = {
    treeHome: fixture.treeHome,
    contentRepo: fixture.contentRepo,
    registryPath: fixture.registryPath,
    handoverDir: fixture.handoverDir,
    manifestPaths: [fixture.manifestPath],
    nodeIds: [TASK_ID],
    who: 'win-main',
  };
  const plan = await runOwnershipMigration(options);
  assert.equal(plan.ok, true, JSON.stringify(plan.error || {}));
  const beforeTree = fs.readFileSync(path.join(fixture.treeHome, 'tree.json'), 'utf8');
  fs.writeFileSync(fixture.manifestPath, JSON.stringify({ ...fixture.manifestRecord, source_instance: 'win-sec' }) + '\n');
  const rejected = await runOwnershipMigration({ ...options, apply: true, confirm: true, dryRunId: plan.dryRunId });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'DRY_RUN_CANDIDATE_CHANGED');
  assert.equal(fs.readFileSync(path.join(fixture.treeHome, 'tree.json'), 'utf8'), beforeTree);
});
