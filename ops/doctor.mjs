#!/usr/bin/env node
// doctor.mjs —— 自检与排障。回答"为什么打不开 / 为什么没数据 / 为什么卡"。
//
// 设计原则（对齐"状态诚实"）：
//   · 每项检查都带证据（端口/PID/文件大小/耗时），不写"正常"了事；
//   · 查不出来就写"证明不了"，不猜；
//   · 每个红项都给一条可执行的修复动作。
//
//   node doctor.mjs            完整体检
//   node doctor.mjs --json     机器可读
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));

const C = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m' };
const line = (s = '') => process.stdout.write(s + '\n');

function deployRecord() {
  try { return JSON.parse(fs.readFileSync(path.join(HOME, 'deploy.json'), 'utf8')); } catch { return null; }
}
const rec = deployRecord();
const ports = {
  panel: Number(process.env.PANEL_PORT || (rec && rec.panelPort) || 18890),
  client: Number(process.env.CLIENT_PORT || (rec && rec.clientPort) || 8780),
  hub: Number(process.env.AGENT_LINK_MCP_PORT || (rec && rec.hubPort) || 8791),
};

const findings = [];
function add(level, area, detail, fix = null, evidence = null) {
  findings.push({ level, area, detail, fix, evidence });
}

async function probe(url, timeoutMs = 4000) {
  const t0 = Date.now();
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const r = await fetch(url, { signal: ac.signal });
    clearTimeout(t);
    const body = await r.text();
    return { ok: r.ok, status: r.status, bytes: body.length, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, status: 0, error: e.name === 'AbortError' ? `超时 ${timeoutMs}ms` : e.message, ms: Date.now() - t0 };
  }
}

function pidOfPort(port) {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 8000 });
    for (const l of out.split(/\r?\n/)) {
      if (l.includes(`:${port} `) && /LISTEN/i.test(l)) {
        const parts = l.trim().split(/\s+/);
        return Number(parts[parts.length - 1]);
      }
    }
    return null;
  } catch { return null; }
}

function fileInfo(p) {
  try {
    const st = fs.statSync(p);
    return { exists: true, bytes: st.size, mtime: st.mtime.toISOString() };
  } catch { return { exists: false }; }
}

function dirCount(p) {
  try { return fs.readdirSync(p).filter((n) => !n.startsWith('.')).length; } catch { return -1; }
}

// ---------------------------------------------------------------- 检查项

async function checkServices() {
  const targets = [
    ['panel', `http://127.0.0.1:${ports.panel}/api/index`],
    ['client', `http://127.0.0.1:${ports.client}/api/health`],
    ['hub', `http://127.0.0.1:${ports.hub}/health`],
  ];
  for (const [name, url] of targets) {
    const pid = pidOfPort(ports[name]);
    const r = await probe(url);
    if (r.ok) {
      add('ok', name, `:${ports[name]} 健康（${r.bytes}B / ${r.ms}ms，pid ${pid ?? '?'}）`, null, { pid, ms: r.ms });
      // 慢响应单独提示：面板聚合全树，超过 3 秒说明数据量或磁盘有问题
      if (r.ms > 3000) add('warn', name, `响应 ${r.ms}ms 偏慢（面板聚合数据量过大或磁盘慢）`, `node doctor.mjs 再查一次；持续偏慢可清理 project-tree 孤立节点`);
    } else if (pid) {
      // 端口在听但 HTTP 不通 —— 面板卡死的典型形态
      add('error', name, `:${ports[name]} 端口在监听（pid ${pid}）但 HTTP 无响应：${r.error}`, `node service.mjs stop && node service.mjs start（该进程可能卡死）`, { pid, error: r.error });
    } else {
      add('error', name, `:${ports[name]} 未监听：${r.error}`, `node service.mjs start`, { error: r.error });
    }
  }
}

function checkData() {
  const reg = path.join(HOME, 'registry.json');
  const ri = fileInfo(reg);
  if (!ri.exists) {
    add('warn', 'registry', 'registry.json 不存在（还没实例注册过，属正常初始状态）', '让任意 Agent 接入后会自动生成');
  } else {
    let instances = 0, sessions = 0;
    try {
      const j = JSON.parse(fs.readFileSync(reg, 'utf8'));
      const ins = j.instances || {};
      instances = Object.keys(ins).length;
      for (const v of Object.values(ins)) sessions += Object.keys((v && v.sessions) || {}).length;
    } catch (e) {
      add('error', 'registry', `registry.json 解析失败：${e.message}`, '备份后删除该文件，让 Agent 重新注册');
    }
    add('ok', 'registry', `${instances} 个实例 / ${sessions} 个会话（${ri.bytes}B）`, null, ri);
  }

  const mb = path.join(HOME, 'mailbox');
  const mbn = dirCount(mb);
  add(mbn >= 0 ? 'ok' : 'warn', 'mailbox', mbn >= 0 ? `${mbn} 个信箱文件` : 'mailbox 目录不存在');

  const tree = path.join(HOME, 'project-tree');
  const ti = fileInfo(path.join(tree, 'tree.json'));
  const ei = fileInfo(path.join(tree, 'entries.jsonl'));
  if (!ti.exists) {
    add('warn', 'tree', 'tree.json 不存在（活树还没建过）', 'node link.mjs tree 会按需重建');
  } else {
    let counts = null;
    try { counts = JSON.parse(fs.readFileSync(path.join(tree, 'tree.json'), 'utf8')).counts; } catch { /* 坏文件 */ }
    if (!counts) add('error', 'tree', 'tree.json 存在但解析失败', '备份后删除 tree.json 重建（entries.jsonl 是真源，不会丢数据）');
    else {
      add('ok', 'tree', `${counts.projects} 项目 / ${counts.total} 节点 / ${counts.tasks} 任务（tree ${ti.bytes}B）`, null, { counts });
      // 树比 entries 老太多 → 可能重建阻塞
      if (ei.exists && ti.mtime && ei.mtime) {
        const gap = new Date(ei.mtime) - new Date(ti.mtime);
        if (gap > 3600_000) add('warn', 'tree', `entries.jsonl 比 tree.json 新 ${Math.round(gap / 60000)} 分钟（树未重建）`, 'node link.mjs tree 触发重建');
      }
    }
  }

  const fe = fileInfo(path.join(tree, 'agent-file-events', 'events.jsonl'));
  if (fe.exists) add('ok', 'file-events', `变更账本 ${fe.bytes}B`, null, fe);
  else add('warn', 'file-events', '账本不存在（采集器还没记录过变更）', 'node service.mjs start 会起采集器');
}

async function checkProcs() {
  // 不用 wmic/tasklist 枚举命令行（Windows 11 常缺 wmic，tasklist 又无命令行），
  // 改读 run/*.pid 并核 PID 存活 + 端口 PID 反推，跨平台且准。
  const runDir = path.join(HOME, 'run');
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  let pids = [];
  try { pids = fs.readdirSync(runDir).filter((n) => n.endsWith('.pid')); } catch { /* 无 run 目录 */ }

  const named = {};
  for (const f of pids) {
    const name = f.replace(/\.pid$/, '');
    let pid = null;
    try { pid = Number(JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8')).pid); } catch { /* 坏 pidfile */ }
    if (pid && alive(pid)) named[name] = pid;
  }
  // 核心三个服务用端口反推（pidfile 未必都有）
  for (const [name, port] of [['hub', ports.hub], ['panel', ports.panel], ['client', ports.client]]) {
    const pid = pidOfPort(port);
    if (pid) named[name] = pid;
  }

  for (const [name, pid] of Object.entries(named)) {
    add('ok', 'process', `${name} 在跑（pid ${pid}）`);
  }
  // 只提示「该有但没有」的守护；disabled（默认关的 wb-notify/mail-waker）不算「该有」（2026-12-16 对齐 enabled 口径）。
  let wbOn = true;
  let mwOn = true;
  try {
    const svc = await import('../service.mjs');
    if (typeof svc.wbNotifyEnabled === 'function') wbOn = svc.wbNotifyEnabled();
    if (typeof svc.mailWakerEnabled === 'function') mwOn = svc.mailWakerEnabled();
  } catch { /* 读不到就按旧名单 */ }
  const expected = ['file-events-scan', 'bridge-watch'];
  if (wbOn) expected.push('wb-notify');
  if (mwOn) expected.push('mail-waker');
  for (const name of expected) {
    if (!named[name]) add('warn', 'process', `${name} 未在跑`, 'node service.mjs start（守护会一起拉起）');
  }
  if (Object.keys(named).length === 0) add('error', 'process', '没有任何服务进程', 'node install.mjs 或 node service.mjs start');
}

function checkEnv() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) add('error', 'env', `Node ${process.versions.node} 低于 20`, '升级 Node');
  else add('ok', 'env', `Node ${process.versions.node} / ${process.platform} ${process.arch}`);
  add('ok', 'env', `数据目录 ${HOME}`);
  add('ok', 'env', `端口 panel:${ports.panel} client:${ports.client} hub:${ports.hub}（来自 ${rec ? 'deploy.json' : '默认值'}）`);
}

// ---------------------------------------------------------------- 输出

async function main() {
  const asJson = process.argv.includes('--json');
  await checkEnv();
  await checkServices();
  checkData();
  await checkProcs();

  const errors = findings.filter((f) => f.level === 'error');
  const warns = findings.filter((f) => f.level === 'warn');

  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: errors.length === 0, home: HOME, ports, findings }, null, 2) + '\n');
    process.exitCode = errors.length ? 2 : 0;
    return;
  }

  line('');
  line(`${C.bold}Agent Link 体检${C.reset}  ${C.dim}${new Date().toISOString()}${C.reset}`);
  line(`${C.dim}${HOME}${C.reset}`);
  line('');
  for (const f of findings) {
    const mark = f.level === 'ok' ? `${C.green}✓${C.reset}` : f.level === 'warn' ? `${C.yellow}!${C.reset}` : `${C.red}✗${C.reset}`;
    line(`  ${mark} ${C.bold}${f.area}${C.reset}  ${f.detail}`);
    if (f.fix) line(`      ${C.cyan}→ ${f.fix}${C.reset}`);
  }
  line('');
  if (errors.length) {
    line(`${C.red}${C.bold}${errors.length} 个阻塞项${C.reset}，${warns.length} 个提示`);
    process.exitCode = 2;
  } else if (warns.length) {
    line(`${C.green}服务可用${C.reset}，${warns.length} 个提示（不影响使用）`);
  } else {
    line(`${C.green}${C.bold}全项通过${C.reset}`);
  }
  line('');
}

main().catch((e) => { process.stderr.write(`doctor 异常：${(e && e.stack) || e}\n`); process.exitCode = 1; });
