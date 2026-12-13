// T2b（G-TREE-02）面板集成测试：GET /api/tree/events?since=<seq>[&node=<id>]
//   · 两个并发订阅者拿到同一串 seq（无重复、无丢失）；
//   · 三条写入（update / add / 换父）分别对应 delta；
//   · 游标太旧（since 超前）的客户端先收快照，之后能接着收 delta；
//   · node=<id> 只收该子树（含自身）的事件，快照也是子树；
//   · 旧 /api/events 行为不变（仍推整份 index）。
// 全程临时 HOME / TREE_HOME + 随机端口；不碰真实树、不重启服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeTree } from '#core/tree.mjs';

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(HERE, 'panel', 'server.mjs');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

function node(id, over = {}) {
  return { id, parentId: null, type: 'task', title: id, status: 'pending', ...over };
}

function mkTree(nodes, generatedAt = '2026-11-24T00:00:00.000Z') {
  return {
    version: 1,
    generatedAt,
    treeHome: '/tmp/t2b-panel',
    counts: { total: nodes.length, groups: 0, projects: 1, iterations: 2, tasks: nodes.length, done: 0, artifacts: 0, skills: 0, links: 0 },
    roots: ['root'],
    nodes,
  };
}

// root → i1/i2（轮次），t1 挂 i1
function baseNodes() {
  return [
    node('root', { type: 'root', parentId: null, provenance: { source: 'test', at: '2026-11-24T00:00:00.000Z' } }),
    node('i1', { type: 'iteration', parentId: 'root', title: 'i1' }),
    node('i2', { type: 'iteration', parentId: 'root', title: 'i2' }),
    node('t1', { type: 'task', parentId: 'i1', title: 't1' }),
  ];
}

function startPanel(home, treeHomeDir) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [SERVER], {
      env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHomeDir, PANEL_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 10000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, port }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

// 极简 SSE 客户端：按 \n\n 切块，只读 data: 行；收到的载荷进 state.events。
function openSse(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, headers: { accept: 'text/event-stream' } }, (res) => {
      const state = { events: [], status: res.statusCode, contentType: String(res.headers['content-type'] || '') };
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let at;
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const event = (block.match(/^event: (.+)$/m) || [])[1] || 'message';
          const dataLine = block.split(/\r?\n/).find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          try { state.events.push({ event, data: JSON.parse(dataLine.slice(6)) }); } catch { /* 半截/坏块跳过 */ }
        }
      });
      resolve({ req, res, state });
    });
    req.on('error', reject);
  });
}

async function waitFor(predicate, timeoutMs = 10000) {
  const started = Date.now();
  for (;;) {
    const v = predicate();
    if (v) return v;
    if (Date.now() - started >= timeoutMs) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const deltas = (state) => state.events.filter((e) => e.data && e.data.op !== 'snapshot');

test('T2b：两个订阅者收到同一串 seq（update/add/换父）；缺口客户端先快照再续推；node 只收子树', { skip: NO_GIT, timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-tree-events-'));
  const home = path.join(root, 'home');
  const treeHomeDir = path.join(home, 'project-tree');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(treeHomeDir, { recursive: true });
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理临时根 */ } });

  // 初始树 → seq=1（首写是 snapshot 标记）
  const w0 = await writeTree(mkTree(baseNodes()), { home: treeHomeDir, commit: false });
  assert.equal(w0.ok, true, JSON.stringify(w0.error || w0));
  assert.equal(w0.delta.seq, 1);

  const { proc, port } = await startPanel(home, treeHomeDir);
  t.after(() => proc.kill());
  const opened = [];
  t.after(() => { for (const x of opened) { try { x.req.destroy(); } catch { /* ignore */ } } });

  const open = async (p) => { const c = await openSse(port, p); opened.push(c); return c; };

  // 旧 /api/events 不变：连上先给整份 index
  const indexSse = await open('/api/events');
  const firstIndex = await waitFor(() => indexSse.state.events.find((e) => e.event === 'index'));
  assert.ok(firstIndex.data.sourceRevision, '/api/events 仍推整份索引（载荷未变）');

  // 两个并发订阅者，从当前 seq=1 起听
  const a = await open('/api/tree/events?since=1');
  const b = await open('/api/tree/events?since=1');
  assert.match(a.state.contentType, /text\/event-stream/);
  assert.match(b.state.contentType, /text\/event-stream/);

  // 三条写入：update / add / 换父
  const n2 = baseNodes();
  n2.find((n) => n.id === 't1').status = 'running';
  await writeTree(mkTree(n2, '2026-11-24T00:01:00.000Z'), { home: treeHomeDir, commit: false }); // seq=2 update t1
  const n3 = [...n2, node('t2', { type: 'task', parentId: 'i1', title: 't2' })];
  await writeTree(mkTree(n3, '2026-11-24T00:02:00.000Z'), { home: treeHomeDir, commit: false }); // seq=3 add t2
  const n4 = n3.map((n) => (n.id === 't1' ? { ...n, parentId: 'i2' } : n));
  await writeTree(mkTree(n4, '2026-11-24T00:03:00.000Z'), { home: treeHomeDir, commit: false }); // seq=4 update t1（换父）

  await waitFor(() => deltas(a.state).length >= 3 && deltas(b.state).length >= 3);
  const seqA = deltas(a.state).map((e) => e.data.seq);
  const seqB = deltas(b.state).map((e) => e.data.seq);
  assert.deepEqual(seqA, [2, 3, 4], 'A 收到的 seq 序列');
  assert.deepEqual(seqB, [2, 3, 4], 'B 收到的 seq 序列与 A 相同（无重复、无丢失）');
  assert.deepEqual(deltas(a.state).map((e) => e.data), deltas(b.state).map((e) => e.data), '两个订阅者载荷逐条一致');

  const [u1, add1, u2] = deltas(a.state).map((e) => e.data);
  assert.deepEqual({ op: u1.op, nodeId: u1.nodeId, changed: u1.changed, rev: u1.rev, v: u1.v },
    { op: 'update', nodeId: 't1', changed: ['status'], rev: 2, v: 'tree-delta-v0' });
  assert.deepEqual({ op: add1.op, nodeId: add1.nodeId, type: add1.type, parentId: add1.parentId, changed: add1.changed },
    { op: 'add', nodeId: 't2', type: 'task', parentId: 'i1', changed: [] });
  assert.deepEqual({ op: u2.op, nodeId: u2.nodeId, changed: u2.changed }, { op: 'update', nodeId: 't1', changed: ['parentId'] });
  await waitFor(() => deltas(a.state).length === 3, 1500);
  assert.equal(deltas(a.state).length, 3, '不许重复推');

  // 缺口客户端：since 超前 → 快照（seq=4），之后接着收 delta（seq=5）
  const gap = await open('/api/tree/events?since=999');
  const gapSnap = await waitFor(() => gap.state.events.find((e) => e.data && e.data.op === 'snapshot'));
  assert.equal(gapSnap.data.seq, 4, '快照校准到当前 tree.seq');
  assert.equal(gapSnap.data.nodeId, null);
  assert.ok(Array.isArray(gapSnap.data.tree.nodes) && gapSnap.data.tree.nodes.length === baseNodes().length + 1, '快照带全树');

  const n5 = n4.map((n) => (n.id === 't2' ? { ...n, status: 'done' } : n));
  await writeTree(mkTree(n5, '2026-11-24T00:04:00.000Z'), { home: treeHomeDir, commit: false }); // seq=5 update t2
  const gapDelta = await waitFor(() => deltas(gap.state).find((e) => e.data.seq === 5));
  assert.equal(gapDelta.data.op, 'update');
  assert.equal(gapDelta.data.nodeId, 't2');
  assert.deepEqual(gapDelta.data.changed, ['status']);

  // node 过滤：快照是子树，之后只收该子树（含自身）的事件
  const sub = await open('/api/tree/events?node=i2');
  const subSnap = await waitFor(() => sub.state.events.find((e) => e.data && e.data.op === 'snapshot'));
  assert.equal(subSnap.data.nodeId, 'i2');
  assert.deepEqual(subSnap.data.tree.nodes.map((n) => n.id).sort(), ['i2', 't1'], '子树快照 = 自身 + 后代');
  assert.equal(subSnap.data.tree.counts.total, 2);
  assert.equal(subSnap.data.seq, 5);

  // 子树外（t2 再改一次）→ 不该收到；子树内（t1 改状态）→ 收到 seq=7
  const n6 = n5.map((n) => (n.id === 't2' ? { ...n, status: 'blocked' } : n));
  await writeTree(mkTree(n6, '2026-11-24T00:05:00.000Z'), { home: treeHomeDir, commit: false }); // seq=6 update t2（子树外）
  const n7 = n6.map((n) => (n.id === 't1' ? { ...n, status: 'done' } : n));
  await writeTree(mkTree(n7, '2026-11-24T00:06:00.000Z'), { home: treeHomeDir, commit: false }); // seq=7 update t1（子树内）
  const subDelta = await waitFor(() => deltas(sub.state).find((e) => e.data.seq === 7));
  assert.equal(subDelta.data.nodeId, 't1');
  assert.deepEqual(deltas(sub.state).map((e) => e.data.seq), [7], '子树外的事件不得推给 node=i2 的订阅者');

  // since 非法 → 400 JSON（不切 SSE）；node 不存在 → 404 JSON
  const bad = await fetch(`http://127.0.0.1:${port}/api/tree/events?since=abc`);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'BAD_INPUT');
  const missing = await fetch(`http://127.0.0.1:${port}/api/tree/events?node=no-such-node`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'NO_NODE');

  // /api/tree 仍可用且带新字段（向后兼容：旧字段一个不少）
  const all = await fetch(`http://127.0.0.1:${port}/api/tree`).then((x) => x.json());
  assert.equal(all.ok, true);
  assert.equal(all.seq, 7);
  assert.equal(all.rev, 7);
  assert.ok(Array.isArray(all.nodes) && all.nodes.some((n) => n.id === 't1'));
  assert.equal(all.counts.total, n7.length);
});