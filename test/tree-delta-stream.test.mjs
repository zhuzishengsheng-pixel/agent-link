// T2b（G-TREE-02）单元测试：tree.json 的 seq/rev 语义、tree-events.jsonl 增量日志、
// diffTrees 的确定性、快照兜底（首写 / >500 变更 / 日志缺口）、无变化不前移 seq、读侧不推进。
// 全部落在临时 TREE_HOME：不碰真实树、不重启服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  writeTree, diffTrees, readTreeEvents, planTreeResume, loadTree,
  treeEventsPath, TREE_DELTA_LOG_FILE, TREE_DELTA_VERSION, TREE_DELTA_MAX_CHANGES,
} from '#core/tree.mjs';

const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

function tmpHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-delta-'));
  const home = path.join(root, 'tree-home');
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理本轮临时根 */ } });
  return home;
}

function node(id, over = {}) {
  return { id, parentId: null, type: 'task', title: id, status: 'pending', ...over };
}

// 最小可写树：renderOutline 只认 counts.total，其余字段给全便于断言。
function mkTree(nodes, generatedAt = '2026-11-24T00:00:00.000Z') {
  return {
    version: 1,
    generatedAt,
    treeHome: '/tmp/t2b-home',
    counts: { total: nodes.length, groups: 0, projects: 1, iterations: 2, tasks: nodes.length, done: 0, artifacts: 0, skills: 0, links: 0 },
    roots: ['root'],
    nodes,
  };
}

// 每次调用都返回新对象，避免测试之间串引用；provenance.at 故意可改（正常化后不算节点变化）。
function baseNodes(at = '2026-11-24T00:00:00.000Z') {
  return [
    node('root', { type: 'root', parentId: null, provenance: { source: 'test', at } }),
    node('i1', { type: 'iteration', parentId: 'root', title: 'i1' }),
    node('i2', { type: 'iteration', parentId: 'root', title: 'i2' }),
    node('t1', { type: 'task', parentId: 'i1', title: 't1' }),
  ];
}

function readLog(home) {
  const p = treeEventsPath(home);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function writeLog(home, events) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(treeEventsPath(home), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
}

function readJson(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'tree.json'), 'utf8'));
}

function sha(abs) {
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}

function ev(seq, op, over = {}) {
  return { v: TREE_DELTA_VERSION, seq, rev: seq, at: '2026-11-24T00:00:00.000Z', op, nodeId: null, type: null, parentId: null, changed: [], ...over };
}

// ---------- 纯函数：diffTrees ----------

test('diffTrees：add/update/remove 按 nodeId 升序；update 列出变化的顶层字段（parentId 也算）', () => {
  const prev = {
    nodes: [
      node('a', { type: 'project', parentId: 'root', title: 'A' }),
      node('b', { type: 'task', parentId: 'a', title: 'B', status: 'pending' }),
      node('c', { type: 'task', parentId: 'a', title: 'C' }),
    ],
  };
  const next = {
    nodes: [
      node('a', { type: 'project', parentId: 'root', title: 'A' }),
      node('b', { type: 'task', parentId: 'root', title: 'B', status: 'done' }),
      node('d', { type: 'task', parentId: 'a', title: 'D' }),
    ],
  };
  const r = diffTrees(prev, next);
  assert.deepEqual(r.changes.map((c) => `${c.op}:${c.nodeId}`), ['update:b', 'remove:c', 'add:d'], '顺序 = nodeId 升序');
  assert.deepEqual(r.counts, { add: 1, update: 1, remove: 1 });
  assert.equal(r.total, 3);
  assert.equal(r.tooMany, false);
  const upd = r.changes.find((c) => c.nodeId === 'b');
  assert.deepEqual(upd.changed, ['parentId', 'status'], 'parentId 变化必须列出来');
  assert.equal(upd.parentId, 'root', 'add/update 的 parentId 取新节点');
  const rm = r.changes.find((c) => c.nodeId === 'c');
  assert.deepEqual(rm.changed, []);
  assert.equal(rm.parentId, 'a', 'remove 的 parentId 取旧节点（供子树过滤）');
});

test('diffTrees：provenance.at 是构建时刻、不算节点变化；provenance 其它键变了照实算', () => {
  const at = (v, atVal) => ({ nodes: [node('root', { type: 'root', provenance: { source: v, at: atVal } })] });
  assert.equal(diffTrees(at('test', 'A'), at('test', 'B')).total, 0, '只有 at 不同 = 没变');
  const changed = diffTrees(at('test', 'B'), at('other', 'B'));
  assert.equal(changed.total, 1);
  assert.deepEqual(changed.changes[0].changed, ['provenance']);
});

test('diffTrees：超过 maxChanges 标记 tooMany（>500 走快照兜底）', () => {
  const next = { nodes: Array.from({ length: TREE_DELTA_MAX_CHANGES + 1 }, (_, i) => node(`n:${String(i).padStart(4, '0')}`)) };
  const r = diffTrees({ nodes: [] }, next);
  assert.equal(r.total, TREE_DELTA_MAX_CHANGES + 1);
  assert.equal(r.tooMany, true);
  assert.equal(diffTrees({ nodes: [] }, { nodes: next.nodes.slice(0, TREE_DELTA_MAX_CHANGES) }).tooMany, false, `恰好 ${TREE_DELTA_MAX_CHANGES} 条仍走 delta`);
});

// ---------- 写者：writeTree 维护 seq/rev 与日志 ----------

test('writeTree：首写只落一条 snapshot；之后 add/update/parent/remove 逐条 delta，seq/rev 单调且同批共享 rev', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  const w1 = await writeTree(mkTree(baseNodes()), { home, commit: false });
  assert.equal(w1.ok, true, JSON.stringify(w1.error || w1));
  assert.equal(w1.delta.mode, 'snapshot');
  assert.equal(w1.delta.reason, 'initial');
  assert.equal(w1.delta.seq, 1);
  assert.equal(w1.delta.rev, 1);
  let log = readLog(home);
  assert.equal(log.length, 1);
  assert.deepEqual(
    { v: log[0].v, op: log[0].op, seq: log[0].seq, rev: log[0].rev, nodeId: log[0].nodeId, changed: log[0].changed },
    { v: TREE_DELTA_VERSION, op: 'snapshot', seq: 1, rev: 1, nodeId: null, changed: [] },
  );
  let tree = readJson(home);
  assert.equal(tree.seq, 1);
  assert.equal(tree.rev, 1);
  assert.equal(tree.delta.log, TREE_DELTA_LOG_FILE);
  assert.equal(tree.delta.appended, 1);

  // ① update：状态变了
  const n2 = baseNodes();
  n2.find((n) => n.id === 't1').status = 'running';
  const w2 = await writeTree(mkTree(n2, '2026-11-24T00:01:00.000Z'), { home, commit: false });
  assert.equal(w2.delta.mode, 'delta');
  log = readLog(home);
  assert.equal(log.length, 2);
  assert.deepEqual({ op: log[1].op, nodeId: log[1].nodeId, changed: log[1].changed, seq: log[1].seq, rev: log[1].rev },
    { op: 'update', nodeId: 't1', changed: ['status'], seq: 2, rev: 2 });

  // ② add：新节点
  const n3 = [...n2, node('t2', { type: 'task', parentId: 'i1', title: 't2' })];
  const w3 = await writeTree(mkTree(n3, '2026-11-24T00:02:00.000Z'), { home, commit: false });
  assert.equal(w3.delta.mode, 'delta');
  log = readLog(home);
  const e3 = log[2];
  assert.deepEqual({ op: e3.op, nodeId: e3.nodeId, type: e3.type, parentId: e3.parentId, changed: e3.changed, seq: e3.seq, rev: e3.rev },
    { op: 'add', nodeId: 't2', type: 'task', parentId: 'i1', changed: [], seq: 3, rev: 3 });

  // ③ 换父：t1 从 i1 挪到 i2
  const n4 = n3.map((n) => (n.id === 't1' ? { ...n, parentId: 'i2' } : n));
  await writeTree(mkTree(n4, '2026-11-24T00:03:00.000Z'), { home, commit: false });
  log = readLog(home);
  assert.deepEqual({ op: log[3].op, nodeId: log[3].nodeId, changed: log[3].changed, seq: log[3].seq, rev: log[3].rev },
    { op: 'update', nodeId: 't1', changed: ['parentId'], seq: 4, rev: 4 });

  // ④ 同批两条变更：删 i2 + 把 t1 挪回 i1；事件按 nodeId 升序（i2 先、t1 后），共享 rev=5
  const n5 = n4.filter((n) => n.id !== 'i2').map((n) => (n.id === 't1' ? { ...n, parentId: 'i1' } : n));
  const w5 = await writeTree(mkTree(n5, '2026-11-24T00:04:00.000Z'), { home, commit: false });
  assert.equal(w5.delta.appended, 2);
  assert.equal(w5.delta.seq, 6);
  log = readLog(home);
  assert.deepEqual(log.slice(4).map((e) => `${e.op}:${e.nodeId}:${e.seq}:${e.rev}`), ['remove:i2:5:5', 'update:t1:6:5']);
  tree = readJson(home);
  assert.equal(tree.seq, 6);
  assert.equal(tree.rev, 5);

  // seq 全局唯一、严格递增；rev 单调
  const seqs = log.map((e) => e.seq);
  assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length, 'seq 不许重复');
  const revs = log.map((e) => e.rev);
  assert.deepEqual(revs, revs.slice().sort((a, b) => a - b));
});

test('writeTree：无节点变化不追加事件、不推进 seq/rev（generatedAt / provenance.at 变了也不算）', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  await writeTree(mkTree(baseNodes('2026-11-24T00:00:00.000Z')), { home, commit: false });
  const logAbs = treeEventsPath(home);
  const before = { json: sha(path.join(home, 'tree.json')), log: sha(logAbs), lines: readLog(home).length };
  const w = await writeTree(mkTree(baseNodes('2026-11-24T09:09:09.000Z'), '2026-11-24T09:09:09.000Z'), { home, commit: false });
  assert.equal(w.ok, true);
  assert.equal(w.delta.mode, 'none');
  assert.equal(w.delta.appended, 0);
  assert.equal(w.delta.seq, 1, 'seq 不前移');
  assert.equal(w.delta.rev, 1, 'rev 不前移');
  assert.equal(sha(logAbs), before.log, '日志一个字节都不许动');
  assert.equal(readLog(home).length, before.lines);
  const tree = readJson(home);
  assert.equal(tree.seq, 1);
  assert.equal(tree.rev, 1);
  assert.equal(tree.generatedAt, '2026-11-24T09:09:09.000Z', 'tree.json 照常重写（generatedAt 会变）');
  assert.notEqual(sha(path.join(home, 'tree.json')), before.json);
});

test('writeTree：单批 >500 变更只落一条 snapshot 标记（不把全树写进日志）', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  await writeTree(mkTree(baseNodes()), { home, commit: false });
  const many = baseNodes();
  for (let i = 0; i < TREE_DELTA_MAX_CHANGES + 1; i += 1) many.push(node(`x:${String(i).padStart(4, '0')}`, { parentId: 'i1' }));
  const w = await writeTree(mkTree(many), { home, commit: false });
  assert.equal(w.ok, true);
  assert.equal(w.delta.mode, 'snapshot');
  assert.equal(w.delta.reason, 'too_many_changes');
  assert.equal(w.delta.appended, 1, '一批 501 条变更只写一行');
  assert.equal(w.delta.seq, 2);
  assert.equal(w.delta.rev, 2);
  assert.equal(w.delta.counts.add, TREE_DELTA_MAX_CHANGES + 1);
  const log = readLog(home);
  assert.equal(log.length, 2);
  assert.equal(log[1].op, 'snapshot');
  assert.equal(log[1].reason, 'too_many_changes');
  assert.equal(log[1].nodeId, null);
  const tree = readJson(home);
  assert.equal(tree.seq, 2);
  assert.equal(tree.counts.total, many.length, 'tree.json 仍是全树');
});

test('增量日志写不进去：结构化 TREE_DELTA_LOG_FAILED，tree.json 原封不动（不宣称成功）', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  await writeTree(mkTree(baseNodes()), { home, commit: false });
  const jsonAbs = path.join(home, 'tree.json');
  const before = sha(jsonAbs);
  // 把日志换成同名目录：appendFileSync 必然失败（EISDIR/EPERM）
  fs.rmSync(treeEventsPath(home));
  fs.mkdirSync(treeEventsPath(home));
  const changed = baseNodes();
  changed.find((n) => n.id === 't1').status = 'done';
  const w = await writeTree(mkTree(changed), { home, commit: false });
  assert.equal(w.ok, false);
  assert.equal(w.error.code, 'TREE_DELTA_LOG_FAILED');
  assert.ok(w.error.next, '错误要给人下一步');
  assert.equal(w.delta.mode, 'failed');
  assert.equal(sha(jsonAbs), before, '日志没写成，tree.json 不许改');
  assert.equal(readJson(home).seq, 1);
});

test('TREE_HOME/.gitignore 记录 tree-events.jsonl（派生事件流不入库）；README 有 seq/rev 行', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  await writeTree(mkTree(baseNodes()), { home, commit: false });
  const ignore = fs.readFileSync(path.join(home, '.gitignore'), 'utf8');
  assert.match(ignore, new RegExp(`^${TREE_DELTA_LOG_FILE}$`, 'm'));
  assert.match(ignore, /^\.lock$/m, '原有排除项保留');
  const readme = fs.readFileSync(path.join(home, 'README.md'), 'utf8');
  assert.match(readme, /增量事件流：seq 1 · rev 1/);
});

// ---------- 读侧：readTreeEvents / planTreeResume ----------

test('readTreeEvents：只读、按 since 过滤、半截行不读、firstSeq/lastSeq 可判缺口', (t) => {
  const home = tmpHome(t);
  writeLog(home, [ev(1, 'snapshot'), ev(2, 'add', { nodeId: 'a', type: 'task' }), ev(3, 'update', { nodeId: 'a', changed: ['status'] }), ev(4, 'remove', { nodeId: 'a', parentId: 'i1' })]);
  fs.appendFileSync(treeEventsPath(home), '{"v":"tree-delta-v0","seq":5', 'utf8'); // 另一个进程写了半截
  const all = readTreeEvents(home, { since: 0 });
  assert.equal(all.ok, true);
  assert.equal(all.exists, true);
  assert.deepEqual(all.events.map((e) => e.seq), [1, 2, 3, 4], '半截行不算事件');
  assert.equal(all.firstSeq, 1);
  assert.equal(all.lastSeq, 4);
  assert.equal(all.truncated, false);
  const after = readTreeEvents(home, { since: 2 });
  assert.deepEqual(after.events.map((e) => e.seq), [3, 4]);
  const none = readTreeEvents(path.join(home, 'no-such-home'), { since: 0 });
  assert.equal(none.exists, false);
  assert.equal(none.events.length, 0);
});

test('planTreeResume：连续 → 补 delta；超前/缺口/太旧/快照标记/日志落后 → 快照', (t) => {
  const home = tmpHome(t);
  writeLog(home, [ev(1, 'add', { nodeId: 'a' }), ev(2, 'update', { nodeId: 'a', changed: ['status'] }), ev(3, 'remove', { nodeId: 'a', parentId: 'i1' }), ev(4, 'add', { nodeId: 'b' })]);
  const log = readTreeEvents(home, { since: 2 });

  const ok = planTreeResume({ treeSeq: 4, since: 2, log });
  assert.equal(ok.mode, 'deltas');
  assert.deepEqual(ok.events.map((e) => e.seq), [3, 4]);

  assert.equal(planTreeResume({ treeSeq: 4, since: 4, log }).reason, 'up-to-date');
  assert.equal(planTreeResume({ treeSeq: 4, since: 5, log }).reason, 'since-ahead');
  assert.equal(planTreeResume({ treeSeq: 4, since: 2, log: { exists: false, events: [] } }).reason, 'log-missing');

  // 日志里出现 snapshot 标记：必须改用当前 tree.json 做快照，不能把标记当事件补
  writeLog(home, [ev(1, 'snapshot', { reason: 'initial' }), ev(2, 'add', { nodeId: 'a' }), ev(3, 'add', { nodeId: 'b' })]);
  assert.equal(planTreeResume({ treeSeq: 3, since: 0, log: readTreeEvents(home, { since: 0 }) }).reason, 'log-snapshot-marker');
  assert.equal(planTreeResume({ treeSeq: 3, since: 2, log: readTreeEvents(home, { since: 2 }) }).mode, 'deltas', 'since 已经在标记之后 → 正常补 delta');

  // 日志落后于树（tree.json 比日志新）：不敢补，发快照
  assert.equal(planTreeResume({ treeSeq: 5, since: 2, log }).reason, 'log-behind-tree');

  // 断号：1,2,4（缺 3）
  writeLog(home, [ev(1, 'add', { nodeId: 'a' }), ev(2, 'update', { nodeId: 'a' }), ev(4, 'add', { nodeId: 'b' })]);
  assert.equal(planTreeResume({ treeSeq: 4, since: 1, log: readTreeEvents(home, { since: 1 }) }).reason, 'log-gap');

  // 太旧：只读日志尾部，since 落在被裁掉的部分
  const long = Array.from({ length: 40 }, (_, i) => ev(i + 1, 'add', { nodeId: `n:${String(i).padStart(3, '0')}`, changed: [] }));
  writeLog(home, long);
  const tailLog = readTreeEvents(home, { since: 0, maxBytes: 200 });
  assert.equal(tailLog.truncated, true);
  assert.ok(tailLog.firstSeq > 1, '只读到尾部');
  assert.equal(planTreeResume({ treeSeq: 40, since: 0, log: tailLog }).reason, 'gap-too-old');
});

test('读者不推进 seq：loadTree / readTreeEvents 前后 tree.json 与日志哈希不变', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  await writeTree(mkTree(baseNodes()), { home, commit: false });
  const prevHome = process.env.AGENT_LINK_TREE_HOME;
  process.env.AGENT_LINK_TREE_HOME = home;
  t.after(() => { if (prevHome === undefined) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevHome; });
  const before = { json: sha(path.join(home, 'tree.json')), log: sha(treeEventsPath(home)) };
  const a = await loadTree({ withGit: false });
  const b = await loadTree({ withGit: false });
  assert.equal(a.tree.meta.source, 'tree.json');
  assert.equal(b.tree.seq, 1);
  readTreeEvents(home, { since: 0 });
  readTreeEvents(home, { since: 999 });
  assert.equal(sha(path.join(home, 'tree.json')), before.json, '读者不许改 tree.json');
  assert.equal(sha(treeEventsPath(home)), before.log, '读者不许改日志');
});

test('旧版 tree.json（没有 seq/rev）：按 seq=0/rev=0 起算，下一次写从 1 开始', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(home, { recursive: true });
  // 模拟 T2b 之前的半棵树（无 seq/rev，节点还很少）
  fs.writeFileSync(path.join(home, 'tree.json'), `${JSON.stringify({ version: 1, generatedAt: '2026-11-20T00:00:00.000Z', counts: { total: 1 }, roots: ['root'], nodes: [node('root', { type: 'root' })] }, null, 2)}\n`, 'utf8');
  const w = await writeTree(mkTree(baseNodes()), { home, commit: false });
  assert.equal(w.ok, true);
  assert.equal(w.delta.mode, 'delta', '有旧树 → 按 diff 走 delta（不是首写快照）');
  assert.equal(w.delta.seq, w.delta.appended, 'seq 从 1 起');
  assert.equal(w.delta.rev, 1);
  assert.equal(readJson(home).seq, w.delta.seq);
});

test('写入口（tree-store）是唯一推进 seq 的路径：addTaskEntry 成功 → tree.seq/rev 前进，响应与 tree.json 一致', { skip: NO_GIT, timeout: 60000 }, async (t) => {
  const home = tmpHome(t);
  const base = path.dirname(home);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const prev = {
    home: process.env.AGENT_LINK_HOME,
    tree: process.env.AGENT_LINK_TREE_HOME,
    repo: process.env.AGENT_LINK_REPO,
    reg: process.env.AGENT_LINK_REGISTRY_MD,
  };
  process.env.AGENT_LINK_HOME = base;
  process.env.AGENT_LINK_TREE_HOME = home;
  process.env.AGENT_LINK_REPO = repo;
  process.env.AGENT_LINK_REGISTRY_MD = path.join(base, 'no-registry.md'); // 隔离：不读真实 registry
  t.after(() => {
    for (const [k, v] of [['AGENT_LINK_HOME', prev.home], ['AGENT_LINK_TREE_HOME', prev.tree], ['AGENT_LINK_REPO', prev.repo], ['AGENT_LINK_REGISTRY_MD', prev.reg]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const store = await import('#core/tree-store.mjs');
  const a = await store.addTaskEntry({ project: '增量项目', title: '第一笔', createdBy: 'tester' });
  assert.equal(a.ok, true, JSON.stringify(a.error || {}));
  const tree1 = readJson(home);
  assert.ok(tree1.seq >= 1);
  assert.equal(tree1.seq, a.tree.seq, '响应里的 seq 必须等于 tree.json 里的 seq');
  assert.equal(tree1.rev, a.tree.rev);
  const s1 = tree1.seq;
  const r1 = tree1.rev;
  const b = await store.addTaskEntry({ project: '增量项目', title: '第二笔', createdBy: 'tester' });
  assert.equal(b.ok, true, JSON.stringify(b.error || {}));
  const tree2 = readJson(home);
  assert.ok(tree2.seq > s1, '第二笔必须推进 seq');
  assert.ok(tree2.rev > r1, '第二笔必须推进 rev');
  // 日志尾 = tree.seq（写者与日志一致；读者没有任何机会在这里插一脚）
  const log = readLog(home);
  assert.equal(log[log.length - 1].seq, tree2.seq);
  assert.equal(log[log.length - 1].rev, tree2.rev);
});
test('§5.4 日志领先 tree.json（上次 tree.json 没写成）：下一次写从日志尾续 seq，绝不复用号段', { skip: NO_GIT }, async (t) => {
  const home = tmpHome(t);
  const w1 = await writeTree(mkTree(baseNodes()), { home, commit: false });
  assert.equal(w1.ok, true, JSON.stringify(w1.error || {}));
  const tree1 = readJson(home);
  const log1 = readLog(home);
  assert.equal(log1[log1.length - 1].seq, tree1.seq);

  // 手工把日志推进到 tree.seq 之后（模拟"日志追加成功、tree.json 写盘失败"留下的领先态）。
  const last = log1[log1.length - 1];
  const extras = [1, 2, 3].map((i) => ({
    v: TREE_DELTA_VERSION, seq: last.seq + i, rev: last.rev, at: '2026-11-25T00:00:00.000Z',
    op: 'add', nodeId: `ghost${i}`, type: 'task', parentId: 'i1', changed: ['title'],
  }));
  fs.appendFileSync(treeEventsPath(home), `${extras.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const logAhead = readLog(home);
  const lastSeqAhead = logAhead[logAhead.length - 1].seq;
  assert.ok(lastSeqAhead > tree1.seq, '构造日志领先态失败');

  // 下一次真实写入：seq 必须从日志尾起算（baseSeq = max(tree.seq, logTail.lastSeq)）。
  const nodes2 = baseNodes();
  nodes2.push(node('t5', { type: 'task', parentId: 'i2', title: 't5' }));
  const w2 = await writeTree(mkTree(nodes2), { home, commit: false });
  assert.equal(w2.ok, true, JSON.stringify(w2.error || {}));
  assert.equal(w2.delta.mode, 'delta');
  assert.equal(w2.delta.appended, 1, '相对 tree.json 只有一个新节点');
  assert.equal(w2.delta.seq, lastSeqAhead + w2.delta.appended, 'seq 从日志尾续，不复用领先号段');
  const tree2 = readJson(home);
  assert.equal(tree2.seq, w2.delta.seq);
  const log2 = readLog(home);
  assert.equal(log2[log2.length - 1].seq, tree2.seq, '日志尾与 tree.json 一致');
  const seqs = log2.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '日志 seq 单调不回退');
});
