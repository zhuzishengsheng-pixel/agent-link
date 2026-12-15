// 项目/任务层：多实例把各自进度挂在同一个项目上。
// 被动 CRUD —— 没有任何定时器、没有巡检、没有后台循环；状态只在被调用时读盘/写盘。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runGit } from '#core/git-tool.mjs';
import { isStableIdentity, actorError } from '#core/registry.mjs';

export const TASK_STATUSES = ['pending', 'running', 'blocked', 'done', 'failed'];

// 每次调用现读 env，这样测试可以用临时 AGENT_LINK_HOME 而不污染真实 ~/.agent-link。
export function homeDir() {
  return process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
}

export function projectsDir() {
  return path.join(homeDir(), 'projects');
}

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

function expand(p) {
  return path.resolve(String(p).replace(/^~/, os.homedir()));
}

// 保留汉字：项目名多半是中文，纯 ASCII slug 会把它削成空串。
export function slugify(name) {
  return String(name ?? '').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// id 直接拼进文件名，所以这是边界校验：挡掉 ../ 与任何路径分隔符。
function badId(id) {
  return typeof id !== 'string' || !id || id.includes('..') || /[\\/]/.test(id) || !/^[\p{L}\p{N}-]+$/u.test(id);
}

function projectPath(id) {
  return path.join(projectsDir(), `${id}.json`);
}

function writeAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(`${p}.tmp`, p);
}

function readProject(id) {
  if (badId(id)) return { error: fail('BAD_INPUT', `非法项目 id：${String(id)}`, 'link project list 看可用 id') };
  const p = projectPath(id);
  if (!fs.existsSync(p)) return { error: fail('NO_STATE', `no project at ${p}`, `link project create --name <名>；或 link project list 看已有项目`) };
  try {
    return { project: JSON.parse(fs.readFileSync(p, 'utf8')), path: p };
  } catch (e) {
    return { error: fail('BLOCKED', `项目文件读不动：${String((e && e.message) || e).slice(0, 160)}`, `人工看一眼 ${p}，不要直接覆盖`) };
  }
}

// git 只读探测的单次超时：卡住的 git（大仓库、网络盘、坏索引）不许拖垮面板。
export const GIT_TIMEOUT_MS = 3000;

// 默认执行器：spawn('git', …, { windowsHide }) 不弹黑窗；超时 kill 掉并标记 timedOut。
// 只读命令用它；任何失败都 resolve 成结构体（code/stdout/stderr），绝不 reject。
function defaultGitExec(args, { cwd, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return runGit(args, { cwd, timeoutMs });
}

function trunc(s, n = 200) {
  return String(s ?? '').trim().slice(0, n);
}

async function initGit(abs, exec) {
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { git: { initialized: false, reason: 'path-not-found', path: abs }, warning: `git 路径不存在或不是目录，已跳过 git init：${abs}` };
  }
  if (fs.existsSync(path.join(abs, '.git'))) {
    return { git: { initialized: false, reason: 'already-a-repo', path: abs }, warning: null };
  }
  const r = await exec(['init'], { cwd: abs, timeoutMs: 15000 });
  if (r && r.code === 0) return { git: { initialized: true, path: abs }, warning: null };
  const detail = String((r && (r.stderr || r.stdout)) || '').trim().slice(0, 200);
  const missing = !r || r.code === -1 || /ENOENT|not found|不是内部或外部命令/i.test(detail);
  return {
    git: { initialized: false, reason: missing ? 'git-not-found' : 'init-failed', path: abs, detail: detail || null },
    warning: missing ? `没找到 git 可执行文件，已跳过初始化：${abs}` : `git init 失败（不影响项目创建）：${detail}`,
  };
}

// 人能看懂的原因（面板直接显示；代码里用英文 key，两边对齐）。
export const GIT_REASONS = {
  'no-git-path': '未绑目录',
  'path-not-found': '目录不存在',
  'not-a-directory': '不是文件夹',
  'not-a-git-repo': '不是 git 仓库',
  'git-not-found': '没装 git 或不在 PATH',
  'git-timeout': 'git 超时',
  'git-error': 'git 读不出来',
  unreadable: '目录读不动',
};

// 失败结果归类：git 不在 PATH / 超时 / 其它命令失败，三种分开，全部带 detail 供人排查。
function gitFailure(r) {
  const detail = trunc(r && (r.stderr || r.stdout)) || null;
  if (!r || r.spawnError || r.code === -1) return { reason: 'git-not-found', detail };
  if (r.timedOut) return { reason: 'git-timeout', detail };
  return { reason: 'git-error', detail };
}

/**
 * 只读 git 状态探测（绝不写仓库、绝不 commit/checkout）。
 * 返回 { available:true, gitPath, branch, detached, empty, commit:{short,subject,time}|null }
 * 或 { available:false, reason, gitPath?, detail? }。
 * 任何异常（git 不在 PATH、非仓库、命令失败、超时）都优雅降级成 available:false，绝不抛。
 */
export async function gitStatus(project, { exec = defaultGitExec, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const raw = typeof project === 'string' ? project : (project && typeof project === 'object' ? project.gitPath : null);
  const gitPath = raw == null ? '' : String(raw).trim();
  if (!gitPath) return { available: false, reason: 'no-git-path' };
  const abs = expand(gitPath);
  try {
    if (!fs.existsSync(abs)) return { available: false, reason: 'path-not-found', gitPath: abs };
    if (!fs.statSync(abs).isDirectory()) return { available: false, reason: 'not-a-directory', gitPath: abs };
  } catch (e) {
    return { available: false, reason: 'unreadable', gitPath: abs, detail: trunc(e && e.message) || null };
  }
  // worktree / submodule 的 .git 是文件不是目录，existsSync 两种都算有。
  if (!fs.existsSync(path.join(abs, '.git'))) return { available: false, reason: 'not-a-git-repo', gitPath: abs };

  const run = (args) => exec(args, { cwd: abs, timeoutMs });
  const [br, logRef, logTime] = await Promise.all([
    run(['rev-parse', '--abbrev-ref', 'HEAD']),
    run(['log', '-1', '--format=%h %s']),
    run(['log', '-1', '--format=%ci']),
  ]);
  const fatal = (r) => !r || r.spawnError || r.timedOut || r.code === -1;
  const bad = [br, logRef, logTime].find(fatal);
  if (bad) return { available: false, gitPath: abs, ...gitFailure(bad) };

  // 空仓库（还没有任何提交）：rev-parse HEAD 会 128，但 `--git-dir` 能成功——这仍是可用仓库。
  let branch = null, detached = false, empty = false;
  if (br && br.code === 0) {
    const name = trunc(br.stdout, 200) || null;
    if (name === 'HEAD') detached = true; // 分离 HEAD：没有分支名，靠提交短号认版本
    else branch = name;
  } else {
    const dir = await run(['rev-parse', '--git-dir']);
    if (!dir || dir.code !== 0) return { available: false, gitPath: abs, ...gitFailure(dir || br) };
    empty = true;
  }

  let commit = null;
  if (logRef && logRef.code === 0 && trunc(logRef.stdout)) {
    const line = trunc(logRef.stdout, 500);
    const sp = line.indexOf(' ');
    commit = {
      short: sp === -1 ? line : line.slice(0, sp),
      subject: sp === -1 ? '' : line.slice(sp + 1).trim(),
      time: logTime && logTime.code === 0 && trunc(logTime.stdout) ? trunc(logTime.stdout, 100) : null,
    };
  } else if (br && br.code === 0) {
    empty = true;
  }
  return { available: true, gitPath: abs, branch, detached, empty, commit };
}

function counts(tasks) {
  const by = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  for (const t of tasks) if (by[t.status] !== undefined) by[t.status] += 1;
  return by;
}

export async function createProject({ name, gitPath = null, exec = defaultGitExec } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    return fail('BAD_INPUT', 'missing name', 'link project create --name <项目名> [--git <路径>]');
  }
  if (gitPath != null && typeof gitPath !== 'string') {
    return fail('BAD_INPUT', `git 路径必须是字符串：${String(gitPath)}`, 'link project create --name <名> --git <已存在的目录>；不用 git 就整个省略 --git');
  }
  const id = slugify(name);
  if (!id) return fail('BAD_INPUT', `名字里没有可用字符，slug 为空：${name}`, '项目名至少要有一个字母、数字或汉字');
  const p = projectPath(id);
  if (fs.existsSync(p)) return fail('BLOCKED', `项目已存在：${id}`, `换个名字；或直接 link task add --project ${id} --title <文本>`);

  const project = { id, name: name.trim(), createdAt: new Date().toISOString(), gitPath: null, tasks: [] };
  const warnings = [];
  let git = null;
  if (gitPath != null && String(gitPath).trim()) {
    const abs = expand(gitPath);
    project.gitPath = abs;
    const r = await initGit(abs, exec);
    git = r.git;
    if (r.warning) warnings.push(r.warning);
  }
  writeAtomic(p, project);
  return { ok: true, project, path: p, git, warnings };
}

// 列表摘要里带上只读 git 状态（分支/最近提交），面板和 Agent 都能一眼看到项目跑在哪个版本。
export async function listProjects({ exec = defaultGitExec, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const dir = projectsDir();
  if (!fs.existsSync(dir)) return { ok: true, dir, projects: [], warnings: [] };
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch (e) {
    return fail('BLOCKED', `读不到项目目录：${String((e && e.message) || e).slice(0, 160)}`, `看一眼 ${dir} 的权限`);
  }
  const projects = [], warnings = [];
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { warnings.push(`跳过读不动的文件：${f}`); continue; }
    const tasks = Array.isArray(j.tasks) ? j.tasks : [];
    projects.push({ id: j.id, name: j.name, createdAt: j.createdAt, gitPath: j.gitPath ?? null, taskCount: tasks.length, byStatus: counts(tasks) });
  }
  // 并发探测，单个项目卡住只影响自己（各自 3s 超时），绝不拖垮整张列表。
  const statuses = await Promise.all(projects.map((p) => gitStatus(p, { exec, timeoutMs })));
  statuses.forEach((s, i) => { projects[i].gitStatus = s; });
  return { ok: true, dir, projects, warnings };
}

export async function getProject(id, opts = {}) {
  const r = readProject(id);
  if (r.error) return r.error;
  const withGit = opts.withGit !== false;
  return { ok: true, project: r.project, path: r.path, gitStatus: withGit ? await gitStatus(r.project, opts) : null };
}

export function addTask({ project, title, assignee = null, createdBy = null } = {}) {
  if (typeof title !== 'string' || !title.trim()) {
    return fail('BAD_INPUT', 'missing title', 'link task add --project <id> --title <文本> [--to <实例>] [--by <sender>]');
  }
  for (const [k, v] of [['assignee', assignee], ['createdBy', createdBy]]) {
    if (v != null && typeof v !== 'string') return fail('BAD_INPUT', `${k} 必须是字符串：${String(v)}`, `--${k === 'assignee' ? 'to' : 'by'} <文本>；不想填就整个省略`);
  }
  const actor = typeof createdBy === 'string' ? createdBy.trim() : createdBy;
  if (!isStableIdentity(actor)) return actorError(actor);
  const r = readProject(project);
  if (r.error) return r.error;
  const p = r.project;
  p.tasks = Array.isArray(p.tasks) ? p.tasks : [];
  const id = p.tasks.reduce((m, t) => Math.max(m, Number(t.id) || 0), 0) + 1;
  const now = new Date().toISOString();
  const by = actor;
  const task = {
    id, title: title.trim(), assignee: assignee || null, status: 'pending', artifact: null,
    createdBy: by, createdAt: now, updatedAt: now, updatedBy: by,
    history: [{ who: by, when: now, what: '创建任务' }],
  };
  p.tasks.push(task);
  writeAtomic(r.path, p);
  return { ok: true, project: p.id, task, path: r.path };
}

export function updateTask({ project, taskId, status, artifact, note, updatedBy = null } = {}) {
  // boolean 必须显式挡掉：裸 --id 会被 parse() 解成 true，而 Number(true)===1 会静默改到任务 1。
  if (typeof taskId !== 'number' && typeof taskId !== 'string') {
    return fail('BAD_INPUT', `非法任务 id：${String(taskId)}`, 'link task update --project <id> --id <n> --status <状态>');
  }
  const n = Number(taskId);
  if (!Number.isInteger(n) || n < 1) return fail('BAD_INPUT', `非法任务 id：${String(taskId)}`, 'link task list --project <id> 看任务 id（项目内自增整数）');
  if (status !== undefined && !TASK_STATUSES.includes(status)) {
    return fail('BLOCKED', `非法状态：${String(status)}`, `状态只能是 ${TASK_STATUSES.join(' / ')}`);
  }
  if (artifact !== undefined && artifact !== null && typeof artifact !== 'string') {
    return fail('BAD_INPUT', `artifact 必须是路径字符串：${String(artifact)}`, '--artifact <路径>；不想改就整个省略');
  }
  if (updatedBy != null && typeof updatedBy !== 'string') {
    return fail('BAD_INPUT', `updatedBy 必须是字符串：${String(updatedBy)}`, '--by <改动方>；不想填就整个省略');
  }
  if (note !== undefined && note !== null && typeof note !== 'string') {
    return fail('BAD_INPUT', `note 必须是字符串：${String(note)}`, '--note <说明>；失败时必须写清原因');
  }
  // 失败必须带原因：只标 failed 不说为什么，等于让上级重新盯一遍。
  // 这条是「沉默失败」的硬拦——执行方要么写清原因，要么不许把任务标成 failed。
  if (status === 'failed' && !String(note ?? '').trim()) {
    return fail('FAILED_REASON_REQUIRED',
      '标 failed 必须带 note 说明失败原因',
      'link task update --project <id> --id <n> --status failed --note "卡在哪/报什么错/下一步"');
  }
  const actor = typeof updatedBy === 'string' ? updatedBy.trim() : updatedBy;
  if (!isStableIdentity(actor)) return actorError(actor);
  if (status === undefined && artifact === undefined && note === undefined) {
    return fail('BAD_INPUT', '没有要改的字段', 'link task update --project <id> --id <n> --status <状态> [--artifact <路径>]');
  }
  const r = readProject(project);
  if (r.error) return r.error;
  const p = r.project;
  const task = (Array.isArray(p.tasks) ? p.tasks : []).find((t) => Number(t.id) === n);
  if (!task) return fail('NO_STATE', `项目 ${p.id} 里没有任务 ${n}`, `link task list --project ${p.id}`);
  const before = { status: task.status, artifact: task.artifact ?? null, note: task.note ?? null };
  if (status !== undefined) task.status = status;
  if (artifact !== undefined) task.artifact = artifact;
  if (note !== undefined) task.note = String(note ?? '').trim() || null;
  const now = new Date().toISOString();
  task.updatedAt = now;
  task.updatedBy = actor;
  // append-only 变更历史：谁(who)·何时(when)·改了什么(what)。旧任务无 history 时就地补建。
  const what = [];
  if (status !== undefined && status !== before.status) what.push(`状态 ${before.status}→${status}`);
  if (artifact !== undefined && (artifact ?? null) !== before.artifact) what.push(`产物 ${before.artifact ?? '无'}→${artifact ?? '无'}`);
  if (note !== undefined && (task.note ?? null) !== before.note) what.push(`说明：${String(task.note || "").slice(0, 80)}`);
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ who: actor, when: now, what: what.join('；') || '更新任务' });
  writeAtomic(r.path, p);
  return { ok: true, project: p.id, task, path: r.path };
}

export function listTasks({ project, status } = {}) {
  if (status !== undefined && !TASK_STATUSES.includes(status)) {
    return fail('BLOCKED', `非法状态：${String(status)}`, `状态只能是 ${TASK_STATUSES.join(' / ')}`);
  }
  const r = readProject(project);
  if (r.error) return r.error;
  const all = Array.isArray(r.project.tasks) ? r.project.tasks : [];
  const tasks = status === undefined ? all : all.filter((t) => t.status === status);
  return { ok: true, project: r.project.id, tasks, total: all.length, byStatus: counts(all), path: r.path };
}

// 产物文件证据：存在就给 bytes/sha256/mtime（分块读，不整文件灌内存）；不存在/读不动一律标 missing，绝不谎报。
function artifactEvidence(artifact) {
  if (artifact == null || String(artifact).trim() === '') {
    return { path: null, exists: false, missing: true, reason: 'no-artifact' };
  }
  const abs = expand(artifact);
  let st;
  try {
    if (!fs.existsSync(abs)) return { path: abs, exists: false, missing: true, reason: 'not-found' };
    st = fs.statSync(abs);
    if (!st.isFile()) return { path: abs, exists: false, missing: true, reason: 'not-a-file' };
  } catch (e) {
    return { path: abs, exists: false, missing: true, reason: 'unreadable', detail: String((e && e.message) || e).slice(0, 160) };
  }
  let fd = null;
  try {
    fd = fs.openSync(abs, 'r');
    const hash = crypto.createHash('sha256');
    const buf = Buffer.alloc(65536);
    let bytes = 0, n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) { hash.update(buf.subarray(0, n)); bytes += n; }
    return { path: abs, exists: true, missing: false, bytes, sha256: hash.digest('hex'), mtime: st.mtime.toISOString() };
  } catch (e) {
    return { path: abs, exists: false, missing: true, reason: 'unreadable', detail: String((e && e.message) || e).slice(0, 160) };
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  }
}

/**
 * 机器可读溯源（Agent 层）：一个任务的完整结构化来源链 + 项目层（含只读 git 状态）+ 产物文件证据。
 * 字段齐全、可机读；谁建的/谁改的/改动历史(who·when·what) 都在 task.history 里。
 */
export async function taskProvenance({ project, taskId } = {}, { exec = defaultGitExec, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  if (typeof taskId !== 'number' && typeof taskId !== 'string') {
    return fail('BAD_INPUT', `非法任务 id：${String(taskId)}`, '/api/provenance?project=<id>&task=<n>');
  }
  const n = Number(taskId);
  if (!Number.isInteger(n) || n < 1) return fail('BAD_INPUT', `非法任务 id：${String(taskId)}`, 'task 是项目内自增整数（link_task_list 可查）');
  const r = readProject(project);
  if (r.error) return r.error;
  const p = r.project;
  const task = (Array.isArray(p.tasks) ? p.tasks : []).find((t) => Number(t.id) === n);
  if (!task) return fail('NO_STATE', `项目 ${p.id} 里没有任务 ${n}`, `link_task_list --project ${p.id}`);
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    project: {
      id: p.id, name: p.name, createdAt: p.createdAt ?? null, gitPath: p.gitPath ?? null,
      gitStatus: await gitStatus(p, { exec, timeoutMs }), path: r.path,
    },
    task: {
      id: task.id, title: task.title, assignee: task.assignee ?? null, status: task.status,
      artifact: task.artifact ?? null, createdBy: task.createdBy ?? null,
      createdAt: task.createdAt ?? null, updatedAt: task.updatedAt ?? null, updatedBy: task.updatedBy ?? null,
      history: Array.isArray(task.history) ? task.history : [],
    },
    artifactEvidence: artifactEvidence(task.artifact),
    pointers: { self: `/api/provenance?project=${encodeURIComponent(p.id)}&task=${n}`, project: `/api/index`, tasks: `/api/index` },
  };
}