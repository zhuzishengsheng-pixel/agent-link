import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { createProject, listProjects, getProject, addTask, updateTask, listTasks, taskProvenance, gitStatus } from '#tree/projects.mjs';

// projects.mjs 的 homeDir() 每次调用现读 env，所以静态 import + 临时 AGENT_LINK_HOME 即可隔离。
test('S10 项目/任务层：CRUD、原子写与边界', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-projects-'));
  const prevHome = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prevHome;
    removeTempDir(home);
  });

  await t.test('建项目成功，返回 id 并可列出', async () => {
    const r = await createProject({ name: '测试项目 Alpha' });
    assert.equal(r.ok, true);
    assert.equal(r.project.id, '测试项目-alpha');
    assert.equal(r.project.name, '测试项目 Alpha');
    assert.deepEqual(r.project.tasks, []);
    assert.ok(fs.existsSync(r.path));
    const listed = await listProjects();
    assert.equal(listed.ok, true);
    assert.equal(listed.projects.length, 1);
    assert.equal(listed.projects[0].id, '测试项目-alpha');
    assert.equal(listed.projects[0].taskCount, 0);
    assert.equal(listed.projects[0].byStatus.pending, 0);
  });

  await t.test('slug 去重：不同写法撞同一 slug → BLOCKED', async () => {
    const r = await createProject({ name: '测试项目-Alpha' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BLOCKED');
    assert.ok(r.error.next);
    assert.equal((await listProjects()).projects.length, 1);
  });

  await t.test('加任务，id 项目内自增', () => {
    const a = addTask({ project: '测试项目-alpha', title: '第一条', assignee: 'win-sec', createdBy: 'mgr' });
    assert.equal(a.ok, true);
    assert.equal(a.task.id, 1);
    assert.equal(a.task.status, 'pending');
    assert.equal(a.task.assignee, 'win-sec');
    assert.equal(a.task.createdBy, 'mgr');
    assert.equal(a.task.artifact, null);
    const b = addTask({ project: '测试项目-alpha', title: '第二条', createdBy: 'mgr' });
    assert.equal(b.ok, true);
    assert.equal(b.task.id, 2);
    assert.equal(b.task.assignee, null);
  });

  await t.test('改状态 done + artifact', () => {
    const r = updateTask({ project: '测试项目-alpha', taskId: 1, status: 'done', artifact: 'artifacts/a.zip', updatedBy: 'tester' });
    assert.equal(r.ok, true);
    assert.equal(r.task.status, 'done');
    assert.equal(r.task.artifact, 'artifacts/a.zip');
    assert.ok(Date.parse(r.task.updatedAt) >= Date.parse(r.task.createdAt));
  });

  await t.test('按状态过滤，计数与总数对得上', () => {
    const done = listTasks({ project: '测试项目-alpha', status: 'done' });
    assert.equal(done.ok, true);
    assert.equal(done.tasks.length, 1);
    assert.equal(done.tasks[0].id, 1);
    assert.equal(done.total, 2);
    assert.equal(done.byStatus.done, 1);
    assert.equal(done.byStatus.pending, 1);
    const pending = listTasks({ project: '测试项目-alpha', status: 'pending' });
    assert.equal(pending.tasks.length, 1);
    assert.equal(pending.tasks[0].id, 2);
    const all = listTasks({ project: '测试项目-alpha' });
    assert.equal(all.tasks.length, 2);
  });

  await t.test('原子写落盘后可直接 JSON.parse 读回', async () => {
    const p = path.join(home, 'projects', '测试项目-alpha.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.equal(j.id, '测试项目-alpha');
    assert.equal(j.tasks.length, 2);
    assert.equal(j.tasks[0].status, 'done');
    assert.equal(j.tasks[0].artifact, 'artifacts/a.zip');
    assert.equal(j.tasks[1].status, 'pending');
    assert.ok(!fs.existsSync(`${p}.tmp`), '.tmp 必须已 rename 掉');
    const g = await getProject('测试项目-alpha');
    assert.equal(g.ok, true);
    assert.deepEqual(g.project, j);
  });

  await t.test('gitPath 不存在 → ok:true + warnings，且不 spawn git', async () => {
    const missing = path.join(home, 'no-such-dir');
    let calls = 0;
    const r = await createProject({
      name: 'git-missing',
      gitPath: missing,
      exec: async () => { calls += 1; return { code: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(r.ok, true);
    assert.equal(r.project.gitPath, missing);
    assert.equal(r.git.initialized, false);
    assert.equal(r.git.reason, 'path-not-found');
    assert.equal(r.warnings.length, 1);
    assert.equal(calls, 0);
  });

  await t.test('路径穿越与非法分隔符 → BAD_INPUT', async () => {
    for (const bad of ['../evil', '..\\evil', 'a/b', 'a\\b', '']) {
      const r = addTask({ project: bad, title: 'x', createdBy: 'mgr' });
      assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
      assert.equal(r.error.code, 'BAD_INPUT');
    }
    const g = await getProject('../evil');
    assert.equal(g.ok, false);
    assert.equal(g.error.code, 'BAD_INPUT');
    const u = updateTask({ project: '../evil', taskId: 1, status: 'done', updatedBy: 'tester' });
    assert.equal(u.ok, false);
    assert.equal(u.error.code, 'BAD_INPUT');
    const l = listTasks({ project: '../evil' });
    assert.equal(l.ok, false);
    assert.equal(l.error.code, 'BAD_INPUT');
  });

  await t.test('溯源补强：updatedBy + append-only 历史（谁·何时·改了什么）', async () => {
    // 任务1 先前由 tester 更新；历史应有 创建 + 改动 两条。
    const g1 = await getProject('测试项目-alpha');
    const t1 = g1.project.tasks.find((x) => x.id === 1);
    assert.ok(Array.isArray(t1.history) && t1.history.length >= 2);
    assert.equal(t1.history[0].what, '创建任务');
    assert.equal(t1.history[0].who, 'mgr');
    assert.ok(t1.history.every((h) => 'who' in h && 'when' in h && 'what' in h));
    // 显式传 updatedBy → 落字段 + 追加一条历史。
    const u = updateTask({ project: '测试项目-alpha', taskId: 2, status: 'running', updatedBy: 'tester' });
    assert.equal(u.ok, true);
    assert.equal(u.task.updatedBy, 'tester');
    assert.equal(u.task.history.length, 2);
    const last = u.task.history[u.task.history.length - 1];
    assert.equal(last.who, 'tester');
    assert.ok(last.what.includes('pending→running'));
    // 非法 updatedBy 类型被挡。
    const bad = updateTask({ project: '测试项目-alpha', taskId: 2, status: 'done', updatedBy: 123 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'BAD_INPUT');
  });

  await t.test('taskProvenance：结构化字段齐全 + 产物文件证据（存在给 sha256，不存在标 missing）', async () => {
    // 产物不存在（任务2 无 artifact）→ missing，绝不谎报。
    const miss = await taskProvenance({ project: '测试项目-alpha', taskId: 2 });
    assert.equal(miss.ok, true);
    assert.equal(miss.project.id, '测试项目-alpha');
    assert.ok('gitPath' in miss.project && 'createdAt' in miss.project);
    assert.equal(miss.task.assignee, null);
    assert.equal(miss.artifactEvidence.exists, false);
    assert.equal(miss.artifactEvidence.missing, true);
    assert.equal(miss.artifactEvidence.reason, 'no-artifact');
    assert.ok(miss.pointers.self.includes('/api/provenance'));
    // 造一个真实产物文件，挂到任务1 → 证据齐全且 sha256 对得上。
    const artPath = path.join(home, 'prov-artifact.bin');
    const content = Buffer.from('provenance-evidence-✓');
    fs.writeFileSync(artPath, content);
    updateTask({ project: '测试项目-alpha', taskId: 1, status: 'done', artifact: artPath, updatedBy: 'alpha' });
    const prov = await taskProvenance({ project: '测试项目-alpha', taskId: 1 });
    assert.equal(prov.ok, true);
    assert.equal(prov.task.createdBy, 'mgr');
    assert.equal(prov.task.updatedBy, 'alpha');
    assert.equal(prov.task.status, 'done');
    assert.ok(prov.task.createdAt && prov.task.updatedAt);
    assert.ok(prov.task.history.length >= 2);
    const ev = prov.artifactEvidence;
    assert.equal(ev.exists, true);
    assert.equal(ev.missing, false);
    assert.equal(ev.path, artPath);
    assert.equal(ev.bytes, content.length);
    assert.equal(ev.sha256, crypto.createHash('sha256').update(content).digest('hex'));
    assert.ok(ev.mtime);
    // 指向不存在的文件 → not-found，不谎报。
    updateTask({ project: '测试项目-alpha', taskId: 1, artifact: path.join(home, 'gone.bin'), updatedBy: 'alpha' });
    const gone = await taskProvenance({ project: '测试项目-alpha', taskId: 1 });
    assert.equal(gone.artifactEvidence.exists, false);
    assert.equal(gone.artifactEvidence.missing, true);
    assert.equal(gone.artifactEvidence.reason, 'not-found');
    // 边界：非法 project / task。
    assert.equal((await taskProvenance({ project: '../evil', taskId: 1 })).error.code, 'BAD_INPUT');
    assert.equal((await taskProvenance({ project: '测试项目-alpha', taskId: 0 })).error.code, 'BAD_INPUT');
    assert.equal((await taskProvenance({ project: '测试项目-alpha', taskId: 999 })).error.code, 'NO_STATE');
  });
});
// --- S14 gitStatus：只读探测分支/最近提交；缺 git、非仓库、命令失败、超时一律优雅降级 ---
function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 30000 });
}
const HAS_GIT = (() => { try { return runGit(process.cwd(), ['--version']).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

test('S14 gitStatus：只读探测 + 优雅降级 + 并入项目摘要', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-gitstatus-'));
  const prevHome = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prevHome;
    removeTempDir(home);
  });
  const repo = path.join(home, 'repo');

  await t.test('未绑 / 不存在 / 不是文件夹 / 不是 git 仓库 → available:false + 人话 reason', async () => {
    const none = await gitStatus({ gitPath: null });
    assert.equal(none.available, false);
    assert.equal(none.reason, 'no-git-path');
    assert.deepEqual(await gitStatus(null), { available: false, reason: 'no-git-path' });
    assert.equal((await gitStatus({ gitPath: path.join(home, 'nope') })).reason, 'path-not-found');
    const file = path.join(home, 'a-file.txt');
    fs.writeFileSync(file, 'x');
    assert.equal((await gitStatus({ gitPath: file })).reason, 'not-a-directory');
    const plain = path.join(home, 'plain');
    fs.mkdirSync(plain);
    const notRepo = await gitStatus({ gitPath: plain });
    assert.equal(notRepo.available, false);
    assert.equal(notRepo.reason, 'not-a-git-repo');
    assert.equal((await gitStatus(plain)).reason, 'not-a-git-repo', '字符串入参也认');
  });

  await t.test('git 不在 PATH / 超时 / 命令失败 → 各自归类，绝不抛', async () => {
    const fake = path.join(home, 'fake-repo');
    fs.mkdirSync(path.join(fake, '.git'), { recursive: true });
    const noGit = await gitStatus({ gitPath: fake }, { exec: async () => ({ code: -1, stdout: '', stderr: 'spawn git ENOENT', spawnError: true }) });
    assert.equal(noGit.available, false);
    assert.equal(noGit.reason, 'git-not-found');
    const timedOut = await gitStatus({ gitPath: fake }, { exec: async () => ({ code: -2, stdout: '', stderr: 'timeout', timedOut: true }) });
    assert.equal(timedOut.reason, 'git-timeout');
    const broke = await gitStatus({ gitPath: fake }, { exec: async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' }) });
    assert.equal(broke.available, false);
    assert.equal(broke.reason, 'git-error');
    assert.ok(broke.detail.includes('not a git repository'));
  });

  await t.test('真实仓库（git init + 一次提交）→ 分支 / 短提交 / 标题 / 提交时间', { skip: NO_GIT }, async () => {
    fs.mkdirSync(repo, { recursive: true });
    const init = runGit(repo, ['init']);
    assert.equal(init.status, 0, init.stderr);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello git\n');
    assert.equal(runGit(repo, ['add', '-A']).status, 0);
    const commit = runGit(repo, ['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', 'commit', '-m', '第一次提交']);
    assert.equal(commit.status, 0, commit.stderr);

    const st = await gitStatus({ gitPath: repo });
    assert.equal(st.available, true);
    assert.ok(st.branch === 'master' || st.branch === 'main', `branch=${st.branch}`);
    assert.ok(/^[0-9a-f]{7,}$/.test(st.commit.short), `short=${st.commit.short}`);
    assert.equal(st.commit.subject, '第一次提交');
    assert.ok(!Number.isNaN(Date.parse(st.commit.time)), `time=${st.commit.time}`);
    assert.equal(st.empty, false);
    assert.equal(st.detached, false);

    // 只读：探测前后 HEAD 不变、工作区不多出改动。
    const headBefore = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    await gitStatus({ gitPath: repo });
    assert.equal(runGit(repo, ['rev-parse', 'HEAD']).stdout.trim(), headBefore);

    // 分离 HEAD：没有分支名，但提交仍然能认出版本。
    assert.equal(runGit(repo, ['checkout', '--detach']).status, 0);
    const det = await gitStatus({ gitPath: repo });
    assert.equal(det.available, true);
    assert.equal(det.branch, null);
    assert.equal(det.detached, true);
    assert.ok(det.commit.short);
    assert.equal(runGit(repo, ['checkout', st.branch]).status, 0);
  });

  await t.test('空仓库（init 后没有提交）→ available:true + empty:true', { skip: NO_GIT }, async () => {
    const emptyRepo = path.join(home, 'empty-repo');
    fs.mkdirSync(emptyRepo, { recursive: true });
    assert.equal(runGit(emptyRepo, ['init']).status, 0);
    const st = await gitStatus({ gitPath: emptyRepo });
    assert.equal(st.available, true);
    assert.equal(st.empty, true);
    assert.equal(st.commit, null);
    assert.equal(st.branch, null);
  });

  await t.test('并入 listProjects 摘要与 getProject 详情（绑定 / 不存在 两种）', { skip: NO_GIT }, async () => {
    const ok = await createProject({ name: 'git 项目', gitPath: repo });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.warnings, []);
    const missingPath = path.join(home, 'gone-dir');
    const bad = await createProject({ name: '坏路径项目', gitPath: missingPath });
    assert.equal(bad.ok, true);
    assert.equal(bad.warnings.length, 1, '目录不存在只提醒、不阻断');

    const listed = await listProjects();
    assert.equal(listed.ok, true);
    const good = listed.projects.find((p) => p.id === 'git-项目');
    assert.ok(good, 'git 项目 应在列表里');
    assert.equal(good.gitPath, repo);
    assert.equal(good.gitStatus.available, true);
    assert.ok(good.gitStatus.commit.short);
    const badItem = listed.projects.find((p) => p.id === '坏路径项目');
    assert.equal(badItem.gitStatus.available, false);
    assert.equal(badItem.gitStatus.reason, 'path-not-found');

    const g = await getProject('git-项目');
    assert.equal(g.ok, true);
    assert.equal(g.gitStatus.available, true);
    assert.equal(g.gitStatus.commit.subject, '第一次提交');
    // withGit:false 时不重复 spawn（面板索引复用列表结果）。
    const g2 = await getProject('git-项目', { withGit: false });
    assert.equal(g2.gitStatus, null);
  });

  await t.test('taskProvenance 的 project 层也带 gitStatus', { skip: NO_GIT }, async () => {
    addTask({ project: 'git-项目', title: '带版本的任务', createdBy: 'mgr' });
    const prov = await taskProvenance({ project: 'git-项目', taskId: 1 });
    assert.equal(prov.ok, true);
    assert.equal(prov.project.gitPath, repo);
    assert.equal(prov.project.gitStatus.available, true);
    assert.ok(prov.project.gitStatus.commit.short);
    assert.equal(prov.project.gitStatus.commit.subject, '第一次提交');
  });
});
