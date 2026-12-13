// TREE-SPEC T1：orphan 检测（只报告，不隔离/不删/不改自动建项目）+ 一等字段 owner/evidenceRef/retention。
// 全部在临时 TREE_HOME / AGENT_LINK_HOME 里跑：不碰真实树、不重启任何服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------- A. orphan 报告（buildTree 只观测）----------

const MIN_REGISTRY = '# 测试台账\n\n> 唯一事实来源。\n';

function seedEntries(home, entries) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'entries.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function entryBase(over) {
  return {
    id: 'e:x', parentId: null, type: 'task', title: 'x', status: 'pending', action: 'add',
    at: '2026-11-24T00:00:00Z', artifacts: [], provenance: { source: 'test', who: 'tester', text: 'test' },
    ...over,
  };
}

async function buildInTmp(t, entries, prefix) {
  const root = tmpDir(prefix);
  t.after(() => removeTempDir(root));
  const home = path.join(root, 'tree-home');
  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, MIN_REGISTRY);
  seedEntries(home, entries);
  const { buildTree } = await import('#core/tree.mjs');
  const built = await buildTree({ registryMd: regPath, repo: root, treeHomeDir: home, entriesHome: home, withGit: false });
  return { root, home, regPath, tree: built.tree };
}

test('orphan parent_missing：父引用找不到照样自动兜底，但如实报告（含条目 id 与缺失 parentId）', async (t) => {
  const { tree } = await buildInTmp(t, [
    entryBase({ id: 'e:ghost', parentId: 'p:ghost', title: '悬空父任务' }),
    entryBase({ id: 'e:it-ghost', parentId: 'p:nope', type: 'iteration', title: '悬空轮次' }),
  ], 'tree-t1-ghost-');

  assert.equal(tree.orphans.count, 2);
  assert.equal(tree.counts.orphans, 2);
  assert.equal(tree.orphans.byReason.parent_missing, 2);
  assert.equal(tree.orphans.truncated, false);
  const taskOrphan = tree.orphans.items.find((i) => i.entryId === 'e:ghost');
  assert.ok(taskOrphan, '条目 e:ghost 要出现在 parent_missing 里');
  assert.equal(taskOrphan.reason, 'parent_missing');
  assert.equal(taskOrphan.parentId, 'p:ghost');
  assert.equal(taskOrphan.id, 'e:ghost');
  assert.equal(taskOrphan.type, 'task');
  assert.equal(taskOrphan.line, 1);
  const itOrphan = tree.orphans.items.find((i) => i.entryId === 'e:it-ghost');
  assert.equal(itOrphan.reason, 'parent_missing');
  assert.equal(itOrphan.parentId, 'p:nope');

  // 既有自动建项目行为不变：兜底建「活实录（未指定项目）」，任务/轮次都还在（不丢数据）
  const fallbackProject = tree.nodes.find((n) => n.type === 'project' && n.title === '活实录（未指定项目）');
  assert.ok(fallbackProject, '兜底项目照旧会自动建');
  assert.ok(tree.nodes.some((n) => n.id === 'e:ghost' && n.type === 'task'), '任务节点不因 orphan 被丢');
  assert.ok(tree.nodes.some((n) => n.id === 'e:it-ghost' && n.type === 'iteration'), '轮次节点不因 orphan 被丢');
  const taskNode = tree.nodes.find((n) => n.id === 'e:ghost');
  const parent = tree.nodes.find((n) => n.id === taskNode.parentId);
  assert.ok(parent && parent.type === 'iteration', '任务挂在兜底轮次下（与原行为一致）');

  // 没 orphan 的树：报告为空对象形态但不缺字段
  const clean = await buildInTmp(t, [], 'tree-t1-clean-');
  assert.equal(clean.tree.orphans.count, 0);
  assert.deepEqual(clean.tree.orphans.items, []);
  assert.equal(clean.tree.orphans.truncated, false);
  assert.equal(clean.tree.counts.orphans, 0);
});

test('orphan unreachable：从 root 的 DFS 到不了的节点被报告，节点本身仍保留（原样追加不丢）', async (t) => {
  const { tree } = await buildInTmp(t, [
    // 现存行为：task 直接挂 root 会进 nodes 与 root.children，但分组重建 root.children 时被挤掉 → 到不了
    entryBase({ id: 'e:rootchild', parentId: 'root', title: '直接挂 root 的任务' }),
    entryBase({ id: 'e:normal', parentId: 'p:ok', title: '正常兜底任务' }),
  ], 'tree-t1-unreach-');

  const items = tree.orphans.items;
  const unreachable = items.find((i) => i.reason === 'unreachable');
  assert.ok(unreachable, `应报告 unreachable：${JSON.stringify(items)}`);
  assert.equal(unreachable.id, 'e:rootchild');
  assert.equal(unreachable.type, 'task');
  assert.equal(unreachable.parentId, 'root');
  assert.equal(unreachable.title, '直接挂 root 的任务');
  assert.ok(unreachable.line >= 1, '带条目行号便于回查');
  // 同一个条目不应既报 parent_missing 又报 unreachable
  assert.equal(items.filter((i) => i.entryId === 'e:rootchild' && i.reason === 'parent_missing').length, 0);
  assert.equal(tree.orphans.byReason.unreachable, 1);

  // 节点仍在树里（只是不可达）——T1 不删不移
  assert.ok(tree.nodes.some((n) => n.id === 'e:rootchild'), '不可达节点不被删除');
  assert.equal(tree.counts.total, tree.nodes.length, '计数仍自洽');
  assert.ok(tree.nodes.some((n) => n.id === 'e:normal'), '正常条目照旧');
});

test('orphan 报告去重 + 截断：超过上限只截 items，count 照实、truncated=true、无重复条目', async (t) => {
  const N = 205;
  const entries = [];
  for (let i = 0; i < N; i += 1) {
    entries.push(entryBase({ id: `e:cap-${i}`, parentId: `p:missing-${i}`, title: `截断任务 ${i}` }));
  }
  const { tree } = await buildInTmp(t, entries, 'tree-t1-cap-');
  assert.equal(tree.orphans.count, N, 'count 是去重后的真实条数，不受截断影响');
  assert.equal(tree.orphans.items.length, 200, 'items 截到 200');
  assert.equal(tree.orphans.truncated, true);
  assert.equal(tree.orphans.cap, 200);
  assert.equal(tree.counts.orphans, N);
  const keys = tree.orphans.items.map((i) => `${i.reason}|${i.entryId || i.id}`);
  assert.equal(new Set(keys).size, keys.length, '同一节点/条目不得重复出现');
  assert.ok(tree.orphans.items.every((i) => i.reason === 'parent_missing'));
  // 截断只影响报告，数据一条不少
  assert.equal(tree.nodes.filter((n) => n.type === 'task').length, N + 21, '205 条活实录 + 21 条自举任务全在');
});

test('orphan 报告自动进 tree.json 与 `tree.mjs show --json`；大纲在人看得见的地方也标一行', { skip: NO_GIT }, async (t) => {
  const { home, regPath, tree } = await buildInTmp(t, [
    entryBase({ id: 'e:ghost2', parentId: 'p:ghost2', title: '落盘报告' }),
  ], 'tree-t1-json-');
  const { writeTree, renderOutline } = await import('#core/tree.mjs');
  const w = await writeTree(tree, { home, commit: false });
  assert.equal(w.ok, true);
  const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'tree.json'), 'utf8'));
  assert.equal(onDisk.orphans.count, 1);
  assert.equal(onDisk.orphans.items[0].parentId, 'p:ghost2');
  assert.equal(onDisk.counts.orphans, 1);

  const outline = renderOutline(tree);
  assert.match(outline, / orphan：1（parent_missing 1 \/ unreachable 0）/);

  const cli = spawnSync(process.execPath, [path.join(HERE, 'core', 'tree.mjs'), 'show', '--json', '--no-git', '--registry', regPath], {
    env: { ...process.env, AGENT_LINK_TREE_HOME: home, AGENT_LINK_REPO: path.dirname(home) },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr);
  const shown = JSON.parse(cli.stdout);
  assert.equal(shown.orphans.count, 1);
  assert.equal(shown.orphans.items[0].entryId, 'e:ghost2');
});

// ---------- B. 一等字段 owner / evidenceRef / retention（tree-store + MCP）----------

const prevEnv = {
  AGENT_LINK_HOME: process.env.AGENT_LINK_HOME,
  AGENT_LINK_TREE_HOME: process.env.AGENT_LINK_TREE_HOME,
  AGENT_LINK_REPO: process.env.AGENT_LINK_REPO,
  AGENT_LINK_REGISTRY_MD: process.env.AGENT_LINK_REGISTRY_MD,
};
const envRoot = tmpDir('tree-t1-fields-');
const FIELDS_HOME = path.join(envRoot, 'home');
const FIELDS_TREE = path.join(FIELDS_HOME, 'project-tree');
const FIELDS_REPO = path.join(envRoot, 'repo');
const FIELDS_REG = path.join(envRoot, 'registry.md');
fs.mkdirSync(FIELDS_TREE, { recursive: true });
fs.mkdirSync(FIELDS_REPO, { recursive: true });
fs.writeFileSync(FIELDS_REG, MIN_REGISTRY);
process.env.AGENT_LINK_HOME = FIELDS_HOME;
process.env.AGENT_LINK_TREE_HOME = FIELDS_TREE;
process.env.AGENT_LINK_REPO = FIELDS_REPO;
process.env.AGENT_LINK_REGISTRY_MD = FIELDS_REG;

const s = await import('#core/tree-store.mjs');
const { entriesPath } = await import('#core/tree.mjs');
const { TOOLS, createSession } = await import('#protocol/mcp-core.mjs');
const { registerAgent } = await import('#core/registry.mjs');
for (const name of ['alice', 'bob', 'carol', 'dave']) registerAgent({ name, kind: 'test' });

test.after(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  removeTempDir(envRoot);
});

function readTreeJson() {
  return JSON.parse(fs.readFileSync(path.join(FIELDS_TREE, 'tree.json'), 'utf8'));
}

function nodeById(tree, id) {
  return tree.nodes.find((n) => n.id === id) || null;
}

function entryLines() {
  try { return fs.readFileSync(entriesPath(FIELDS_TREE), 'utf8').split(/\r?\n/).filter((l) => l.trim()).length; } catch { return 0; }
}

test('addTaskEntry：owner/evidenceRef/retention 进条目与树节点，且与 assignee/artifacts 各归各', async () => {
  const p = await s.createProjectEntry({ name: '字段项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const retention = { policy: 'keep-30d', expiresAt: '2026-12-31' };
  const t = await s.addTaskEntry({
    project: '字段项目', title: '带一等字段', assignee: 'win-sec', createdBy: 'tester',
    owner: 'alice', evidenceRef: 'evidence://run/42', retention,
  });
  assert.equal(t.ok, true, JSON.stringify(t.error || {}));
  assert.equal(t.task.owner, 'alice');
  assert.equal(t.task.evidenceRef, 'evidence://run/42');
  assert.deepEqual(t.task.retention, retention);
  assert.equal(t.task.assignee, 'win-sec', 'assignee 不被 owner 顶替');

  const tree = readTreeJson();
  const node = nodeById(tree, t.task.id);
  assert.ok(node, '任务节点在树里');
  assert.equal(node.owner, 'alice');
  assert.equal(node.evidenceRef, 'evidence://run/42');
  assert.deepEqual(node.retention, retention);
  assert.equal(node.assignee, 'win-sec');
  assert.deepEqual(node.artifacts, [], 'retention/evidenceRef 不混进 artifacts');

  const list = await s.listTasksFromTree({ project: '字段项目' });
  const view = list.tasks.find((x) => x.id === t.task.id);
  assert.equal(view.owner, 'alice');
  assert.equal(view.evidenceRef, 'evidence://run/42');
  assert.deepEqual(view.retention, retention);
});

test('updateTaskEntry：省略的字段不擦除，显式给出才覆盖，显式 null 清空；无 status 也能只改字段', async () => {
  const p = await s.createProjectEntry({ name: '字段更新项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const retention = { policy: 'keep-90d' };
  const t = await s.addTaskEntry({
    project: '字段更新项目', title: '先带字段', createdBy: 'tester',
    owner: 'alice', evidenceRef: 'evidence://run/1', retention,
  });
  assert.equal(t.ok, true);

  // 只改状态：三个字段必须原样保留
  const u1 = await s.updateTaskEntry({ task: t.task.id, status: 'running', who: 'tester' });
  assert.equal(u1.ok, true, JSON.stringify(u1.error || {}));
  assert.equal(u1.task.owner, 'alice');
  assert.equal(u1.task.evidenceRef, 'evidence://run/1');
  assert.deepEqual(u1.task.retention, retention);
  let node = nodeById(readTreeJson(), t.task.id);
  assert.equal(node.owner, 'alice');
  const lastLine = fs.readFileSync(entriesPath(FIELDS_TREE), 'utf8').trim().split(/\r?\n/).pop();
  const lastEntry = JSON.parse(lastLine);
  assert.equal('owner' in lastEntry, false, '只改状态的 update 条目不该写 owner（折叠靠缺省保留）');
  assert.equal('retention' in lastEntry, false);

  // 不带 status、只改 owner/evidenceRef：允许
  const u2 = await s.updateTaskEntry({ task: t.task.id, owner: 'bob', evidenceRef: 'evidence://run/2', who: 'tester' });
  assert.equal(u2.ok, true, JSON.stringify(u2.error || {}));
  node = nodeById(readTreeJson(), t.task.id);
  assert.equal(node.owner, 'bob');
  assert.equal(node.evidenceRef, 'evidence://run/2');
  assert.deepEqual(node.retention, retention, '没提供的 retention 保留旧值');

  // 只清 retention：显式 null
  const u3 = await s.updateTaskEntry({ task: t.task.id, retention: null, who: 'tester' });
  assert.equal(u3.ok, true, JSON.stringify(u3.error || {}));
  node = nodeById(readTreeJson(), t.task.id);
  assert.equal(node.retention, null);
  assert.equal(node.owner, 'bob', '清一个字段不影响别的字段');
  assert.equal(node.evidenceRef, 'evidence://run/2');

  // 同值 + 无其它变化：照旧拒绝（不写空 update）
  const same = await s.updateTaskEntry({ task: t.task.id, owner: 'bob', who: 'tester' });
  assert.equal(same.ok, false);
  assert.equal(same.error.code, 'BAD_INPUT');
});

test('交付/验收路径不擦除一等字段；老条目没有字段也照常有效（字段为 null）', async () => {
  const p = await s.createProjectEntry({ name: '字段交付项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const t = await s.addTaskEntry({
    project: '字段交付项目', title: '交付保留字段', createdBy: 'tester',
    owner: 'carol', evidenceRef: 'evidence://run/9', retention: { policy: 'keep' },
  });
  assert.equal(t.ok, true);
  const d = await s.deliverTaskEntry({ project: '字段交付项目', task: t.task.id, by: 'carol' });
  assert.equal(d.ok, true);
  const a = await s.acceptTaskEntry({ project: '字段交付项目', task: t.task.id, decision: 'accept', evidence: { kind: 'human' }, by: 'human:tester' });
  assert.equal(a.ok, true);
  const node = nodeById(readTreeJson(), t.task.id);
  assert.equal(node.status, 'done');
  assert.equal(node.owner, 'carol');
  assert.equal(node.evidenceRef, 'evidence://run/9');
  assert.deepEqual(node.retention, { policy: 'keep' });
  assert.equal(node.acceptance.status, 'accepted');

  // 老写法：不带三个字段的 add → 条目里没有这些键，节点字段为 null，其余照旧
  const old = await s.addTaskEntry({ project: '字段交付项目', title: '老条目', createdBy: 'tester' });
  assert.equal(old.ok, true);
  assert.equal(old.task.owner, null);
  assert.equal(old.task.evidenceRef, null);
  assert.equal(old.task.retention, null);
  const oldNode = nodeById(readTreeJson(), old.task.id);
  assert.equal(oldNode.owner, null);
  assert.equal(oldNode.evidenceRef, null);
  assert.equal(oldNode.retention, null);
  assert.equal('owner' in JSON.parse(fs.readFileSync(entriesPath(FIELDS_TREE), 'utf8').trim().split(/\r?\n/).pop()), false, '老写法的 add 条目不带 owner 键');
});

test('一等字段类型校验：非字符串 owner/evidenceRef、非对象 retention 一律 BAD_INPUT 且不落条目', async () => {
  const p = await s.createProjectEntry({ name: '字段校验项目', createdBy: 'tester' });
  assert.equal(p.ok, true);
  const t = await s.addTaskEntry({ project: '字段校验项目', title: '合法任务', createdBy: 'tester' });
  assert.equal(t.ok, true);
  const before = entryLines();

  const bads = [
    await s.addTaskEntry({ project: '字段校验项目', title: 'bad-owner', owner: 123 }),
    await s.addTaskEntry({ project: '字段校验项目', title: 'bad-evidence', evidenceRef: { ref: 'x' } }),
    await s.addTaskEntry({ project: '字段校验项目', title: 'bad-retention', retention: 'keep-30d' }),
    await s.updateTaskEntry({ task: t.task.id, owner: ['a'] }),
    await s.updateTaskEntry({ task: t.task.id, evidenceRef: 42 }),
    await s.updateTaskEntry({ task: t.task.id, retention: [1, 2] }),
  ];
  for (const r of bads) {
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error.code, 'BAD_INPUT');
    assert.ok(r.error.next, '结构化错误要带 next 提示');
  }
  assert.equal(entryLines(), before, '被拒的调用一条条目都不写');
});

test('MCP link_task_add / link_task_update 暴露并接受一等字段；schema 可发现；非法类型同样 BAD_INPUT', async () => {
  const addSchema = TOOLS.find((x) => x.name === 'link_task_add').inputSchema;
  const updSchema = TOOLS.find((x) => x.name === 'link_task_update').inputSchema;
  for (const k of ['owner', 'evidenceRef', 'retention']) {
    assert.ok(addSchema.properties[k], `link_task_add 缺 ${k}`);
    assert.ok(updSchema.properties[k], `link_task_update 缺 ${k}`);
  }
  assert.equal(updSchema.required, undefined, 'link_task_update 不再强制 status（只改字段也能调）');

  const session = createSession({});
  const call = async (name, args = {}) => JSON.parse((await session.callTool(name, args)).content[0].text);
  assert.equal((await call('link_register', { name: 't1-fields-mcp', kind: 'cli' })).ok, true);
  const pc = await call('link_project_create', { name: 'MCP 字段项目' });
  assert.equal(pc.ok, true, JSON.stringify(pc.error || {}));

  const ta = await call('link_task_add', {
    project: pc.project.id, title: 'MCP 带字段', owner: 'carol', evidenceRef: 'mcp://ref/1', retention: { policy: 'keep-7d' },
  });
  assert.equal(ta.ok, true, JSON.stringify(ta.error || {}));
  assert.equal(ta.task.owner, 'carol');
  assert.equal(ta.task.evidenceRef, 'mcp://ref/1');
  assert.deepEqual(ta.task.retention, { policy: 'keep-7d' });
  assert.equal(ta.task.createdBy, 't1-fields-mcp');

  const tu = await call('link_task_update', { project: pc.project.id, task: ta.task.id, owner: 'dave' });
  assert.equal(tu.ok, true, JSON.stringify(tu.error || {}));
  assert.equal(tu.task.owner, 'dave');
  assert.equal(tu.task.evidenceRef, 'mcp://ref/1', 'MCP update 没给的字段保留');
  assert.deepEqual(tu.task.retention, { policy: 'keep-7d' });

  const bad = await call('link_task_add', { project: pc.project.id, title: 'MCP 坏类型', owner: ['x'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'BAD_INPUT');

  const node = nodeById(readTreeJson(), ta.task.id);
  assert.equal(node.owner, 'dave');
  assert.equal(node.evidenceRef, 'mcp://ref/1');
  assert.deepEqual(node.retention, { policy: 'keep-7d' });
});