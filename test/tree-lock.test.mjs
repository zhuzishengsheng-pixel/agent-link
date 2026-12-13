// 跨进程写锁（TREE_HOME/.lock）契约测试：
//   · 独占 / 判活 / 陈旧接管 / 只放自己的锁 / 抢不到给结构化 TREE_LOCKED（不崩）；
//   · 两个子进程并发写同一个临时 TREE_HOME → 串行、entries 无损、commit 数正确、无 TREE_LOCKED 误报；
//   · 写入口（link_task_add 那条 addTaskEntry）在锁里跑，写完整笔事务后锁已释放；
//   · tree.mjs writeTree 也吃同一把锁（CLI build 不能与 hub 写事务抢盘）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

const {
  acquireTreeLock, inspectTreeLock, releaseTreeLock, treeLockPath, withTreeWriteLock,
} = await import('#core/tree-lock.mjs');
const { addTaskEntry } = await import('#core/tree-store.mjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 每个用例自己的隔离根：home / TREE_HOME / registry.md / 代码仓库全在临时目录里。
function makeRoot(t) {
  const root = tmpDir('tree-lock-');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const treeHomeDir = path.join(root, 'project-tree');
  const regPath = path.join(root, 'registry.md');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(regPath, '# 台账\n\n## 当前层级\n\n| 任务 | 阶段 | 角色 | 产物 | 更新时间 |\n|---|---|---|---|---|\n| LOCK-1 | accepted | Worker | - | 2026-11-11T10:00:00+08:00 |\n');
  const env = { AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHomeDir, AGENT_LINK_REPO: repo, AGENT_LINK_REGISTRY_MD: regPath };
  const prev = {};
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; process.env[k] = v; }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理本轮临时根 */ }
  });
  return { root, home, repo, treeHomeDir, regPath, env };
}

function writeLock(home, obj, mtimeAgoMs = 0) {
  const p = treeLockPath(home);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
  if (mtimeAgoMs > 0) {
    const t = new Date(Date.now() - mtimeAgoMs);
    fs.utimesSync(p, t, t);
  }
  return p;
}

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  return r.pid;
}

// ---------- 锁本身 ----------

test('锁：独占创建 → 同进程第二把被拒（TREE_LOCKED）→ release 后文件消失', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const first = await acquireTreeLock({ home: treeHomeDir, retries: 0, backoffMs: 10 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(fs.existsSync(treeLockPath(treeHomeDir)), true);
  const info = inspectTreeLock(treeHomeDir);
  assert.equal(info.pid, process.pid);
  assert.equal(info.stale, false);
  const parsed = JSON.parse(fs.readFileSync(treeLockPath(treeHomeDir), 'utf8'));
  assert.equal(parsed.pid, process.pid);
  assert.equal(typeof parsed.host, 'string');
  assert.equal(typeof parsed.at, 'string');

  const second = await acquireTreeLock({ home: treeHomeDir, retries: 0, backoffMs: 10 });
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'TREE_LOCKED');
  assert.equal(second.error.lock.pid, process.pid);

  first.release();
  assert.equal(fs.existsSync(treeLockPath(treeHomeDir)), false);
  // 重复 release 不抛、不误删别人的锁
  assert.equal(first.release().ok, false);
});

test('锁：本机死 pid 立即接管；异机新鲜锁不动；异机超 30s 残锁接管', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const other = { pid: deadPid(), host: os.hostname(), at: new Date().toISOString() };
  writeLock(treeHomeDir, other);
  const got = await acquireTreeLock({ home: treeHomeDir, retries: 0, backoffMs: 10 });
  assert.equal(got.ok, true, `死 pid 应可接管：${JSON.stringify(got)}`);
  assert.equal(inspectTreeLock(treeHomeDir).pid, process.pid);
  got.release();

  writeLock(treeHomeDir, { pid: 1, host: 'some-other-host', at: new Date().toISOString() });
  const blocked = await acquireTreeLock({ home: treeHomeDir, retries: 0, backoffMs: 10 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'TREE_LOCKED');
  assert.equal(blocked.error.lock.host, 'some-other-host');

  writeLock(treeHomeDir, { pid: 1, host: 'some-other-host', at: new Date(Date.now() - 31000).toISOString() }, 31000);
  const expired = await acquireTreeLock({ home: treeHomeDir, retries: 0, backoffMs: 10 });
  assert.equal(expired.ok, true, `超 30s 残锁应可接管：${JSON.stringify(expired)}`);
  assert.equal(inspectTreeLock(treeHomeDir).stale, false);
  expired.release();
});

test('锁：只放自己的锁——别人换了锁文件，release 不删', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const got = await acquireTreeLock({ home: treeHomeDir, retries: 0 });
  assert.equal(got.ok, true);
  const p = treeLockPath(treeHomeDir);
  fs.writeFileSync(p, JSON.stringify({ pid: 999999, host: os.hostname(), at: new Date().toISOString() }));
  got.release();
  assert.equal(fs.existsSync(p), true, '不是自己的锁，不能删');
});

test('锁：同进程可重入（withTreeWriteLock 嵌套不死锁）', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const seen = [];
  const out = await withTreeWriteLock(treeHomeDir, async () => {
    seen.push(fs.existsSync(treeLockPath(treeHomeDir)));
    const inner = await withTreeWriteLock(treeHomeDir, async () => 'inner-ok');
    seen.push(inner);
    return 'outer-ok';
  });
  assert.equal(out, 'outer-ok');
  assert.deepEqual(seen, [true, 'inner-ok']);
  assert.equal(fs.existsSync(treeLockPath(treeHomeDir)), false, '外层退出后必须释放');
});

// ---------- 并发（真两个子进程）----------

function writerSource() {
  return [
    "import { pathToFileURL } from 'node:url';",
    "const store = await import(pathToFileURL(process.argv[2]).href);",
    'const n = Number(process.argv[3]);',
    'const tag = process.argv[4];',
    'const out = [];',
    'for (let i = 1; i <= n; i += 1) {',
    "  const r = await store.addTaskEntry({ project: '并发加锁验证', title: `${tag}-${i}`, who: tag });",
    '  out.push({',
    '    ok: r.ok === true,',
    '    code: (r.error && r.error.code) || null,',
    '    lines: r.entry ? r.entry.appended.map((x) => x.line) : [],',
    '    head: (r.tree && r.tree.head) || null,',
    "    gitError: r.gitError || null,",
    '  });',
    '}',
    "process.stdout.write(JSON.stringify(out) + '\\n');",
  ].join('\n');
}

function runWriter(scriptPath, storePath, n, tag, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, storePath, String(n), tag], { cwd: HERE, env: { ...process.env, ...env }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('并发：两个进程同时写同一个 TREE_HOME → 串行、entries 无损、commit 数对、无 TREE_LOCKED', { skip: NO_GIT, timeout: 120000 }, async (t) => {
  const { root, treeHomeDir, env } = makeRoot(t);
  const script = path.join(root, 'writer.mjs');
  fs.writeFileSync(script, writerSource());
  const storePath = path.join(HERE, 'core', 'tree-store.mjs');
  const N = 3;

  const [a, b] = await Promise.all([
    runWriter(script, storePath, N, 'A', env),
    runWriter(script, storePath, N, 'B', env),
  ]);
  for (const [name, r] of [['A', a], ['B', b]]) {
    assert.equal(r.code, 0, `${name} 退出码非 0：${r.stderr.slice(-1200)}`);
  }
  const results = [...JSON.parse(a.stdout.trim().split(/\r?\n/).pop()), ...JSON.parse(b.stdout.trim().split(/\r?\n/).pop())];
  assert.equal(results.length, N * 2);
  for (const r of results) {
    assert.equal(r.ok, true, `写入失败：${JSON.stringify(r)}`);
    assert.equal(r.code, null, `不该出现 ${r.code}`);
    assert.equal(r.gitError, null, `git 出错：${r.gitError}`);
  }

  // entries 无损：每条成功 append 的行号必须唯一且连续，且总行数 == 文件行数
  const lines = results.flatMap((r) => r.lines);
  const entriesFile = path.join(treeHomeDir, 'entries.jsonl');
  const fileLines = fs.readFileSync(entriesFile, 'utf8').split(/\r?\n/).filter((s) => s.trim()).length;
  assert.equal(lines.length, fileLines, `append 行数与文件行数不一致：${lines.length} vs ${fileLines}`);
  assert.equal(new Set(lines).size, lines.length, `行号重复（写没串行）：${lines.join(',')}`);
  assert.deepEqual([...lines].sort((x, y) => x - y), Array.from({ length: fileLines }, (_, i) => i + 1));

  // 每笔写都一次提交：git log 的提交数 == 写入笔数
  const log = spawnSync('git', ['-C', treeHomeDir, 'log', '--oneline'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(log.status, 0, log.stderr);
  const commits = log.stdout.split(/\r?\n/).filter(Boolean).length;
  assert.equal(commits, N * 2, `commit 数不对：${commits}`);

  // 锁文件不能进历史，且写完后锁已释放
  assert.equal(fs.existsSync(treeLockPath(treeHomeDir)), false, '写完必须释放 .lock');
  const tracked = spawnSync('git', ['-C', treeHomeDir, 'ls-files'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(tracked.status, 0, tracked.stderr);
  assert.equal(/^\.lock$/m.test(tracked.stdout), false, '.lock 不能进 git');
  assert.equal(/^\.gitignore$/m.test(tracked.stdout), true, '.gitignore 应该入库（排除运行时文件）');
  assert.match(fs.readFileSync(path.join(treeHomeDir, '.gitignore'), 'utf8'), /^\.lock$/m);
});

// ---------- 写入口 & writeTree 都吃锁 ----------

test('写入口：addTaskEntry 成功后锁已释放，entries 折叠里能看到这笔', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const r = await addTaskEntry({ project: '锁内写入', title: '加锁后写仍成功', who: 'test' });
  assert.equal(r.ok, true, JSON.stringify(r.error || r));
  assert.equal(r.rebuilt, true);
  assert.equal(fs.existsSync(treeLockPath(treeHomeDir)), false, '写入口返回前必须释放锁');
  const raw = fs.readFileSync(path.join(treeHomeDir, 'entries.jsonl'), 'utf8').trim().split(/\r?\n/);
  assert.ok(raw.length >= 1);
  assert.ok(raw.some((l) => l.includes('加锁后写仍成功')));
});

test('writeTree：已被别人持锁时不写盘，按原返回形态给 git.error（不是假装成功）', { skip: NO_GIT, timeout: 60000 }, async (t) => {
  const { treeHomeDir } = makeRoot(t);
  writeLock(treeHomeDir, { pid: 424242, host: 'other-host', at: new Date().toISOString() });
  const before = Date.now();
  const { writeTree } = await import('#core/tree.mjs');
  let locked = null;
  const prevRetries = process.env.AGENT_LINK_TREE_LOCK_RETRIES;
  process.env.AGENT_LINK_TREE_LOCK_RETRIES = '0';
  try {
    const tree = { version: 1, generatedAt: new Date().toISOString(), counts: { total: 0 }, nodes: [], roots: ['root'], edges: [] };
    locked = await writeTree(tree, { home: treeHomeDir, commit: true });
  } finally {
    if (prevRetries === undefined) delete process.env.AGENT_LINK_TREE_LOCK_RETRIES; else process.env.AGENT_LINK_TREE_LOCK_RETRIES = prevRetries;
  }
  assert.equal(locked.ok, false);
  assert.match(String(locked.git.error), /TREE_LOCKED/);
  assert.equal(locked.lockError.code, 'TREE_LOCKED');
  assert.equal(fs.existsSync(path.join(treeHomeDir, 'tree.json')), false, '抢不到锁不能写 tree.json');
  assert.ok(Date.now() - before < 30000);
});

test('releaseTreeLock：不是自己的 token 不动文件', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const p = writeLock(treeHomeDir, { pid: 1, host: os.hostname(), at: '2026-11-11T00:00:00.000Z' });
  const r = releaseTreeLock(p, { pid: process.pid, at: new Date().toISOString() });
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(p), true);
});

