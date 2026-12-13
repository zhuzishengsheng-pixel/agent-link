// 活树（live tree）契约测试：entries.jsonl append-only、折叠、写入口→重建→TREE_HOME 提交、坏行跳过、
// MCP 工具（link_task_*）真写树、面板 /api/tree + SSE 无需手动刷新就能看到新节点。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseEntries, foldEntries, buildTree, entriesPath, parseRegistry,
  BOOTSTRAP_ITEMS,
} from '#core/tree.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

const REGISTRY_FIXTURE = [
  '# 活树测试台账',
  '',
  '## 当前层级',
  '',
  '| 任务 | 阶段 | 角色 | 产物 | 更新时间 |',
  '|---|---|---|---|---|',
  '| PANEL-20261110 | accepted → closed | Owner（Worker） | `out/panel.txt` | 2026-11-10T10:00:00+08:00 |',
  '',
  '## 2026-11-10 · 活树（win-sec）',
  '',
  '- **基线一条：registry 里的历史**（`out/panel.txt`）：说明文字',
].join('\n');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedRepo(root) {
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, 'out', 'panel.txt'), 'hello-panel\n');
}

// 每个用例自己的隔离根：home / TREE_HOME / registry.md / 代码仓库全在临时目录里。
function makeRoot(t) {
  const root = tmpDir('tree-live-');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const treeHomeDir = path.join(home, 'project-tree');
  const regPath = path.join(root, 'registry.md');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  seedRepo(repo);
  fs.writeFileSync(regPath, REGISTRY_FIXTURE);
  const env = { AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHomeDir, AGENT_LINK_REPO: repo, AGENT_LINK_REGISTRY_MD: regPath };
  const prev = {};
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; process.env[k] = v; }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理本轮临时根 */ }
  });
  return { root, home, repo, treeHomeDir, regPath };
}

// 每个用例都要一份"干净"的模块状态：tree-store 里有一条串行队列，跨用例复用没问题；
// 但 env 是进程级的，所以用例串行执行（node:test 默认串行）。
const store = () => import('#core/tree-store.mjs');

// ---------- 纯函数：entries 解析 / 折叠 ----------

test('parseEntries：一行一条、坏行跳过并记行号（绝不抛）', () => {
  const text = [
    JSON.stringify({ id: 'e:1', type: 'task', title: 'A', action: 'add', at: '2026-11-10T00:00:00Z' }),
    '{这一行坏了',
    '',
    JSON.stringify({ id: 'e:2', type: 'task', title: 'B', action: 'add' }),
    JSON.stringify({ title: '没有 id', type: 'task' }),
    JSON.stringify({ id: 'e:3', type: 'wat', title: 'C' }),
    JSON.stringify({ id: 'e:4', type: 'task', action: 'weird' }),
    JSON.stringify({ id: 'e:5', type: 'task', title: 'E', action: 'update' }),
  ].join('\n');
  const r = parseEntries(text);
  assert.equal(r.lines, 7, '非空行 7 条（空行不算）');
  assert.equal(r.records.length, 3, '可用的 3 条（e:1 / e:2 / e:5）');
  assert.equal(r.bad.length, 4, '坏行 4 条');
  assert.deepEqual(r.bad.map((b) => b.line), [2, 5, 6, 7], '坏行带原始行号');
  assert.ok(r.bad.every((b) => b.why));
});

test('foldEntries：同 id 取最后状态，之前每条进 history（可回放）', () => {
  const entries = [
    { id: 'e:1', type: 'task', title: 'A', status: 'pending', action: 'add', at: '2026-11-10T01:00:00Z', artifacts: ['a.txt'], provenance: { who: 'alpha', text: '建' } },
    { id: 'e:1', type: 'task', title: 'A', status: 'running', action: 'update', at: '2026-11-10T02:00:00Z', artifacts: ['a.txt'], provenance: { who: 'beta', text: '开工' } },
    { id: 'e:1', type: 'task', title: 'A', status: 'done', action: 'update', at: '2026-11-10T03:00:00Z', artifacts: ['a.txt', 'b.txt'], provenance: { who: 'beta', text: '交卷' } },
    { id: 'e:2', type: 'project', title: 'P', action: 'add' },
  ];
  const folded = foldEntries(entries.map((entry, i) => ({ line: i + 1, entry })));
  assert.equal(folded.length, 2);
  const t = folded.find((x) => x.id === 'e:1');
  assert.equal(t.entry.status, 'done', '最后一条是当前状态');
  assert.equal(t.entry.artifacts.length, 2);
  assert.equal(t.history.length, 2, '之前两条进 history');
  assert.equal(t.history[0].who, 'alpha');
  assert.equal(t.history[1].status, 'running');
  assert.equal(t.firstLine, 1);
  assert.equal(t.lastLine, 3);
  assert.deepEqual(folded.map((x) => x.id), ['e:1', 'e:2'], '顺序 = 首次出现顺序');
});

test('buildTree：三源合并（registry 基线 + entries 活实录 + 内置 21 条），按 id 折叠', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  fs.mkdirSync(treeHomeDir, { recursive: true });
  fs.writeFileSync(entriesPath(treeHomeDir), [
    JSON.stringify({ id: 'p:活树实验', parentId: 'root', type: 'project', title: '活树实验', action: 'add', at: '2026-11-10T04:00:00Z', provenance: { source: 'agent', who: 'tester', text: '建项目' } }),
    JSON.stringify({ id: 'p:活树实验/i:第一轮', parentId: 'p:活树实验', type: 'iteration', title: '第一轮', action: 'add', at: '2026-11-10T04:01:00Z' }),
    JSON.stringify({ id: 'p:活树实验/i:第一轮/e:abc', parentId: 'p:活树实验/i:第一轮', type: 'task', title: '一笔活', status: 'running', assignee: 'win-sec', createdBy: 'tester', action: 'add', at: '2026-11-10T04:02:00Z', artifacts: [], provenance: { source: 'agent', who: 'tester', text: '开工' } }),
    JSON.stringify({ id: 'p:活树实验/i:第一轮/e:abc', parentId: 'p:活树实验/i:第一轮', type: 'task', title: '一笔活', status: 'done', assignee: 'win-sec', createdBy: 'tester', action: 'update', at: '2026-11-10T05:00:00Z', artifacts: [], provenance: { source: 'agent', who: 'tester', text: '交卷' } }),
  ].join('\n') + '\n');

  const { tree } = await buildTree({ withGit: false });
  assert.equal(tree.registry.available, true);
  assert.equal(tree.entries.available, true);
  assert.equal(tree.entries.lines, 4);
  assert.equal(tree.entries.folded, 3);
  assert.equal(tree.counts.liveEntries, 3);

  const live = tree.nodes.find((n) => n.id === 'p:活树实验/i:第一轮/e:abc');
  assert.ok(live, '活实录任务要在树里');
  assert.equal(live.status, 'done', '折叠取最后状态');
  assert.equal(live.assignee, 'win-sec');
  assert.equal(live.live, true);
  assert.equal(live.history.length, 2, '两次事件都在 history');
  assert.equal(tree.nodes.find((n) => n.id === 'p:活树实验').type, 'project');
  assert.equal(tree.nodes.find((n) => n.id === 'p:活树实验/i:第一轮').type, 'iteration');

  // 基线没被活实录挤掉：registry 的两条 + 自举 21 条都还在
  assert.equal(tree.counts.tasks, 2 + BOOTSTRAP_ITEMS.length + 1, 'registry 2 条 + 自举 21 条 + 活实录 1 条');

  // 幂等：同输入重建，节点 id 序列一致
  const again = await buildTree({ withGit: false });
  assert.deepEqual(again.tree.nodes.map((n) => n.id), tree.nodes.map((n) => n.id));
});

test('buildTree：entries 也能改 registry 基线里的任务（同 id 折叠 → 状态/产物/历史覆盖）', async (t) => {
  const { treeHomeDir } = makeRoot(t);
  fs.mkdirSync(treeHomeDir, { recursive: true });
  const first = await buildTree({ withGit: false });
  const registryTask = first.tree.nodes.find((n) => n.type === 'task' && n.provenance.source === 'registry.md' && n.status === 'done');
  assert.ok(registryTask, '基线里要有一条 done 的 registry 任务');

  fs.writeFileSync(entriesPath(treeHomeDir), JSON.stringify({
    id: registryTask.id, parentId: registryTask.parentId, type: 'task', title: registryTask.title,
    status: 'blocked', assignee: 'linux', createdBy: registryTask.createdBy, at: '2026-11-10T06:00:00Z',
    artifacts: [], action: 'update', provenance: { source: 'agent', who: 'linux', text: '复审发现缺口，打回' },
  }) + '\n');

  const second = await buildTree({ withGit: false });
  const merged = second.tree.nodes.find((n) => n.id === registryTask.id);
  assert.equal(merged.status, 'blocked', '活实录覆盖基线状态');
  assert.equal(merged.assignee, 'linux');
  assert.equal(merged.live, true);
  assert.equal(merged.history.length, 1);
  assert.equal(merged.history[0].text, '复审发现缺口，打回');
  assert.equal(second.tree.nodes.filter((n) => n.id === registryTask.id).length, 1, '不复制节点，就地覆盖');
});

// ---------- 写入口：append + 重建 + 提交 ----------

test('addTaskEntry：append 一行 → 树长出节点（bytes/sha256）→ TREE_HOME 新 commit；代码仓库不动', { skip: NO_GIT }, async (t) => {
  const { root, repo, treeHomeDir } = makeRoot(t);
  const git = (args, cwd) => spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  assert.equal(git(['init'], repo).status, 0);
  assert.equal(git(['add', '-A'], repo).status, 0);
  assert.equal(git(['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', 'code'], repo).status, 0);
  const codeHeadBefore = git(['rev-parse', 'HEAD'], repo).stdout.trim();

  const artifact = path.join(root, '产物.txt');
  fs.writeFileSync(artifact, 'live tree artifact\n');
  const s = await store();
  const r = await s.addTaskEntry({ project: '活树实验', title: '写一笔真实工作', assignee: 'win-sec', createdBy: 'win-sec', artifact });

  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.action, 'add');
  assert.equal(r.project.title, '活树实验');
  assert.equal(r.iteration.title, '活实录', '没给轮次就落在「活实录」');
  assert.equal(r.task.status, 'pending');
  assert.match(r.task.id, /^p:活树实验\/i:活实录\/e:/);
  assert.equal(r.entry.line, 3, '自动建的项目/轮次各占一行，任务在第 3 行');
  assert.equal(r.rebuilt, true);

  // entries.jsonl：append-only，一行一条 JSON
  const lines = fs.readFileSync(entriesPath(treeHomeDir), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 3);
  const last = JSON.parse(lines[2]);
  assert.equal(last.id, r.task.id);
  assert.equal(last.action, 'add');
  assert.equal(last.provenance.source, 'agent');
  assert.equal(last.provenance.who, 'win-sec');
  assert.deepEqual(last.artifacts, [artifact]);
  for (const key of ['id', 'parentId', 'type', 'title', 'status', 'assignee', 'createdBy', 'at', 'artifacts', 'action', 'provenance']) {
    assert.ok(key in last, `entry 缺字段 ${key}`);
  }

  // tree.json：节点在、产物证据真算
  const tree = JSON.parse(fs.readFileSync(path.join(treeHomeDir, 'tree.json'), 'utf8'));
  const node = tree.nodes.find((n) => n.id === r.task.id);
  assert.ok(node, '新节点要在 tree.json 里');
  assert.equal(node.parentId, `${r.project.id}/i:活实录`);
  assert.equal(node.live, true);
  assert.equal(node.artifacts[0].bytes, Buffer.byteLength('live tree artifact\n'));
  assert.equal(node.artifacts[0].sha256, crypto.createHash('sha256').update('live tree artifact\n').digest('hex'));

  // TREE_HOME 出现新 commit（历史即版本树），提交信息可读
  const log = git(['log', '--oneline'], treeHomeDir).stdout.trim().split(/\r?\n/);
  assert.equal(log.length, 1);
  assert.match(log[0], /^[0-9a-f]{7} work: win-sec add 写一笔真实工作$/);
  assert.equal(git(['ls-tree', '-r', '--name-only', 'HEAD'], treeHomeDir).stdout.trim().split(/\r?\n/).sort().join(','), '.gitignore,README.md,entries.jsonl,tree.json');

  // 代码仓库：HEAD 没被碰
  assert.equal(git(['rev-parse', 'HEAD'], repo).stdout.trim(), codeHeadBefore);

  // README 大纲里能看到这笔
  assert.match(fs.readFileSync(path.join(treeHomeDir, 'README.md'), 'utf8'), /写一笔真实工作/);
});

test('updateTaskEntry：追加 update 事件（不改写旧行），状态/产物生效，再来一个 commit', { skip: NO_GIT }, async (t) => {
  const { root, treeHomeDir } = makeRoot(t);
  const artifact1 = path.join(root, 'a.txt');
  const artifact2 = path.join(root, 'b.txt');
  fs.writeFileSync(artifact1, 'a\n');
  fs.writeFileSync(artifact2, 'b\n');
  const s = await store();
  const a = await s.addTaskEntry({ project: '活树实验', title: '两段式工作', createdBy: 'win-sec', assignee: 'win-sec', artifact: artifact1 });
  assert.equal(a.ok, true);

  const before = fs.readFileSync(entriesPath(treeHomeDir), 'utf8');
  const lineCountBefore = before.trim().split(/\r?\n/).length;

  const u = await s.updateTaskEntry({ task: a.task.id, status: 'done', artifact: artifact2, who: 'win-sec' });
  assert.equal(u.ok, true, JSON.stringify(u.error || {}));
  assert.equal(u.action, 'update');
  assert.equal(u.task.status, 'done');
  assert.equal(u.task.artifacts.length, 2, '产物是追加，不是覆盖');
  assert.deepEqual(u.task.artifacts.map((x) => x.path).sort(), [artifact1, artifact2].sort());
  assert.equal(u.task.history.length, 2, 'add + update 两条事件');

  const after = fs.readFileSync(entriesPath(treeHomeDir), 'utf8');
  assert.ok(after.startsWith(before), 'append-only：旧内容一个字节都不许动');
  assert.equal(after.trim().split(/\r?\n/).length, lineCountBefore + 1);
  const updateLine = JSON.parse(after.trim().split(/\r?\n/).pop());
  assert.equal(updateLine.id, a.task.id, 'update 事件用同一 id 折叠');
  assert.equal(updateLine.action, 'update');
  assert.match(updateLine.provenance.text, /状态 pending→done/);

  const git = (args) => spawnSync('git', args, { windowsHide: true, encoding: 'utf8', cwd: treeHomeDir });
  const log = git(['log', '--oneline']).stdout.trim().split(/\r?\n/);
  assert.equal(log.length, 2, 'add 一次 + update 一次 = 两个 commit');
  assert.match(log[0], /work: win-sec update 两段式工作/);

  const tree = JSON.parse(fs.readFileSync(path.join(treeHomeDir, 'tree.json'), 'utf8'));
  const node = tree.nodes.find((n) => n.id === a.task.id);
  assert.equal(node.status, 'done');
  assert.equal(node.artifacts.length, 2);
  assert.equal(node.history.length, 2);
});

test('updateTaskEntry：合法但无变化如实拒绝；坏 task id 给结构化错误', { skip: NO_GIT }, async (t) => {
  makeRoot(t);
  const s = await store();
  const a = await s.addTaskEntry({ project: '活树实验', title: '幂等工作', createdBy: 'win-sec' });
  assert.equal(a.ok, true);

  const same = await s.updateTaskEntry({ task: a.task.id, status: 'pending', who: 'win-sec' });
  assert.equal(same.ok, false);
  assert.equal(same.error.code, 'BAD_INPUT');

  const bad = await s.updateTaskEntry({ task: 'p:没有这个/节点', status: 'done' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'NO_TASK');
  assert.ok(bad.error.next);
});

test('坏行不拖垮树：entries.jsonl 里混一行垃圾，照样重建并在 tree.entries.bad 里计数', { skip: NO_GIT }, async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const s = await store();
  const a = await s.addTaskEntry({ project: '活树实验', title: '先写一笔', createdBy: 'win-sec' });
  assert.equal(a.ok, true);
  fs.appendFileSync(entriesPath(treeHomeDir), '{坏掉的一行\n', 'utf8');

  const b = await s.addTaskEntry({ project: '活树实验', title: '坏行之后还能写', createdBy: 'win-sec' });
  assert.equal(b.ok, true, JSON.stringify(b.error || {}));
  const tree = JSON.parse(fs.readFileSync(path.join(treeHomeDir, 'tree.json'), 'utf8'));
  assert.equal(tree.entries.badCount, 1);
  const badLineText = fs.readFileSync(entriesPath(treeHomeDir), 'utf8').split(/\r?\n/)[tree.entries.bad[0].line - 1];
  assert.equal(badLineText, '{坏掉的一行', '坏行行号是可回查的原始行');
  assert.equal(tree.entries.lines, 5, '3 行建项目/轮次/任务 + 1 行垃圾 + 1 行后写的任务');
  assert.ok(tree.nodes.some((n) => n.id === b.task.id), '坏行不影响新节点');
});

test('git 不可用：条目与 tree.json 照样写成功，响应里如实标 gitError（不回滚）', { skip: NO_GIT }, async (t) => {
  const { home } = makeRoot(t);
  const treeHomeDir = path.join(home, 'project-tree');
  fs.mkdirSync(treeHomeDir, { recursive: true });
  // .git 是个坏文件：git 认为这是 worktree 指针，add/commit 必失败；但 tree.json/entries.jsonl 仍可写。
  fs.writeFileSync(path.join(treeHomeDir, '.git'), 'gitdir: /nonexistent/broken\n');
  process.env.AGENT_LINK_TREE_HOME = treeHomeDir;
  const s = await store();
  const r = await s.addTaskEntry({ project: 'git 坏掉的项目', title: '条目照样落地', createdBy: 'win-sec' });
  assert.equal(r.ok, true, '写条目本身不该因为 git 坏而失败');
  assert.equal(r.rebuilt, true);
  assert.ok(r.gitError, 'git 失败要如实标');
  assert.match(String(r.gitError), /git (add|commit) 失败/);
  assert.equal(r.tree.commit, null, 'git add 都没成，就没有 commit 可报（如实 null）');
  assert.ok(fs.existsSync(entriesPath(treeHomeDir)), 'entries.jsonl 还是要写下去');
  assert.ok(fs.existsSync(path.join(treeHomeDir, 'tree.json')), 'tree.json 还是要重建');
});

test('TREE_HOME 写不进去：返回结构化错误，不抛（hub 不会被拖垮）', async (t) => {
  const { root } = makeRoot(t);
  const blocker = path.join(root, 'blocker');
  fs.writeFileSync(blocker, 'not a dir\n');
  process.env.AGENT_LINK_TREE_HOME = path.join(blocker, 'project-tree');
  const s = await store();
  let r;
  try { r = await s.addTaskEntry({ project: '写不进去的项目', title: 'x', createdBy: 'win-sec' }); }
  catch (e) { assert.fail(`不该抛：${String((e && e.message) || e)}`); }
  assert.equal(r.ok, false);
  // 锁在写入口最外层：TREE_HOME 建不出来时先卡在抢锁，仍是结构化错误（TREE_LOCK_FAILED），不抛。
  assert.match(r.error.code, /^TREE_(LOCK|WRITE)_FAILED$/);
  assert.ok(r.error.next);
});

// ---------- MCP 工具：link_task_* 现在写树 ----------

test('MCP link_project_*/link_task_*：写进活树并可读回（含身份溯源）', { skip: NO_GIT }, async (t) => {
  const { treeHomeDir } = makeRoot(t);
  const { createSession } = await import('#protocol/mcp-core.mjs');
  const session = createSession({});
  const call = async (name, args = {}) => {
    const r = await session.callTool(name, args);
    return JSON.parse(r.content[0].text);
  };

  assert.equal((await call('link_register', { name: 'mcp-tester', kind: 'cli' })).ok, true);

  const pc = await call('link_project_create', { name: 'MCP 活树项目' });
  assert.equal(pc.ok, true, JSON.stringify(pc.error || {}));
  assert.ok(pc.project.id);
  const dup = await call('link_project_create', { name: 'MCP 活树项目' });
  assert.equal(dup.ok, false);
  assert.equal(dup.error.code, 'BLOCKED');

  const it = await call('link_iteration_add', { project: pc.project.id, title: '第 01 轮' });
  assert.equal(it.ok, true, JSON.stringify(it.error || {}));

  const ta = await call('link_task_add', {
    project: pc.project.id, title: 'MCP 写树', iteration: '第 01 轮', assignee: 'win-sec', artifact: path.join(treeHomeDir, 'tree.json'),
  });
  assert.equal(ta.ok, true, JSON.stringify(ta.error || {}));
  assert.equal(ta.task.createdBy, 'mcp-tester', 'createdBy = 注册身份');
  assert.equal(ta.task.assignee, 'win-sec');
  assert.equal(ta.iteration.title, '第 01 轮');
  assert.equal(ta.tree.counts.liveEntries >= 2, true);
  assert.ok(ta.tree.head, '响应里要能看见 TREE_HOME 的新 HEAD');

  const list = await call('link_task_list', { project: pc.project.id });
  assert.equal(list.ok, true);
  assert.equal(list.total, 1);
  assert.equal(list.tasks[0].id, ta.task.id);

  const tu = await call('link_task_update', { project: pc.project.id, task: ta.task.id, status: 'done' });
  assert.equal(tu.ok, true, JSON.stringify(tu.error || {}));
  assert.equal(tu.task.status, 'done');

  const plist = await call('link_project_list');
  assert.equal(plist.ok, true);
  const proj = plist.projects.find((p) => p.id === pc.project.id);
  assert.ok(proj);
  assert.equal(proj.taskCount, 1);
  assert.equal(proj.byStatus.done, 1);

  // 老客户端兼容：整数 taskId = 项目内第 n 个任务
  const legacy = await call('link_task_update', { project: pc.project.id, taskId: 1, status: 'running' });
  assert.equal(legacy.ok, true, JSON.stringify(legacy.error || {}));
  assert.equal(legacy.task.status, 'running');
  assert.equal(legacy.task.resolvedBy, 'legacy-index');
});

// ---------- 面板：/api/tree 立刻看到；SSE 自己刷新 ----------

function startPanel(home, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [path.join(HERE, 'panel', 'server.mjs')], {
      env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 10000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, base: `http://127.0.0.1:${port}` }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

test('面板：写一笔后 /api/tree 含新节点，SSE 推新索引（无需手动刷新）', { skip: NO_GIT }, async (t) => {
  const { home, treeHomeDir } = makeRoot(t);
  const s = await store();
  const first = await s.addTaskEntry({ project: '活树实验', title: '面板看得到的一笔', createdBy: 'win-sec', assignee: 'win-sec' });
  assert.equal(first.ok, true);

  const { proc, base } = await startPanel(home, { AGENT_LINK_TREE_HOME: treeHomeDir });
  t.after(() => proc.kill());

  const all = await fetch(`${base}/api/tree`).then((x) => x.json());
  assert.equal(all.ok, true);
  const node = all.nodes.find((n) => n.id === first.task.id);
  assert.ok(node, '/api/tree 里要有这笔活');
  assert.equal(node.live, true);
  assert.equal(all.entries.available, true);
  assert.equal(all.entries.folded >= 1, true);

  // SSE：先拿连接与当前版本戳，再写第二笔，等 index 事件里的 tree.version 变化。
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const res = await fetch(`${base}/api/events`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const nextIndex = async (deadline) => {
    while (Date.now() < deadline) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = chunk.split(/\n/).find((l) => l.startsWith('data: '));
        if (dataLine) return JSON.parse(dataLine.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE 断开');
      buf += dec.decode(value, { stream: true });
    }
    throw new Error('等 SSE 事件超时');
  };
  const initial = await nextIndex(Date.now() + 5000);
  assert.equal(initial.ok, true);
  const v1 = initial.tree && initial.tree.version;

  const second = await s.addTaskEntry({ project: '活树实验', title: 'SSE 自己长出来的一笔', createdBy: 'win-sec' });
  assert.equal(second.ok, true);

  const deadline = Date.now() + 15000;
  let got = null;
  while (Date.now() < deadline) {
    const idx = await nextIndex(deadline);
    if (idx.tree && idx.tree.version && idx.tree.version !== v1) { got = idx; break; }
  }
  assert.ok(got, 'SSE 应该推一份新的索引（tree.version 变化）');
  assert.equal(got.tree.entries.folded >= 2, true, '新索引里活实录条数增加');

  const all2 = await fetch(`${base}/api/tree`).then((x) => x.json());
  assert.ok(all2.nodes.some((n) => n.id === second.task.id), '不刷新页面，下一次取树就有新节点');
});

test('真实 registry.md（存在才测）：活实录并进全量基线，registry 记录计数不变', { skip: fs.existsSync(process.env.AGENT_LINK_REGISTRY_MD || path.join(os.homedir(), 'Documents', 'Qoder', 'trust-mechanism-20261025', 'registry.md')) ? false : '本机没有 registry.md', timeout: 120000 }, async (t) => {
  const { treeHomeDir } = makeRoot(t);
  // 这条用例要真基线：把真源路径盖回 env（makeRoot 为了隔离先把它指到了临时 fixture）。
  const realReg = process.env.AGENT_LINK_REGISTRY_MD || path.join(os.homedir(), 'Documents', 'Qoder', 'trust-mechanism-20261025', 'registry.md');
  const base = parseRegistry(fs.readFileSync(realReg, 'utf8'));
  process.env.AGENT_LINK_REGISTRY_MD = realReg;
  const s = await store();
  const a = await s.addTaskEntry({ project: 'agent-link（Agent 的微信）', title: '真实基线下的活树验证', iteration: '平台', createdBy: 'win-sec' });
  assert.equal(a.ok, true, JSON.stringify(a.error || {}));
  const tree = JSON.parse(fs.readFileSync(path.join(treeHomeDir, 'tree.json'), 'utf8'));
  assert.equal(tree.registry.available, true);
  assert.equal(tree.counts.tasks, base.records.length + BOOTSTRAP_ITEMS.length + 1, '基线 + 自举 + 这一笔');
  const node = tree.nodes.find((n) => n.id === a.task.id);
  assert.equal(node.parentId, 'p:agent-link-agent-的微信/i:平台', '挂到 registry/自举已有的「平台」轮次，不另造轮次');
});