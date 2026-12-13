// G-TREE-07 主路径集成：临时 TREE_HOME，不碰真实树。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTreeCurrent, writeTree } from '#core/tree.mjs';
import { appendEntry } from '#core/tree-store.mjs';
import { removeTempDir } from './helpers/temp-dir.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-incremental-integration-'));
  const home = path.join(root, 'home');
  const treeHome = path.join(home, 'project-tree');
  const repo = path.join(root, 'repo');
  const registryMd = path.join(root, 'registry.md');
  fs.mkdirSync(treeHome, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(registryMd, '# registry\n');
  const env = { AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHome, AGENT_LINK_REPO: repo, AGENT_LINK_REGISTRY_MD: registryMd };
  const previous = {};
  for (const [key, value] of Object.entries(env)) { previous[key] = process.env[key]; process.env[key] = value; }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    removeTempDir(root);
  });
  const build = () => buildTreeCurrent({ registryMd, repo, treeHomeDir: treeHome, withGit: false });
  return { root, home, treeHome, repo, registryMd, env, build };
}

function stamps(treeHome) {
  return ['tree.json', 'README.md', 'tree-events.jsonl'].map((name) => {
    const file = path.join(treeHome, name);
    const st = fs.statSync(file);
    return `${name}:${st.size}:${st.mtimeMs}:${sha(file)}`;
  });
}

function gitHead(treeHome) {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: treeHome, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('源未变跳过重建与写盘；registry 变化回全量并提交', async (t) => {
  const f = fixture(t);
  const first = await f.build();
  assert.equal(first.mode, 'full');
  const w1 = await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'first' });
  assert.equal(w1.ok, true, JSON.stringify(w1));
  const before = { stamps: stamps(f.treeHome), head: gitHead(f.treeHome) };

  const second = await f.build();
  assert.equal(second.mode, 'skipped');
  assert.equal(second.reason, 'source-unchanged');
  const w2 = await writeTree(second.tree, { home: f.treeHome, commit: true, message: 'should-not-commit' });
  assert.equal(w2.skipped, true);
  assert.deepEqual(stamps(f.treeHome), before.stamps);
  assert.equal(gitHead(f.treeHome), before.head);

  fs.appendFileSync(f.registryMd, '\nnew registry line\n');
  const third = await f.build();
  assert.equal(third.mode, 'full');
  assert.equal(third.reason, 'registry-changed');
  const w3 = await writeTree(third.tree, { home: f.treeHome, commit: true, message: 'registry-change' });
  assert.equal(w3.ok, true, JSON.stringify(w3));
  assert.notEqual(gitHead(f.treeHome), before.head);
});

test('仅 entries 变化时补丁保留未变节点；CLI 复建零写盘', async (t) => {
  const f = fixture(t);
  const first = await f.build();
  await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'first' });
  const beforeTree = JSON.parse(fs.readFileSync(path.join(f.treeHome, 'tree.json'), 'utf8'));
  const keep = beforeTree.nodes.find((n) => n.id !== 'root');
  const added = appendEntry(f.treeHome, {
    id: 'p:增量项目/i:round/e:only', parentId: 'p:增量项目/i:round', type: 'task', title: '只改一笔',
    project: '增量项目', iteration: 'round', status: 'pending', at: new Date().toISOString(),
    artifacts: [], action: 'add', provenance: { source: 'test', who: 'tester', text: '' },
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  const second = await f.build();
  assert.equal(second.mode, 'patch');
  assert.ok(second.changes >= 1);
  assert.deepEqual(second.tree.nodes.find((n) => n.id === keep.id), keep, '未变化节点原样保留');
  assert.ok(second.tree.nodes.some((n) => n.title === '只改一笔'));

  const w = await writeTree(second.tree, { home: f.treeHome, commit: true, message: 'patch' });
  assert.equal(w.ok, true, JSON.stringify(w));
  const before = stamps(f.treeHome);
  const head = gitHead(f.treeHome);
  const cli = spawnSync(process.execPath, [path.join(HERE, 'core', 'tree.mjs'), 'build', '--json', '--no-git', '--registry', f.registryMd, '--home', f.treeHome], {
    env: { ...process.env, ...f.env }, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.skipped, true);
  assert.equal(out.mode, 'skipped');
  assert.deepEqual(stamps(f.treeHome), before);
  assert.equal(gitHead(f.treeHome), head);
  const cliAgain = spawnSync(process.execPath, [path.join(HERE, 'core', 'tree.mjs'), 'build', '--json', '--no-git', '--registry', f.registryMd, '--home', f.treeHome], {
    env: { ...process.env, ...f.env }, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cliAgain.status, 0, cliAgain.stderr || cliAgain.stdout);
  assert.equal(JSON.parse(cliAgain.stdout).skipped, true, 'audit.jsonl 增长不应破坏重复构建跳过');
  assert.deepEqual(stamps(f.treeHome), before);
  assert.equal(gitHead(f.treeHome), head);
});

test('同源跳过不会吞掉首次提交或 README 修复', async (t) => {
  const f = fixture(t);
  const first = await f.build();
  const noCommit = await writeTree(first.tree, { home: f.treeHome, commit: false, message: 'unused' });
  assert.equal(noCommit.ok, true, JSON.stringify(noCommit));
  const committed = await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'first-commit' });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.equal(committed.skipped, undefined, '无 HEAD 时不能跳过首次提交');
  assert.ok(gitHead(f.treeHome));

  fs.writeFileSync(path.join(f.treeHome, 'README.md'), 'broken\n');
  const repaired = await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'repair-readme' });
  assert.equal(repaired.ok, true, JSON.stringify(repaired));
  assert.equal(repaired.skipped, undefined, 'README 内容不符不能跳过');
  assert.ok(fs.readFileSync(path.join(f.treeHome, 'README.md'), 'utf8').startsWith('# 项目树（自动生成，勿手改）\n'));
});

test('直接调用时迟到构建不能覆盖已写入的新源', async (t) => {
  const f = fixture(t);
  const first = await f.build();
  await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'first' });
  const appended = appendEntry(f.treeHome, {
    id: 'p:迟到构建/i:round/e:newer', parentId: 'p:迟到构建/i:round', type: 'task', title: '较新条目',
    project: '迟到构建', iteration: 'round', status: 'pending', at: new Date().toISOString(),
    artifacts: [], action: 'add', provenance: { source: 'test', who: 'tester', text: '' },
  });
  assert.equal(appended.ok, true, JSON.stringify(appended));
  const newer = await f.build();
  const written = await writeTree(newer.tree, { home: f.treeHome, commit: true, message: 'newer' });
  assert.equal(written.ok, true, JSON.stringify(written));
  const head = gitHead(f.treeHome);
  const stale = await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'stale' });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'TREE_SOURCE_STALE');
  assert.equal(gitHead(f.treeHome), head);
  const tree = JSON.parse(fs.readFileSync(path.join(f.treeHome, 'tree.json'), 'utf8'));
  assert.ok(tree.nodes.some((n) => n.title === '较新条目'));
});

test('两个进程并发追加不丢更新，树与 Git 收口一致', async (t) => {
  const f = fixture(t);
  const first = await f.build();
  await writeTree(first.tree, { home: f.treeHome, commit: true, message: 'first' });
  const script = `
    import { addTaskEntry } from '#core/tree-store.mjs';
    const title = process.argv[1];
    const r = await addTaskEntry({ project: '并发项目', title, createdBy: 'tester' });
    process.stdout.write(JSON.stringify(r));
  `;
  const run = (title) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, title], { cwd: HERE, env: { ...process.env, ...f.env }, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr || stdout)));
  });
  const results = await Promise.all([run('并发甲'), run('并发乙')]);
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  const lines = fs.readFileSync(path.join(f.treeHome, 'entries.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(lines.filter((e) => ['并发甲', '并发乙'].includes(e.title)).length, 2);
  const tree = JSON.parse(fs.readFileSync(path.join(f.treeHome, 'tree.json'), 'utf8'));
  assert.ok(tree.nodes.some((n) => n.title === '并发甲'));
  assert.ok(tree.nodes.some((n) => n.title === '并发乙'));
  assert.equal(tree.counts.total, tree.nodes.length);
  assert.ok(gitHead(f.treeHome));
});
