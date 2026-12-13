// G-TREE-07：源指纹、无变化跳过与保守节点补丁；全部使用临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectTreeSource, planTreePatch, applyTreePatch, treeSourceFingerprint } from '#core/tree-incremental.mjs';
import { artifactEvidence } from '#core/tree.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-incremental-'));
  const home = path.join(root, 'tree');
  const repo = path.join(root, 'repo');
  const registryMd = path.join(root, 'registry.md');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(registryMd, '# registry\n');
  fs.writeFileSync(path.join(home, 'entries.jsonl'), '{"id":"t:1","artifacts":[]}\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const inspect = (previousTree = null) => inspectTreeSource({
    home, repo, registryMd, previousTree, withGit: false, artifactEvidence, gitRef: async () => null,
  });
  return { root, home, repo, registryMd, inspect };
}

function tree(nodes, extra = {}) {
  return { nodes, entries: { bad: [] }, counts: { total: nodes.length }, ...extra };
}

function node(id, at = '2026-12-07T00:00:00.000Z') {
  return { id, type: 'task', title: id, provenance: { source: 'test', at } };
}

test('源指纹覆盖 entries/registry/产物；内容变化即使 size 与 mtime 相同也可检出', async (t) => {
  const f = fixture(t);
  const artifact = path.join(f.root, 'evidence.txt');
  fs.writeFileSync(artifact, 'aaaa');
  const previous = tree([node('t:1'), { ...node('a:1'), artifacts: [{ path: artifact }] }]);
  const first = await f.inspect(previous);
  const same = await f.inspect(previous);
  assert.equal(first.fingerprint, same.fingerprint);

  const st = fs.statSync(artifact);
  fs.writeFileSync(artifact, 'bbbb');
  fs.utimesSync(artifact, st.atime, st.mtime);
  const changed = await f.inspect(previous);
  assert.notEqual(changed.fingerprint, first.fingerprint, '产物内容变化必须使指纹变化');

  fs.appendFileSync(path.join(f.home, 'entries.jsonl'), '{"id":"t:2","artifacts":[]}\n');
  assert.notEqual((await f.inspect(previous)).fingerprint, changed.fingerprint);
  fs.writeFileSync(f.registryMd, '# registry changed\n');
  assert.notEqual((await f.inspect(previous)).fingerprint, changed.fingerprint);
});

test('超过 4 MiB 的产物仍按内容参与指纹，不依赖证据展示哈希', async (t) => {
  const f = fixture(t);
  const artifact = path.join(f.root, 'large.bin');
  fs.writeFileSync(artifact, Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
  const previous = tree([{ ...node('a:large'), artifacts: [{ path: artifact }] }]);
  const first = await f.inspect(previous);
  assert.equal(first.source.artifacts[0].sha256, null, '证据字段仍如实遵守 4 MiB 上限');
  assert.ok(first.source.artifacts[0].sourceSha256);
  const st = fs.statSync(artifact);
  fs.writeFileSync(artifact, Buffer.alloc(4 * 1024 * 1024 + 1, 0x62));
  fs.utimesSync(artifact, st.atime, st.mtime);
  assert.notEqual((await f.inspect(previous)).fingerprint, first.fingerprint);
});

test('验收产物纳入源指纹，内容变化可检出', async (t) => {
  const f = fixture(t);
  const artifact = path.join(f.root, 'accepted.txt');
  fs.writeFileSync(artifact, 'aaaa');
  const previous = tree([{ ...node('t:1'), acceptance: { evidence: { kind: 'artifact', evidence: { path: artifact } } } }]);
  const first = await f.inspect(previous);
  const st = fs.statSync(artifact);
  fs.writeFileSync(artifact, 'bbbb');
  fs.utimesSync(artifact, st.atime, st.mtime);
  assert.notEqual((await f.inspect(previous)).fingerprint, first.fingerprint);
  assert.equal(treeSourceFingerprint(first.source), first.fingerprint);
});

test('Git 不可用与主动禁用持久区分，写盘复核不会关闭失效探测', async (t) => {
  const f = fixture(t);
  const args = { home: f.home, repo: f.repo, registryMd: f.registryMd, previousTree: null, artifactEvidence, gitRef: async () => null };
  const unavailable = await inspectTreeSource({ ...args, withGit: true });
  const disabled = await inspectTreeSource({ ...args, withGit: false });
  assert.equal(unavailable.source.repo.git, null);
  assert.equal(unavailable.source.gitDisabled, false);
  assert.equal(disabled.source.gitDisabled, true);
  assert.notEqual(unavailable.fingerprint, disabled.fingerprint);
});

test('仅 entries 变化时 patch 明确节点；provenance.at 不触发无意义补丁', async (t) => {
  const f = fixture(t);
  const previous = tree([node('keep'), node('change')]);
  const next = tree([node('keep', '2026-12-07T01:00:00.000Z'), { ...node('change'), status: 'done' }, node('added')]);
  const before = await f.inspect(previous);
  previous.source = before.source;
  previous.sourceFingerprint = before.fingerprint;
  fs.appendFileSync(path.join(f.home, 'entries.jsonl'), '{"id":"change","status":"done"}\n');
  const after = await f.inspect(next);
  const plan = planTreePatch(previous, next, before.source, after.source);
  assert.equal(plan.mode, 'patch');
  assert.deepEqual(plan.changes.map((c) => `${c.op}:${c.nodeId}`), ['update:change', 'add:added']);
  const patched = applyTreePatch(previous, next, plan);
  assert.equal(patched.nodes[0], previous.nodes[0], '未变化节点保留原对象');
  assert.equal(patched.nodes[1].status, 'done');
  assert.deepEqual(patched.nodes.map((n) => n.id), ['keep', 'change', 'added']);
});

test('registry/产物/Git/账本变化、坏行、旧树与超量变更全部回全量', async (t) => {
  const f = fixture(t);
  const previous = tree([node('keep')]);
  const before = await f.inspect(previous);
  previous.source = before.source;
  previous.sourceFingerprint = before.fingerprint;
  const after = { ...before.source, entries: { ...before.source.entries, sha256: 'changed' } };
  assert.equal(planTreePatch(previous, tree([node('keep')]), before.source, after).mode, 'patch');
  for (const key of ['registry', 'ledgers', 'artifacts', 'repo']) {
    const changed = structuredClone(after);
    changed[key] = { changed: true };
    assert.equal(planTreePatch(previous, tree([node('keep')]), before.source, changed).mode, 'full', key);
  }
  assert.equal(planTreePatch(previous, tree([node('keep')], { entries: { bad: [{}] } }), before.source, after).mode, 'full');
  assert.equal(planTreePatch(null, previous, before.source, after).mode, 'full');
  assert.equal(planTreePatch({ ...previous, sourceFingerprint: 'stale' }, tree([node('keep')]), before.source, after).mode, 'full');
  const many = tree(Array.from({ length: 501 }, (_, i) => node(`n:${i}`)));
  assert.equal(planTreePatch(previous, many, before.source, after).mode, 'full');
});
