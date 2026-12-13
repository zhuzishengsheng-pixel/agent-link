#!/usr/bin/env node
// agent-link 整体状态：一处看到「项目/任务、信箱、用量、运行」四块。
//
// 为什么需要它：数据分散在 tree.json / mailbox/*.jsonl / usage/latest.json / run/ 四处，
// 每次要回答「现在什么状况」都得翻四个地方。这个脚本只读，不改任何东西。
//
// 用法：
//   node status.mjs           人类看的摘要
//   node status.mjs --json    机器读的结构
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
const args = process.argv.slice(2);
const wantJson = args.includes('--json');

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

/** 项目与任务：tree.json 是事件投影出来的产物，节点按 type 分类。 */
function collectTree() {
  const t = readJson(path.join(HOME, 'project-tree', 'tree.json'), { nodes: {} });
  const nodes = Object.values(t.nodes || {});
  const projects = nodes.filter((n) => /project/i.test(n.type || ''));
  const tasks = nodes.filter((n) => /task/i.test(n.type || ''));
  const byStatus = {};
  for (const n of tasks) byStatus[n.status || '?'] = (byStatus[n.status || '?'] || 0) + 1;
  const running = tasks
    .filter((n) => n.status === 'running')
    .map((n) => ({ id: n.id, title: n.title, assignee: n.assignee || null }))
    .slice(0, 8);
  // 接续点是否被填：acceptance / delivery 是空，就说明任务只记了标题
  const withAcceptance = tasks.filter((n) => n.acceptance).length;
  const withDelivery = tasks.filter((n) => n.delivery).length;
  return {
    projects: projects.length,
    projectNames: projects.map((p) => p.title).slice(0, 8),
    tasks: tasks.length,
    byStatus,
    running,
    withAcceptance,
    withDelivery,
  };
}

/** 信箱：一个收件人一个 jsonl。行数=历史条数，末条时间=最近活跃。 */
function collectMailbox() {
  const dir = path.join(HOME, 'mailbox');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { return { boxes: [], total: 0 }; }
  const boxes = [];
  for (const f of files) {
    const full = path.join(dir, f);
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    const lines = text.split('\n').filter((l) => l.trim());
    let lastAt = null, lastFrom = null, lastText = null;
    for (let i = lines.length - 1; i >= 0 && i > lines.length - 4; i -= 1) {
      try {
        const d = JSON.parse(lines[i]);
        if (d.at) {
          lastAt = d.at;
          lastFrom = d.from || null;
          lastText = String(d.text || '').slice(0, 40);
          break;
        }
      } catch { /* 跳过坏行 */ }
    }
    const name = f.replace(/\.jsonl$/, '').split('~')[0];
    boxes.push({ box: name, file: f, count: lines.length, lastAt, lastFrom, lastText, bytes: Buffer.byteLength(text) });
  }
  // 同一收件人的主文件与按会话细分的文件合并计数
  const merged = new Map();
  for (const b of boxes) {
    const cur = merged.get(b.box) || { box: b.box, count: 0, lastAt: null, lastFrom: null, lastText: null, files: 0 };
    cur.count += b.count;
    cur.files += 1;
    if (!cur.lastAt || String(b.lastAt || '') > String(cur.lastAt)) {
      cur.lastAt = b.lastAt; cur.lastFrom = b.lastFrom; cur.lastText = b.lastText;
    }
    merged.set(b.box, cur);
  }
  const list = [...merged.values()].sort((a, b) => b.count - a.count);
  return { boxes: list, total: list.reduce((a, b) => a + b.count, 0) };
}

/** 用量：优先用 Rust 内核产出的快照，没有就退回 JS 的。 */
function collectUsage() {
  const u = readJson(path.join(HOME, 'usage', 'latest.json'), null);
  if (!u) return null;
  return {
    collectedAt: u.collectedAt,
    sessions: u.totals?.sessions ?? null,
    active: u.totals?.active ?? null,
    credit: u.totals?.credit ?? null,
    switches: u.totals?.switches ?? null,
    topModels: (u.byModel || []).slice(0, 4).map((m) => ({ model: m.model, sessions: m.sessions, credit: m.credit })),
  };
}

/** 运行：run/ 下的 pid / restart 记录，判断服务是否还活着。 */
function collectRun() {
  const dir = path.join(HOME, 'run');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return { files: 0, alive: null }; }
  let alive = null;
  for (const f of files) {
    if (!/\.pid$/i.test(f)) continue;
    try {
      const pid = Number(fs.readFileSync(path.join(dir, f), 'utf8').trim());
      if (!Number.isFinite(pid)) continue;
      process.kill(pid, 0); // 只探活，不发信号
      alive = { pid, file: f };
      break;
    } catch { /* 进程不在 */ }
  }
  return { files: files.length, alive };
}

const tree = collectTree();
const mail = collectMailbox();
const usage = collectUsage();
const run = collectRun();

const snapshot = {
  at: new Date().toISOString(),
  home: HOME,
  tree,
  mailbox: mail,
  usage,
  run,
};

if (wantJson) {
  console.log(JSON.stringify(snapshot, null, 2));
  process.exit(0);
}

console.log('=== agent-link 整体状态 ===');
console.log(`时间 ${snapshot.at}  ·  数据 ${HOME}`);
console.log('');
console.log(`项目  ${tree.projects} 个${tree.projectNames.length ? '：' + tree.projectNames.join(' / ') : ''}`);
const st = Object.entries(tree.byStatus).map(([k, v]) => `${k} ${v}`).join('  ');
console.log(`任务  ${tree.tasks} 个（${st}）`);
console.log(`      接续点：acceptance ${tree.withAcceptance} 条 / delivery ${tree.withDelivery} 条  ${tree.withAcceptance + tree.withDelivery === 0 ? '← 基本没填' : ''}`);
if (tree.running.length) {
  console.log('      进行中：');
  for (const r of tree.running) console.log(`        · ${String(r.title || '').slice(0, 50)}${r.assignee ? '  @' + r.assignee : ''}`);
}
console.log('');
console.log(`信箱  共 ${mail.total} 条`);
for (const b of mail.boxes.slice(0, 8)) {
  const when = b.lastAt ? String(b.lastAt).slice(0, 16).replace('T', ' ') : '—';
  console.log(`      ${b.box.padEnd(20)} ${String(b.count).padStart(4)} 条   最后 ${when}  ${b.lastFrom ? '来自 ' + b.lastFrom : ''}`);
}
console.log('');
if (usage) {
  console.log(`用量  ${usage.sessions} 会话（在用 ${usage.active}） · credit ${usage.credit} · 切换 ${usage.switches} 次`);
  for (const m of usage.topModels) console.log(`      ${String(m.model).padEnd(24)} ${String(m.sessions).padStart(3)} 会话 · ${String(m.credit).padStart(9)} credit`);
  console.log(`      采集于 ${usage.collectedAt}`);
} else {
  console.log('用量  未采集（跑 node usage/collect.mjs）');
}
console.log('');
console.log(`服务  ${run.alive ? `在跑（pid ${run.alive.pid}）` : '未在跑'}   ·   run/ 下 ${run.files} 个文件`);
