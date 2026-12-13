import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planQuarantine, applyQuarantine, restoreQuarantine } from '#tree/tree-quarantine.mjs';
import { decideApproval } from '#protocol/action-tier.mjs';
import { removeTempDir } from './helpers/temp-dir.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'tree-quarantine-files.mjs');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function approveCli(f, approvalId) {
  const result = spawnSync(process.execPath, [CLI, 'approve', '--tree-home', f.treeHome, '--agent-home', f.home, '--approval', approvalId, '--by', 'test'], { env: f.env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-quarantine-'));
  t.after(() => removeTempDir(root));
  const home = path.join(root, 'home');
  const treeHome = path.join(home, 'project-tree');
  const material = path.join(root, 'material');
  const scratch = path.join(root, 'scratch');
  const nestedScratch = path.join(material, 'scratch');
  const repo = path.join(root, 'repo');
  const registryMd = path.join(root, 'registry.md');
  const rootsConfig = path.join(root, 'agent-roots.json');
  const materialFile = path.join(material, 'nested', 'orphan.txt');
  const scratchFile = path.join(scratch, 'orphan.txt');
  const nestedScratchFile = path.join(nestedScratch, 'orphan.txt');
  const repoFile = path.join(repo, 'orphan.txt');
  const treeFile = path.join(treeHome, 'orphan.txt');
  for (const dir of [treeHome, path.dirname(materialFile), scratch, nestedScratch, repo]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(materialFile, 'material payload\n');
  fs.writeFileSync(scratchFile, 'scratch payload\n');
  fs.writeFileSync(nestedScratchFile, 'nested scratch payload\n');
  fs.writeFileSync(repoFile, 'repo payload\n');
  fs.writeFileSync(treeFile, 'tree payload\n');
  fs.writeFileSync(registryMd, '# quarantine fixture\n');
  fs.writeFileSync(rootsConfig, JSON.stringify({
    version: 1,
    roots: [
      { id: 'material', policy: 'material', path: material },
      { id: 'scratch', policy: 'scratch', path: scratch },
      { id: 'nested-scratch', policy: 'scratch', path: nestedScratch },
      { id: 'repo', policy: 'material', path: repo },
    ],
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({
    instances: { 'win-main': { displayName: 'WIN-MAIN', source: 'mcp-register', reportedAt: '2026-12-07T00:00:00Z' } },
  }, null, 2) + '\n');
  const entry = {
    id: 'p:q/i:r/e:orphan', parentId: 'missing-parent', type: 'task', title: 'orphan',
    status: 'done', assignee: null, createdBy: 'fixture', at: '2026-12-07T00:00:00.000Z',
    artifacts: [materialFile, scratchFile, nestedScratchFile, repoFile, treeFile], action: 'add',
    provenance: { source: 'fixture', who: 'fixture', text: 'orphan fixture' },
  };
  fs.writeFileSync(path.join(treeHome, 'entries.jsonl'), JSON.stringify(entry) + '\n');
  const env = { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHome };
  const ctx = { treeHomeDir: treeHome, registryMd, repo, rootsConfig, env };
  return { root, home, treeHome, material, scratch, nestedScratch, repo, materialFile, scratchFile, nestedScratchFile, repoFile, treeFile, env, ctx, entries: fs.readFileSync(path.join(treeHome, 'entries.jsonl'), 'utf8') };
}

async function approvedApply(f, approvalId) {
  return applyQuarantine({
    ...f.ctx,
    planPath: f.planPath,
    candidateIds: [f.candidateId],
    who: 'win-main',
    approvalId,
    confirm: true,
  });
}

async function approvedRestore(f, opDir, approvalId) {
  return restoreQuarantine({ ...f.ctx, opPath: opDir, who: 'win-main', approvalId, confirm: true });
}

test('plan 只读且只列 material 普通文件，排除 scratch/代码仓/TREE_HOME', async (t) => {
  const f = fixture(t);
  const out = path.join(f.root, 'plans', 'plan.json');
  const result = await planQuarantine({ ...f.ctx, out });
  assert.equal(result.ok, true, JSON.stringify(result));
  const plan = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(result.candidateCount, 1, JSON.stringify(plan));
  assert.equal(plan.candidates[0].sourcePath, f.materialFile);
  assert.equal(plan.candidates[0].rootId, 'material');
  assert.equal(plan.candidates[0].sha256, sha256('material payload\n'));
  assert.ok(plan.skipped.some((s) => s.path === f.scratchFile && s.reason === 'ROOT_NOT_MATERIAL'));
  assert.ok(plan.skipped.some((s) => s.path === f.nestedScratchFile && s.reason === 'ROOT_NOT_MATERIAL'));
  assert.ok(plan.skipped.some((s) => s.path === f.repoFile && s.reason === 'PROTECTED_PATH'));
  assert.ok(plan.skipped.some((s) => s.path === f.treeFile && s.reason === 'PROTECTED_PATH'));
  assert.equal(fs.readFileSync(f.materialFile, 'utf8'), 'material payload\n');
  assert.equal(fs.readFileSync(path.join(f.treeHome, 'entries.jsonl'), 'utf8'), f.entries);
  assert.equal(fs.existsSync(path.join(f.treeHome, 'quarantine')), false);
});

test('plan 拒绝把清单写进 TREE_HOME 或代码仓', async (t) => {
  const f = fixture(t);
  for (const out of [path.join(f.treeHome, 'plan.json'), path.join(f.repo, 'plan.json')]) {
    const result = await planQuarantine({ ...f.ctx, out });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'PROTECTED_PATH');
    assert.equal(fs.existsSync(out), false);
  }
});

test('apply 需真实身份与逐项审批，restore 可完整回滚且不改历史', async (t) => {
  const f = fixture(t);
  const out = path.join(f.root, 'plans', 'plan.json');
  const planned = await planQuarantine({ ...f.ctx, out });
  assert.equal(planned.ok, true);
  const plan = JSON.parse(fs.readFileSync(out, 'utf8'));
  f.planPath = out;
  f.candidateId = plan.candidates[0].candidateId;

  const anonymous = await applyQuarantine({ ...f.ctx, planPath: out, candidateIds: [f.candidateId], who: 'anonymous', confirm: true });
  assert.equal(anonymous.ok, false);
  assert.equal(anonymous.error.code, 'IDENTITY_REQUIRED', JSON.stringify(anonymous));
  assert.equal(fs.existsSync(f.materialFile), true);

  const pending = await approvedApply(f, null);
  assert.equal(pending.ok, false);
  assert.equal(pending.error.code, 'NEEDS_APPROVAL');
  assert.equal(fs.existsSync(f.materialFile), true);
  assert.equal(fs.existsSync(path.join(f.treeHome, 'quarantine', 'operations')), false);

  const applyApproval = approveCli(f, pending.approvalId);
  assert.equal(applyApproval.ok, true, JSON.stringify(applyApproval));
  const moved = await approvedApply(f, pending.approvalId);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(path.dirname(moved.audit.path), f.treeHome);
  assert.equal(fs.existsSync(path.join(f.treeHome, 'approvals.json')), true);
  assert.equal(fs.existsSync(f.materialFile), false);
  const opDir = moved.result.results[0].opDir;
  const manifestPath = path.join(opDir, 'manifest.json');
  const movedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(movedManifest.state, 'moved');
  assert.equal(movedManifest.originalPath, f.materialFile);
  assert.equal(movedManifest.sha256, sha256('material payload\n'));
  assert.equal(fs.readFileSync(movedManifest.quarantinePath, 'utf8'), 'material payload\n');
  assert.equal(fs.readFileSync(path.join(f.treeHome, 'entries.jsonl'), 'utf8'), f.entries);

  const restorePending = await approvedRestore(f, opDir, null);
  assert.equal(restorePending.ok, false);
  assert.equal(restorePending.error.code, 'NEEDS_APPROVAL');
  assert.equal(fs.existsSync(f.materialFile), false);

  const restoreApproval = approveCli(f, restorePending.approvalId);
  assert.equal(restoreApproval.ok, true, JSON.stringify(restoreApproval));
  const restored = await approvedRestore(f, opDir, restorePending.approvalId);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(fs.readFileSync(f.materialFile, 'utf8'), 'material payload\n');
  assert.equal(fs.existsSync(movedManifest.quarantinePath), true);
  const restoredManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(restoredManifest.state, 'restored');
  assert.equal(restoredManifest.quarantineRetained, true);
  assert.equal(fs.readFileSync(path.join(f.treeHome, 'entries.jsonl'), 'utf8'), f.entries);
});

test('候选在 plan 后变化会被拒绝，不消耗审批也不动文件', async (t) => {
  const f = fixture(t);
  const out = path.join(f.root, 'plans', 'plan.json');
  await planQuarantine({ ...f.ctx, out });
  const plan = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.writeFileSync(f.materialFile, 'tampered\n');
  const result = await applyQuarantine({ ...f.ctx, planPath: out, candidateIds: [plan.candidates[0].candidateId], who: 'win-main', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CANDIDATE_CHANGED');
  assert.equal(fs.readFileSync(f.materialFile, 'utf8'), 'tampered\n');
  assert.equal(fs.existsSync(path.join(f.treeHome, 'quarantine', 'operations')), false);
});

test('restore 拒绝覆盖原路径上的不同内容', async (t) => {
  const f = fixture(t);
  const out = path.join(f.root, 'plans', 'plan.json');
  await planQuarantine({ ...f.ctx, out });
  const plan = JSON.parse(fs.readFileSync(out, 'utf8'));
  f.planPath = out;
  f.candidateId = plan.candidates[0].candidateId;
  const pending = await approvedApply(f, null);
  await decideApproval({ approvalId: pending.approvalId, decision: 'approve', by: 'test', home: f.treeHome, effectHome: f.home });
  const moved = await approvedApply(f, pending.approvalId);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const opDir = moved.result.results[0].opDir;
  fs.writeFileSync(f.materialFile, 'conflict\n');
  const restorePending = await approvedRestore(f, opDir, null);
  await decideApproval({ approvalId: restorePending.approvalId, decision: 'approve', by: 'test', home: f.treeHome, effectHome: f.home });
  const restored = await approvedRestore(f, opDir, restorePending.approvalId);
  assert.equal(restored.ok, false);
  assert.equal(restored.result.error.code, 'RESTORE_CONFLICT');
  assert.equal(fs.readFileSync(f.materialFile, 'utf8'), 'conflict\n');
  assert.equal(fs.existsSync(path.join(opDir, 'files', 'orphan.txt')), true);
});

test('prepared 崩溃残留可由 restore 按哈希恢复', async (t) => {
  const f = fixture(t);
  const out = path.join(f.root, 'plans', 'plan.json');
  await planQuarantine({ ...f.ctx, out });
  const plan = JSON.parse(fs.readFileSync(out, 'utf8'));
  const candidate = plan.candidates[0];
  const opDir = path.join(f.treeHome, 'quarantine', 'operations', `op-${candidate.candidateId}-crash`);
  const quarantinePath = path.join(opDir, 'files', 'orphan.txt');
  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  fs.copyFileSync(f.materialFile, quarantinePath);
  fs.unlinkSync(f.materialFile);
  const manifest = {
    schemaVersion: 1, kind: 'tree-quarantine-operation', candidateId: candidate.candidateId,
    state: 'prepared', who: 'win-main', approvalId: 'crash-fixture', nodeId: candidate.nodeId,
    entryId: candidate.entryId, quarantineId: candidate.quarantineId, reason: candidate.reason,
    rootId: candidate.rootId, originalPath: candidate.sourcePath, quarantinePath,
    bytes: candidate.bytes, sha256: candidate.sha256, mtimeMs: candidate.mtimeMs, mode: candidate.mode,
  };
  fs.writeFileSync(path.join(opDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const pending = await approvedRestore(f, opDir, null);
  assert.equal(pending.error.code, 'NEEDS_APPROVAL');
  await decideApproval({ approvalId: pending.approvalId, decision: 'approve', by: 'test', home: f.treeHome, effectHome: f.home });
  const restored = await approvedRestore(f, opDir, pending.approvalId);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(fs.readFileSync(f.materialFile, 'utf8'), 'material payload\n');
  assert.equal(fs.existsSync(quarantinePath), true);
});
