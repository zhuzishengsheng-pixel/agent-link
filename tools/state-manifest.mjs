#!/usr/bin/env node
// state-manifest.mjs —— 生成 Git/运行态可复原清单；只读，不包含 token 或消息正文。
// 清单默认写到 Git 之外的 handover 目录：它记录的 HEAD 就是生成时的真实 HEAD，
// 不会再出现“清单提交在自己记录的 HEAD 之后”的自引用偏差。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
const TREE = path.resolve(process.env.AGENT_LINK_TREE_HOME || path.join(HOME, 'project-tree'));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}
function git(repo, args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return { code: r.status, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim() };
}
function sha12(p) {
  try {
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(65536);
    let n;
    while ((n = fs.readSync(fd, b, 0, b.length, null)) > 0) h.update(b.subarray(0, n));
    fs.closeSync(fd);
    return h.digest('hex').slice(0, 12);
  } catch { return null; }
}
function statFile(p) {
  try { const s = fs.statSync(p); return { path: p, bytes: s.size, mtime: s.mtime.toISOString(), sha12: sha12(p) }; }
  catch { return { path: p, missing: true }; }
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
async function getJson(url, timeoutMs = 3000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, http: r.status };
    const j = await r.json();
    return { ok: true, http: r.status, json: j };
  } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 160) }; }
}
function pidInfo(name) {
  const p = path.join(HOME, 'run', `${name}.pid`);
  const j = readJson(p);
  const pid = j && Number.isInteger(j.pid) ? j.pid : null;
  if (!pid) return { pid: null, alive: false };
  try { process.kill(pid, 0); return { pid, alive: true }; } catch { return { pid, alive: false }; }
}
function gitInfo(repo) {
  return {
    root: repo,
    branch: git(repo, ['branch', '--show-current']).stdout || null,
    head: git(repo, ['rev-parse', 'HEAD']).stdout || null,
    describe: git(repo, ['describe', '--tags', '--always']).stdout || null,
    status: git(repo, ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean),
    remotes: git(repo, ['remote', '-v']).stdout || null,
  };
}

const tree = readJson(path.join(TREE, 'tree.json'));
const tasks = tree && Array.isArray(tree.nodes) ? tree.nodes.filter((n) => n.type === 'task') : [];
const treeCounts = {
  tasks: tasks.length,
  accepted: tasks.filter((n) => n.acceptance && n.acceptance.status === 'accepted').length,
  archived: tasks.filter((n) => n.acceptance && n.acceptance.status === 'archived').length,
  reviewed: tasks.filter((n) => n.acceptance && n.acceptance.status === 'reviewed').length,
  legacy: tasks.filter((n) => n.status === 'done' && !n.delivery && !n.acceptance).length,
};
const ports = {
  hub: Number(process.env.AGENT_LINK_MCP_PORT || 18891),
  panel: Number(process.env.PANEL_PORT || 18890),
  client: Number(process.env.CLIENT_PORT || 8780),
};
const live = {
  hub: await getJson(`http://127.0.0.1:${ports.hub}/health`),
  panel: await getJson(`http://127.0.0.1:${ports.panel}/api/index`),
  client: await getJson(`http://127.0.0.1:${ports.client}/api/health`),
};
const liveSummary = live.panel.ok && live.panel.json ? {
  peers: live.panel.json.peerCount,
  projects: live.panel.json.projectCount,
  tasks: live.panel.json.taskCount,
  attention: live.panel.json.attentionCount,
  approvals: live.panel.json.approvalCount,
} : null;
const codeGit = gitInfo(ROOT);
const treeGit = gitInfo(TREE);
const doc = {
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  host: os.hostname(),
  codeGit,
  treeGit,
  treeCounts,
  live: {
    ports,
    hub: { ok: live.hub.ok, http: live.hub.http || null },
    panel: { ok: live.panel.ok, http: live.panel.http || null, summary: liveSummary },
    client: { ok: live.client.ok, http: live.client.http || null },
    processes: { hub: pidInfo('hub'), panel: pidInfo('panel'), client: pidInfo('client'), mailWaker: pidInfo('mail-waker'), resumeWatch: pidInfo('resume-watch'), bridgeWatch: pidInfo('bridge-watch'), effectRunner: pidInfo('effect-runner') },
  },
  keyFiles: {
    entries: statFile(path.join(TREE, 'entries.jsonl')),
    tree: statFile(path.join(TREE, 'tree.json')),
    approvals: statFile(path.join(TREE, 'approvals.json')),
    deliveryLedger: statFile(path.join(HOME, 'log', 'delivery.jsonl')),
    controlState: statFile(path.join(HOME, 'run', 'control-state.json')),
    effects: statFile(path.join(HOME, 'run', 'effects.json')),
    sourceEvents: statFile(path.join(HOME, 'log', 'source-events.jsonl')),
  },
  note: '只读外部清单；不含 token、密码或消息正文。清单不入 Git，因此 codeGit.head 就是生成时的真实 HEAD。Git 无 remote 时，bundle/zip 是异地备份前提。',
};
const stamp = doc.generatedAt.replace(/[:.]/g, '-');
const defaultOut = path.join(ROOT, '..', 'handover', 'state-manifests', `STATE-MANIFEST-${stamp}.json`);
const out = path.resolve(arg('--out') || defaultOut);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
process.stdout.write(JSON.stringify({ ok: true, path: out, codeHead: codeGit.head, codeDescribe: codeGit.describe, treeHead: treeGit.head, treeCounts, live: { hub: live.hub.ok, panel: live.panel.ok, client: live.client.ok } }, null, 2) + '\n');