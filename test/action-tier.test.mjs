// action-tier：行动分级 / 人工授权 / append-only 哈希链审计 的契约测试（正反例都覆盖）。
// 全部在临时 AGENT_LINK_HOME 里跑，绝不碰真实 ~/.agent-link。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';
import {
  classify, gate, gatePayload, hashArgs,
  decideApproval, listApprovals, verifyAuditChain, auditTail,
  auditPath, approvalsPath, treeHome,
} from '#protocol/action-tier.mjs';
import { createSession } from '#protocol/mcp-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL = path.join(__dirname, '..', 'panel', 'server.mjs');
const DEPLOY = path.join(__dirname, '..', 'ops', 'deploy.mjs');

function useHome(t, children = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-tier-'));
  const prev = {
    home: process.env.AGENT_LINK_HOME,
    tree: process.env.AGENT_LINK_TREE_HOME,
    ttl: process.env.AGENT_LINK_APPROVAL_TTL_MS,
  };
  process.env.AGENT_LINK_HOME = home;
  delete process.env.AGENT_LINK_TREE_HOME;
  delete process.env.AGENT_LINK_APPROVAL_TTL_MS;
  t.after(async () => {
    if (prev.home === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev.home;
    if (prev.tree === undefined) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prev.tree;
    if (prev.ttl === undefined) delete process.env.AGENT_LINK_APPROVAL_TTL_MS; else process.env.AGENT_LINK_APPROVAL_TTL_MS = prev.ttl;
    for (const child of children) await stopChild(child);
    removeTempDir(home);
  });
  return home;
}

function auditRecords(home) {
  const p = auditPath(treeHome());
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((s) => s.trim()).map((s) => JSON.parse(s));
}

function readStore(home) {
  const p = approvalsPath(treeHome());
  if (!fs.existsSync(p)) return { approvals: {} };
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function stopChild(child) {
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    if (result.error || result.status !== 0) child.kill();
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
  }
  let timer;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5000); });
  const gone = await Promise.race([exited.then(() => true), timedOut]);
  clearTimeout(timer);
  if (!gone) throw new Error(`panel child pid=${child.pid} 未在收尾期限内退出`);
}

async function startPanel(home, children) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [PANEL], {
      env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port) },
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(proc);
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 8000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, port, base: `http://127.0.0.1:${port}` }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

test('classify：每个动词落对档位；未知动词按 L5（fail-closed）', () => {
  const expected = {
    // L0 只读
    link_health: 0, link_onboard: 0, link_peers: 0, link_list: 0, link_inbox: 0, link_wait: 0,
    link_project_list: 0, link_task_list: 0, link_ownership_plan: 0,
    'panel.get': 0, 'service.status': 0, 'deploy.status': 0, 'deploy.access': 0, 'verify.run': 0,
    // L1 本机写
    link_register: 1, link_task_add: 1, link_task_update: 1, link_project_create: 1, link_iteration_add: 1,
    'panel.task': 1, 'tree.build': 1,
    // L2 操作/连接
    link_send: 2, 'panel.send': 2, 'client.connect': 2, 'client.tunnel': 2,
    'service.start': 2, 'service.stop': 2, 'service.restart': 2, 'router.native_send': 2,
    // L3 / L4 / L5
    link_interrupt: 3, 'deploy.install': 4, 'deploy.uninstall': 4, link_ownership_apply: 5,
  };
  for (const [verb, tier] of Object.entries(expected)) {
    const r = classify(verb, {});
    assert.equal(r.tier, tier, `${verb} 应为 L${tier}，实际 L${r.tier}`);
    assert.equal(r.unclassified, false, `${verb} 不应被判为未分级`);
  }
  const unknown = classify('mystery.high_risk');
  assert.equal(unknown.tier, 5);
  assert.equal(unknown.unclassified, true);
  assert.equal(unknown.requiresApproval, true);
  assert.equal(classify('').tier, 5);
  // 档位表本身：L3+ 才要授权
  assert.equal(classify('link_send', {}).requiresApproval, false);
  assert.equal(classify('link_interrupt', {}).requiresApproval, true);
});

test('L0–L2：无 approvalId 直接执行，审计 allow', async (t) => {
  const home = useHome(t);
  // TREE_HOME 还没建立时，L0 只读不凭空造目录（既有契约），审计标的 skipped；
  // 首次写/启停/授权会把 TREE_HOME 建起来，之后只读也入链。
  const fresh = await gate({ verb: 'link_health', args: { instance: 'linux' }, who: 'tester', exec: async () => ({ ok: true, healthy: true }) });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.audit.ok, false);
  assert.equal(fresh.audit.error.code, 'AUDIT_NOT_INITIALIZED');
  assert.equal(fs.existsSync(treeHome()), false, 'L0 不得创建 TREE_HOME');

  fs.mkdirSync(treeHome(), { recursive: true });
  let calls = 0;
  const l0 = await gate({ verb: 'link_health', args: { instance: 'linux' }, who: 'tester', exec: async () => { calls += 1; return { ok: true, healthy: true }; } });
  assert.equal(l0.ok, true);
  assert.equal(l0.result.healthy, true);
  assert.equal(l0.audit.ok, true);
  assert.equal(calls, 1);

  const l1 = await gate({ verb: 'link_task_add', args: { project: 'p:x', title: '一笔' }, who: 'tester', exec: async () => ({ ok: true, task: { id: 'p:x/i:y/e:z' } }) });
  assert.equal(l1.ok, true);
  assert.equal(l1.tier, 1);
  const payload = gatePayload(l1);
  assert.equal(payload.tier, 1);
  assert.equal(payload.task.id, 'p:x/i:y/e:z');
  assert.equal(payload.auditRef.seq, l1.audit.seq);

  const l2 = await gate({ verb: 'link_send', args: { to: 'linux', text: 'hi' }, who: 'tester', exec: async () => ({ ok: true, delivered: true }) });
  assert.equal(l2.ok, true);
  assert.equal(l2.tier, 2);

  const recs = auditRecords(treeHome());
  assert.equal(recs.length, 3);
  assert.deepEqual(recs.map((r) => r.decision), ['allow', 'allow', 'allow']);
  assert.deepEqual(recs.map((r) => r.tier), [0, 1, 2]);
  const chain = verifyAuditChain();
  assert.equal(chain.ok, true, JSON.stringify(chain.broken));
  assert.equal(chain.lines, 3);
});

test('L3：无 approvalId → NEEDS_APPROVAL、未执行、审计 pending', async (t) => {
  useHome(t);
  let calls = 0;
  const args = { instance: 'linux', session: 'sess-1' };
  const g = await gate({ verb: 'link_interrupt', args, who: 'robot', exec: async () => { calls += 1; return { ok: true, interrupted: true }; } });
  assert.equal(g.ok, false);
  assert.equal(g.error.code, 'NEEDS_APPROVAL');
  assert.equal(g.error.tier, 3);
  assert.match(g.error.approvalId, /^apv_/);
  assert.equal(calls, 0, '没有批准绝不能执行');
  assert.equal(g.audit.ok, true);

  const recs = auditRecords(treeHome());
  assert.equal(recs.length, 1);
  assert.equal(recs[0].decision, 'pending');
  assert.equal(recs[0].tier, 3);
  assert.equal(recs[0].approvalId, g.error.approvalId);
  assert.equal(recs[0].argsHash, hashArgs(args));

  const store = readStore(treeHome());
  assert.equal(store.approvals[g.error.approvalId].status, 'pending');
  assert.ok(Date.parse(store.approvals[g.error.approvalId].exp) > Date.now());

  const list = await listApprovals({ pendingOnly: true });
  assert.equal(list.ok, true);
  assert.equal(list.pending.length, 1);
  assert.equal(list.pending[0].approvalId, g.error.approvalId);
  assert.equal(list.pending[0].tierLabel, 'L3 打断（需授权）');
});

test('批准后带 approvalId 重试 → 执行、审计 executed、标 used', async (t) => {
  useHome(t);
  const args = { instance: 'linux', session: 'sess-2' };
  let calls = 0;
  const first = await gate({ verb: 'link_interrupt', args, who: 'robot', exec: async () => { calls += 1; return { ok: true }; } });
  const id = first.error.approvalId;

  const d = await decideApproval({ approvalId: id, decision: 'approve', by: 'human' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.approval.status, 'approved');
  assert.equal(d.approval.approvedBy, 'human');

  const retry = await gate({ verb: 'link_interrupt', args, who: 'robot', approvalId: id, exec: async () => { calls += 1; return { ok: true, interrupted: 'sess-2' }; } });
  assert.equal(retry.ok, true);
  assert.equal(retry.result.interrupted, 'sess-2');
  assert.equal(calls, 1, '批准后只执行一次');
  assert.equal(retry.approval.status, 'used');
  assert.equal(retry.audit.ok, true);

  const store = readStore(treeHome());
  assert.equal(store.approvals[id].status, 'used');
  const recs = auditRecords(treeHome());
  assert.deepEqual(recs.map((r) => r.decision), ['pending', 'approved', 'executed']);
  assert.deepEqual(recs.map((r) => r.seq), [1, 2, 3]);
  assert.equal(verifyAuditChain().ok, true);
});

test('反例：拒绝 → APPROVAL_DENIED，未执行', async (t) => {
  useHome(t);
  let calls = 0;
  const first = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', exec: async () => { calls += 1; return { ok: true }; } });
  const id = first.error.approvalId;
  const d = await decideApproval({ approvalId: id, decision: 'reject', by: 'human' });
  assert.equal(d.ok, true);
  assert.equal(d.approval.status, 'rejected');

  const retry = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', approvalId: id, exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(retry.ok, false);
  assert.equal(retry.error.code, 'APPROVAL_DENIED');
  assert.equal(calls, 0);
  const recs = auditRecords(treeHome());
  assert.deepEqual(recs.map((r) => r.decision), ['pending', 'rejected', 'error']);
  assert.equal(recs[2].result.code, 'APPROVAL_DENIED');
});

test('反例：参数被改 → APPROVAL_MISMATCH，未执行', async (t) => {
  useHome(t);
  let calls = 0;
  const first = await gate({ verb: 'link_interrupt', args: { instance: 'a', session: 's1' }, who: 'r', exec: async () => { calls += 1; return { ok: true }; } });
  const id = first.error.approvalId;
  await decideApproval({ approvalId: id, decision: 'approve' });
  const retry = await gate({ verb: 'link_interrupt', args: { instance: 'b', session: 's1' }, who: 'r', approvalId: id, exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(retry.error.code, 'APPROVAL_MISMATCH');
  assert.equal(calls, 0);
  assert.equal(readStore(treeHome()).approvals[id].status, 'approved', '参数不符不能烧掉批准');
});

test('反例：未知 approvalId / 重放(used) → 结构化拒绝', async (t) => {
  useHome(t);
  let calls = 0;
  const unknown = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', approvalId: 'apv_nope', exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(unknown.error.code, 'APPROVAL_UNKNOWN');
  assert.equal(calls, 0);

  const first = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', exec: async () => { calls += 1; return { ok: true }; } });
  const id = first.error.approvalId;
  await decideApproval({ approvalId: id, decision: 'approve' });
  const ok1 = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', approvalId: id, exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(ok1.ok, true);
  const replay = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', approvalId: id, exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(replay.error.code, 'APPROVAL_USED');
  assert.equal(calls, 1, '重放不能再执行');
});

test('反例：过期 → APPROVAL_EXPIRED，未执行', async (t) => {
  useHome(t);
  process.env.AGENT_LINK_APPROVAL_TTL_MS = '150';
  let calls = 0;
  const first = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', exec: async () => { calls += 1; return { ok: true }; } });
  const id = first.error.approvalId;
  const d = await decideApproval({ approvalId: id, decision: 'approve' });
  assert.equal(d.ok, true);
  await new Promise((r) => setTimeout(r, 260));
  const retry = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', approvalId: id, exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(retry.error.code, 'APPROVAL_EXPIRED');
  assert.equal(calls, 0);
});

test('L4 deploy install：无 approvalId 不执行；批准后 executed', async (t) => {
  useHome(t);
  let installed = 0;
  const args = { home: 'x', method: 'auto' };
  const first = await gate({ verb: 'deploy.install', args, who: 'deploy-cli', exec: async () => { installed += 1; return { ok: true }; } });
  assert.equal(first.error.code, 'NEEDS_APPROVAL');
  assert.equal(first.error.tier, 4);
  assert.equal(installed, 0);
  await decideApproval({ approvalId: first.error.approvalId, decision: 'approve' });
  const retry = await gate({ verb: 'deploy.install', args, who: 'deploy-cli', approvalId: first.error.approvalId, exec: async () => { installed += 1; return { ok: true, installed: true }; } });
  assert.equal(retry.ok, true);
  assert.equal(installed, 1);
});

test('审计哈希链：逐行 prevHash 连接；篡改可检出', async (t) => {
  useHome(t);
  fs.mkdirSync(treeHome(), { recursive: true });
  for (const v of ['link_health', 'link_peers', 'link_inbox']) {
    await gate({ verb: v, args: {}, who: 'audit-test', exec: async () => ({ ok: true }) });
  }
  const okChain = verifyAuditChain();
  assert.equal(okChain.ok, true);
  assert.equal(okChain.lines, 3);
  let prev = '0'.repeat(64);
  for (const rec of auditRecords(treeHome())) {
    assert.equal(rec.prevHash, prev, '每行 prevHash 必须是上一行 hash');
    prev = rec.hash;
  }
  assert.equal(okChain.lastHash, prev);

  // 改第 2 行的 who：内容哈希必然对不上
  const p = auditPath(treeHome());
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((s) => s.trim());
  const rec = JSON.parse(lines[1]);
  rec.who = 'tampered';
  lines[1] = JSON.stringify(rec);
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8');
  const broken = verifyAuditChain();
  assert.equal(broken.ok, false);
  assert.equal(broken.broken.line, 2);
  assert.equal(broken.broken.reason, 'hash-mismatch');

  // 尾行还在、链本身没断：追加仍然允许（校验负责发现历史被改）
  const tail = auditTail(2);
  assert.equal(tail.records.length, 2);
});

test('fail-closed：审批/审计存储不可写时 L≥3 拒绝，L0 仍可用', async (t) => {
  const home = useHome(t);
  const blocker = path.join(home, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  process.env.AGENT_LINK_TREE_HOME = blocker;
  let calls = 0;
  const g = await gate({ verb: 'link_interrupt', args: { instance: 'a' }, who: 'r', exec: async () => { calls += 1; return { ok: true }; } });
  assert.equal(g.ok, false);
  assert.equal(calls, 0);
  assert.ok(['AUDIT_UNAVAILABLE', 'APPROVAL_STORE_LOCKED', 'TREE_LOCK_FAILED'].includes(g.error.code), g.error.code);

  // L0：审计失败只报告，动作照常
  const read = await gate({ verb: 'link_health', args: {}, who: 'r', exec: async () => ({ ok: true, healthy: true }) });
  assert.equal(read.ok, true);
  assert.equal(read.result.healthy, true);
  assert.equal(read.audit.ok, false);
  assert.ok(read.audit.error && read.audit.error.code);
});

test('MCP 分派口：工具都过闸门（L0 带 tier/auditRef；L3 返回 NEEDS_APPROVAL）', async (t) => {
  useHome(t);
  fs.mkdirSync(treeHome(), { recursive: true });
  const session = createSession({ configSnippet: { type: 'stdio' } });
  const peers = await session.callTool('link_peers', {});
  const p = JSON.parse(peers.content[0].text);
  assert.equal(p.ok, true);
  assert.equal(p.tier, 0);
  assert.ok(p.auditRef && p.auditRef.seq === 1);

  const interrupt = await session.callTool('link_interrupt', { instance: 'linux' });
  const i = JSON.parse(interrupt.content[0].text);
  assert.equal(i.ok, false);
  assert.equal(i.error.code, 'NEEDS_APPROVAL');
  assert.equal(i.tier, 3);
  assert.match(i.error.approvalId, /^apv_/);

  const unknown = await session.callTool('link_nope', {});
  const u = JSON.parse(unknown.content[0].text);
  assert.equal(u.error.code, 'UNKNOWN_TOOL');
});

test('面板：GET /api/approvals 列 pending；POST /api/approve 批准后带 id 重试成功', { timeout: 30000 }, async (t) => {
  const children = [];
  const home = useHome(t, children);
  const args = { instance: 'linux', session: 'panel-flow' };
  const first = await gate({ verb: 'link_interrupt', args, who: 'robot', exec: async () => ({ ok: true }) });
  const id = first.error.approvalId;

  const { base } = await startPanel(home, children);

  const listed = await fetch(`${base}/api/approvals`).then((x) => x.json());
  assert.equal(listed.ok, true);
  assert.equal(listed.pending.length, 1);
  assert.equal(listed.pending[0].approvalId, id);
  assert.equal(listed.chain.ok, true);
  assert.ok(listed.chain.lines >= 1);

  const idx = await fetch(`${base}/api/index`).then((x) => x.json());
  assert.equal(idx.ok, true);
  assert.equal(idx.approvalCount, 1);
  assert.equal(idx.approvals[0].approvalId, id);
  assert.equal(idx.tier, 0);
  assert.ok(idx.audit.records.length >= 1);

  const bad = await fetch(`${base}/api/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvalId: 'apv_nope', decision: 'approve' }) }).then((x) => x.json());
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'APPROVAL_UNKNOWN');

  const approved = await fetch(`${base}/api/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvalId: id, decision: 'approve' }) }).then((x) => x.json());
  assert.equal(approved.ok, true);
  assert.equal(approved.approval.status, 'approved');

  let executed = 0;
  const retry = await gate({ verb: 'link_interrupt', args, who: 'robot', approvalId: id, exec: async () => { executed += 1; return { ok: true, via: 'panel-approved' }; } });
  assert.equal(retry.ok, true);
  assert.equal(executed, 1);
  assert.equal(verifyAuditChain().ok, true);
  assert.deepEqual(
    auditRecords(treeHome()).map((r) => r.decision),
    ['pending', 'allow', 'allow', 'error', 'approved', 'executed'],
    'pending → 面板读(allow×2) → 未知 id(error) → approved → executed',
  );
});

test('deploy CLI：L4 无 approvalId → 不执行、打印 approvalId；待批准记录可被面板批准', { timeout: 30000 }, async (t) => {
  const home = useHome(t);
  const r = spawnSync(process.execPath, [DEPLOY, 'install', '--home', home, '--method', 'run-key'], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, AGENT_LINK_HOME: home },
  });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  assert.equal(r.status, 2, `应因需授权退出 2，实际 ${r.status}：${text}`);
  assert.match(text, /approvalId/);
  assert.match(text, /--approval/);
  assert.equal(fs.existsSync(path.join(home, 'deploy.json')), false, '没批准不能装');

  const ids = Object.keys(readStore(home).approvals);
  assert.equal(ids.length, 1);
  assert.equal(readStore(home).approvals[ids[0]].status, 'pending');
  const d = await decideApproval({ approvalId: ids[0], decision: 'approve', by: 'panel' });
  assert.equal(d.ok, true);
  assert.equal(d.approval.status, 'approved');
});