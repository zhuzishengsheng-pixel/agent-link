#!/usr/bin/env node
// install.mjs —— 从零到可用的一键部署。
//
// 目标：拿到整合包的人（只要机器有 Node >= 20）执行 `node install.mjs` 就能：
//   1. 检查 Node 版本
//   2. 建数据目录 ~/.agent-link
//   3. 检查端口占用
//   4. 拉起服务（hub / panel / client / 5 个守护）
//   5. 轮询健康检查，逐项打勾
//   6. 打开浏览器到主界面（client 8780；panel 18890 是数据内核）
//   7. 打印「怎么把 Agent 接进来」的可执行指引
//
// 幂等：重复执行会复用已在跑的服务。
// 安全：不装任何依赖、不改系统配置、不写注册表；只在自己的数据目录里初始化。
//
//   node install.mjs              完整安装 + 打开浏览器
//   node install.mjs --no-open    不自动开浏览器
//   node install.mjs --check      只做检查，不起服务
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { panelPort, clientPort, hubPort } from './service.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
// 端口只有一个真相源：service.mjs（env → deploy.json → 默认）。这里不自己定默认值。
// install 曾硬编码 18890/18891，而 service 旧的默认是 8790/8791：全新机器（无 deploy.json）上
// install 探测 18890、service 起在 8790，健康检查必失败。用 getter 是为了每次取都现读（start 之后可能变）。
// 现在 service 的默认已收口为 panel 18890（hub 仍兜底 8791），探测与启动两边同源。
const PANEL = { get port() { return panelPort(); } };
const CLIENT = { get port() { return clientPort(); } };
const HUB = { get port() { return hubPort(); } };
const args = new Set(process.argv.slice(2));
const opt = { noOpen: args.has('--no-open'), checkOnly: args.has('--check') };

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};
const say = (s = '') => process.stdout.write(s + '\n');
const ok = (s) => say(`  ${C.green}✓${C.reset} ${s}`);
const bad = (s) => say(`  ${C.red}✗${C.reset} ${s}`);
const warn = (s) => say(`  ${C.yellow}!${C.reset} ${s}`);
const step = (n, s) => say(`\n${C.bold}[${n}]${C.reset} ${s}`);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchOk(url, timeoutMs = 2000) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const r = await fetch(url, { signal: ac.signal });
    clearTimeout(t);
    return { ok: r.ok, status: r.status };
  } catch { return { ok: false, status: 0 }; }
}

async function waitHealthy(url, timeoutMs = 20000, label = '') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await fetchOk(url, 1500);
    if (r.ok) return true;
    await sleep(400);
  }
  return false;
}

function portInUse(port) {
  // 不依赖 PowerShell（部分环境被安全策略拦），用 netstat 兜底；失败就当未知。
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 8000 });
    return out.split(/\r?\n/).some((l) => l.includes(`:${port} `) && /LISTEN/i.test(l));
  } catch { return false; }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch { return false; }
}

function readPackage() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); }
  catch { return {}; }
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const pkg = readPackage();
  say('');
  say(`${C.cyan}${C.bold}Agent Link 安装向导${C.reset}  v${pkg.version || '?'}`);
  say(`${C.dim}目标：本机可用的多 Agent 通讯与项目管理底座${C.reset}`);
  say(`${C.dim}数据目录：${HOME}${C.reset}`);

  // [1] Node 版本
  step(1, '运行环境');
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    bad(`Node ${process.versions.node} 太低，需要 >= 20`);
    say(`     ${C.dim}下载：https://nodejs.org/zh-cn/download${C.reset}`);
    process.exit(1);
  }
  ok(`Node ${process.versions.node}（${process.execPath}）`);
  ok(`零外部依赖，无需 npm install`);

  // [2] 数据目录
  step(2, '数据目录');
  const dirs = ['', 'mailbox', 'run', 'log', 'projects', 'project-tree'];
  let created = 0;
  for (const d of dirs) {
    const p = path.join(HOME, d);
    if (!fs.existsSync(p)) { fs.mkdirSync(p, { recursive: true }); created += 1; }
  }
  ok(`${HOME} ${created ? `（新建 ${created} 个子目录）` : '（已存在）'}`);

  // [2b] 本地配置：只检查与提示。示例里是 <...> 占位，不能复制成默认值冒充可用配置。
  const configPairs = [
    ['config/agent-roots.json', 'config/agent-roots.example.json', '声明允许记账的项目根（必填）'],
    ['config/adapters.json', 'config/adapters.example.json', '各宿主投递能力（可空）'],
    ['config/harnesses/workbuddy.json', 'config/harnesses/workbuddy.json.example', 'WorkBuddy 宿主清单（按需）'],
    ['config/mesh-watches.json', 'config/mesh-watches.example.json', '本机实例监听目录（可空）'],
  ];
  const missingCfg = configPairs.filter(([dst]) => !fs.existsSync(path.join(ROOT, dst)));
  if (missingCfg.length) {
    warn('以下本机配置还没生成（示例是 <...> 占位，需按本机填写）：');
    for (const [dst, src, why] of missingCfg) say(`  cp ${src} ${dst}   # ${why}`);
  } else {
    ok('本机配置齐全');
  }

  // [3] 端口
  step(3, '端口检查');
  const ports = [
    ['panel', PANEL.port, '/api/index'],
    ['client', CLIENT.port, '/api/health'],
    ['hub', HUB.port, '/health'],
  ];
  const running = {};
  for (const [name, port, probePath] of ports) {
    const health = await fetchOk(`http://127.0.0.1:${port}${probePath}`, 2500);
    const alive = health.ok;
    running[name] = alive;
    if (alive) ok(`${name} :${port} 已在运行`);
    else if (portInUse(port)) warn(`${name} :${port} 被其它程序占用（不是本服务）`);
    else ok(`${name} :${port} 空闲，待启动`);
  }

  if (opt.checkOnly) {
    say('');
    say(`${C.dim}--check 模式，不启动服务。${C.reset}`);
    return;
  }

  // [4] 启动服务
  const allUp = running.panel && running.client && running.hub;
  if (allUp) {
    step(4, '启动服务');
    ok('三项服务都已在运行，跳过启动');
  } else {
    step(4, '启动服务');
    say(`  ${C.dim}执行 service.mjs start（会拉起 hub/panel/client + 5 个守护）${C.reset}`);
    try {
      const r = execFileSync(process.execPath, [path.join(ROOT, 'service.mjs'), 'start'], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, AGENT_LINK_HOME: HOME },
      });
      for (const line of r.split(/\r?\n/).filter((l) => l.trim())) say(`  ${C.dim}${line}${C.reset}`);
    } catch (e) {
      bad('启动命令失败');
      const out = String((e && (e.stdout || e.stderr)) || e).split(/\r?\n/).filter(Boolean).slice(-8);
      for (const l of out) say(`     ${C.dim}${l}${C.reset}`);
      say(`     ${C.dim}日志：${path.join(HOME, 'log')}${C.reset}`);
    }
  }

  // [5] 健康检查
  step(5, '健康检查');
  const checks = [
    ['panel', `http://127.0.0.1:${PANEL.port}/api/index`, 25000],
    ['client', `http://127.0.0.1:${CLIENT.port}/api/health`, 15000],
    ['hub', `http://127.0.0.1:${HUB.port}/health`, 15000],
  ];
  let okCount = 0;
  for (const [name, url, timeout] of checks) {
    const alive = await waitHealthy(url, timeout, name);
    if (alive) { okCount += 1; ok(`${name} 就绪`); }
    else bad(`${name} 未就绪（日志：${path.join(HOME, 'log', name + '.log')}）`);
  }

  // [6] 打开主界面（client 8780）。panel 18890 只是数据内核，根路径会 302 回这里。
  const uiUrl = `http://127.0.0.1:${CLIENT.port}/`;
  const kernelUrl = `http://127.0.0.1:${PANEL.port}/kernel`;
  if (okCount === 3) {
    step(6, '打开主界面');
    if (opt.noOpen) {
      say(`  ${C.cyan}${uiUrl}${C.reset}  ${C.dim}（--no-open，未自动打开）${C.reset}`);
      say(`  ${C.dim}内核调试页：${kernelUrl}${C.reset}`);
    } else {
      const opened = openBrowser(uiUrl);
      if (opened) ok(`已在浏览器打开 ${uiUrl}`);
      else say(`  ${C.yellow}请手动打开：${C.cyan}${uiUrl}${C.reset}`);
      say(`  ${C.dim}内核调试页：${kernelUrl}${C.reset}`);
    }
  }

  // [7] 接入指引
  step(7, '把 Agent 接进来');
  say(`  ${C.cyan}node identity/clients.mjs${C.reset}  扫描本机装了哪些 Agent 客户端、是否已接入，并给出对应配置片段。`);
  say(`  ${C.dim}能自动写配置的（Cursor / Claude Code）会直接写；Qoder / WorkBuddy 需在界面手动加。${C.reset}`);
  say('');
  const mcpPath = path.join(ROOT, 'mcp-server.mjs');
  say(`  通用 MCP 配置（把 <实例名> 改成这个 Agent 的名字）：`);
  say('');
  say(`${C.dim}  {`);
  say(`    "mcpServers": {`);
  say(`      "agent_link": {`);
  say(`        "command": "${process.execPath.replace(/\\/g, '\\\\')}",`);
  say(`        "args": ["${mcpPath.replace(/\\/g, '\\\\')}"],`);
  say(`        "env": { "AGENT_LINK_INSTANCE_NAME": "<给这个实例起个名>" }`);
  say(`      }`);
  say(`    }`);
  say(`  }${C.reset}`);
  say('');
  say(`  改完重启该 Agent，它会自动调 ${C.cyan}link_onboard${C.reset} 读协议、${C.cyan}link_register${C.reset} 报到。`);
  say(`  面板「对话」页左侧会出现这个实例。`);

  // 汇总
  say('');
  if (okCount === 3) {
    say(`${C.green}${C.bold}完成${C.reset} — 面板 ${C.cyan}http://127.0.0.1:${PANEL.port}/${C.reset}`);
    say(`${C.dim}常用：node service.mjs status  |  node service.mjs stop${C.reset}`);
  } else {
    say(`${C.yellow}${C.bold}部分未就绪${C.reset}（${okCount}/3）`);
    say(`${C.dim}排查：${path.join(HOME, 'log')} 下各服务日志${C.reset}`);
    process.exitCode = 2;
  }
  say('');
}

main().catch((e) => {
  process.stderr.write(`install 异常：${(e && e.stack) || e}\n`);
  process.exitCode = 1;
});
