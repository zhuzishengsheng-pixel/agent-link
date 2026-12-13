#!/usr/bin/env node
// clients.mjs —— 本机 Agent 客户端探测与接入配置生成。
//
// 事实边界（2026-12-11 实测本机）：
//   · Cursor / Claude Code / Codex 有标准配置文件 → 可自动写（带备份）
//   · Qoder 用 VS Code 系 settings.json，结构未公开 → 只给配置片段，不自动改
//   · WorkBuddy 的 MCP 配置不落地文件（界面/云端）→ 只能给片段 + 指路
// 所以「一键打通」的诚实形态是：能自动写的写，不能写的生成片段并一键复制。
//
//   node clients.mjs              扫描并报告
//   node clients.mjs --json       机器可读
//   node clients.mjs --snippet    打印可直接粘贴的配置片段
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME_DIR = os.homedir();
const NODE = process.execPath;
const SERVER = path.join(ROOT, '..', 'mcp-server.mjs');

const C = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m' };
const say = (s = '') => process.stdout.write(s + '\n');

const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };

// 生成给某个客户端用的 MCP 配置片段（env 里的实例名由用户替换）
export function mcpSnippet(instanceName = '<实例名>') {
  return {
    mcpServers: {
      agent_link: {
        command: NODE,
        args: [SERVER],
        env: { AGENT_LINK_INSTANCE_NAME: instanceName },
      },
    },
  };
}

// 客户端清单：每个给出「怎么判断装了」「配置在哪」「能不能自动写」
function candidates() {
  const list = [];

  // ---- Cursor：~/.cursor/mcp.json
  {
    const cfg = path.join(HOME_DIR, '.cursor', 'mcp.json');
    const dir = path.join(HOME_DIR, '.cursor');
    list.push({
      id: 'cursor', name: 'Cursor',
      installed: exists(dir),
      configPath: cfg,
      autoWritable: true,
      format: 'json',
      hint: exists(cfg) ? null : '首次接入会新建 mcp.json',
    });
  }

  // ---- Claude Code：~/.claude.json（含 mcpServers 顶层键）
  {
    const cfg = path.join(HOME_DIR, '.claude.json');
    const alt = path.join(HOME_DIR, '.claude', 'settings.json');
    list.push({
      id: 'claude-code', name: 'Claude Code',
      installed: exists(cfg) || exists(alt),
      configPath: exists(cfg) ? cfg : alt,
      autoWritable: true,
      format: 'json',
      hint: '在 ~/.claude.json 的 mcpServers 键下追加条目',
    });
  }

  // ---- Codex：~/.codex/config.toml（TOML，不自动改）
  {
    const cfg = path.join(HOME_DIR, '.codex', 'config.toml');
    list.push({
      id: 'codex', name: 'Codex',
      installed: exists(path.join(HOME_DIR, '.codex')),
      configPath: cfg,
      autoWritable: false,
      format: 'toml',
      hint: 'config.toml 是 TOML 格式，需手工加 [mcp_servers.agent_link] 段',
    });
  }

  // ---- Qoder：VS Code 系，settings.json
  {
    const root = path.join(HOME_DIR, '.qoder');
    const cfg = path.join(root, 'settings.json');
    list.push({
      id: 'qoder', name: 'Qoder',
      installed: exists(root),
      configPath: exists(cfg) ? cfg : path.join(root, 'settings.json'),
      autoWritable: false,
      format: 'json',
      hint: '设置里搜 MCP 或用 settings.json；结构随版本变，不自动改以免破坏',
    });
  }

  // ---- WorkBuddy：配置在 ~/.workbuddy/mcp.json（实测；agent-cli-mcp-config 目录是空的）
  {
    const root = path.join(HOME_DIR, '.workbuddy');
    const cfg = path.join(root, 'mcp.json');
    const toolList = path.join(root, 'mcp-tool-list.json');
    list.push({
      id: 'workbuddy', name: 'WorkBuddy',
      installed: exists(root),
      configPath: cfg,
      autoWritable: true,       // 文件名固定、格式为标准 mcpServers JSON → 可写
      format: 'json',
      toolListPath: toolList,   // 加载证据：工具缓存里有没有 link_*
      hint: '写入后需重启 WorkBuddy 客户端才生效（重启会中断当前会话）',
    });
  }

  return list;
}

// 三层状态：「已注册」≠「已配置」≠「已加载为工具」
//   registered —— registry.json 里有这个实例（能收发消息）
//   configured —— 客户端配置文件里有 agent_link 条目（写对了但未必生效）
//   loaded     —— 客户端工具缓存里有 link_* 工具（真的在工具列表里）
export function wiredState(c) {
  const st = { registered: false, registeredEvidence: null, configured: false, configuredEvidence: null, loaded: null, loadedEvidence: null };

  // 1) 注册：registry.json（按 id 或 kind 匹配——Qoder 的实例名可能是 win-main/win-sec）
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(HOME_DIR, '.agent-link', 'registry.json'), 'utf8'));
    const ins = reg.instances || {};
    const matched = Object.entries(ins).filter(([name, v]) => name === c.id || (v && v.kind === c.id));
    if (matched.length) {
      st.registered = true;
      const detail = matched.map(([name, v]) => `${name}（${Object.keys((v && v.sessions) || {}).length} 会话）`).join('、');
      st.registeredEvidence = `registry.json 有 ${detail}`;
    }
  } catch { /* 没注册表或不可解析 */ }

  // 2) 配置：客户端配置文件里有没有 agent_link
  if (exists(c.configPath)) {
    try {
      const raw = fs.readFileSync(c.configPath, 'utf8');
      const hit = raw.includes('agent_link') || raw.includes('mcp-server.mjs');
      st.configured = hit;
      st.configuredEvidence = hit ? `${path.basename(c.configPath)} 已含 agent_link` : `${path.basename(c.configPath)} 存在但未含 agent_link`;
    } catch { st.configuredEvidence = '配置文件读不到'; }
  } else {
    st.configuredEvidence = '配置文件不存在';
  }

  // 3) 加载：工具缓存里有没有 link_*（只有 WorkBuddy 有这种缓存）
  if (c.toolListPath && exists(c.toolListPath)) {
    try {
      const raw = fs.readFileSync(c.toolListPath, 'utf8');
      st.loaded = raw.includes('link_onboard') || raw.includes('link_inbox') || raw.includes('link_register');
      st.loadedEvidence = st.loaded ? '工具缓存含 link_*' : '工具缓存无 link_*（客户端从未成功加载）';
    } catch { st.loadedEvidence = '工具缓存读不到'; }
  }
  return st;
}

// 进程探测（装了但没配置文件时也能看到"正在跑"）
function runningProcesses() {
  try {
    const out = execFileSync('tasklist', ['/fi', 'STATUS eq RUNNING', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 10000 });
    const names = new Set(out.split(/\r?\n/).map((l) => (l.split(',')[0] || '').replace(/"/g, '').toLowerCase()).filter(Boolean));
    return names;
  } catch { return new Set(); }
}

// 安全写入：备份原文件 → 只追加 agent_link 键 → 不覆盖其它 server
export function wireClient(id) {
  const c = candidates().find((x) => x.id === id);
  if (!c) return { ok: false, error: `未知客户端：${id}` };
  if (!c.installed) return { ok: false, error: `${c.name} 未安装` };
  if (!c.autoWritable) return { ok: false, error: `${c.name} 不支持自动写入：${c.hint}`, manual: true };

  const st = wiredState(c);
  if (st.configured) {
    return {
      ok: true, alreadyConfigured: true,
      message: `${c.name} 配置里已有 agent_link（${c.configPath}）`,
      next: st.loaded === false
        ? `重启 ${c.name} 才会加载工具（重启会中断当前会话）。若重启后仍未加载，在客户端设置里检查该 MCP 是否被禁用`
        : `若无工具，重启 ${c.name}`,
    };
  }

  // 备份
  let backup = null;
  if (exists(c.configPath)) {
    backup = `${c.configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try { fs.copyFileSync(c.configPath, backup); } catch (e) { return { ok: false, error: `备份失败：${e.message}` }; }
  }

  // 读现有配置（不存在就当空对象）
  let cfg = {};
  if (exists(c.configPath)) {
    try {
      const raw = fs.readFileSync(c.configPath, 'utf8');
      cfg = raw.trim() ? JSON.parse(raw) : {};
    } catch (e) {
      return { ok: false, error: `现有配置不是合法 JSON，不敢追加：${e.message}`, backup };
    }
  }

  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.agent_link = mcpSnippet().mcpServers.agent_link;

  try {
    fs.mkdirSync(path.dirname(c.configPath), { recursive: true });
    fs.writeFileSync(c.configPath, JSON.stringify(cfg, null, 2) + '\n');
  } catch (e) {
    return { ok: false, error: `写入失败：${e.message}`, backup };
  }

  return {
    ok: true, written: true, backup,
    message: `已写入 ${c.configPath}`,
    next: `重启 ${c.name} 后生效（重启会中断当前会话）。之后 node clients.mjs 可确认是否加载`,
  };
}

function main() {
  const asJson = process.argv.includes('--json');
  const snippetOnly = process.argv.includes('--snippet');
  const snippet = mcpSnippet();

  // --wire <id>：安全写入一个客户端
  const wireIdx = process.argv.indexOf('--wire');
  if (wireIdx >= 0) {
    const id = process.argv[wireIdx + 1];
    if (!id) {
      say(`用法：node clients.mjs --wire <cursor|claude-code|workbuddy>`);
      process.exitCode = 1;
      return;
    }
    const r = wireClient(id);
    if (asJson) { process.stdout.write(JSON.stringify(r, null, 2) + '\n'); process.exitCode = r.ok ? 0 : 1; return; }
    say('');
    if (r.ok) {
      say(`  ${C.green}✓${C.reset} ${r.message}`);
      if (r.backup) say(`    ${C.dim}备份：${r.backup}${C.reset}`);
      say(`    ${C.cyan}下一步：${r.next}${C.reset}`);
    } else {
      say(`  ${C.red}✗${C.reset} ${r.error}`);
      if (r.manual) say(`    ${C.yellow}需手工处理${C.reset}`);
      if (r.backup) say(`    ${C.dim}原文件已备份到 ${r.backup}${C.reset}`);
    }
    say('');
    process.exitCode = r.ok ? 0 : 1;
    return;
  }

  if (snippetOnly) {
    process.stdout.write(JSON.stringify(snippet, null, 2) + '\n');
    return;
  }

  const procs = runningProcesses();
  const rows = candidates().map((c) => {
    const live = procs.has((c.id === 'claude-code' ? 'claude' : c.id) + '.exe')
      || (c.id === 'workbuddy' && [...procs].some((n) => n.startsWith('workbuddy')))
      || (c.id === 'qoder' && [...procs].some((n) => n.startsWith('qoder')));
    return { ...c, running: live, wire: wiredState(c) };
  });

  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: true, home: HOME_DIR, node: NODE, server: SERVER, clients: rows, snippet }, null, 2) + '\n');
    return;
  }

  say('');
  say(`${C.bold}本机 Agent 客户端${C.reset}  ${C.dim}${HOME_DIR}${C.reset}`);
  say(`${C.dim}三层：「注册」= 在 Agent Link 报到；「配置」= 客户端文件里写了；「工具」= 真的能一步调用${C.reset}`);
  say('');
  const installed = rows.filter((r) => r.installed);
  if (!installed.length) {
    say(`  ${C.yellow}没有发现可识别的客户端${C.reset}`);
    say(`  ${C.dim}支持：Cursor / Claude Code / Codex / Qoder / WorkBuddy${C.reset}`);
  }
  for (const r of installed) {
    const g = (ok) => ok ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    say(`  ${C.bold}${r.name}${C.reset}  ${r.running ? `${C.green}运行中${C.reset}` : `${C.dim}未运行${C.reset}`}`);
    say(`    注册 ${g(r.wire.registered)} ${C.dim}${r.wire.registeredEvidence || 'registry.json 无 ' + r.id}${C.reset}`);
    say(`    配置 ${g(r.wire.configured)} ${C.dim}${r.wire.configuredEvidence || '-'}${C.reset}`);
    if (r.wire.loaded !== null) {
      say(`    工具 ${g(r.wire.loaded)} ${C.dim}${r.wire.loadedEvidence}${C.reset}`);
    } else if (r.autoWritable) {
      say(`    工具 ${C.dim}? ${r.format === 'json' ? 'JSON 客户端重启后自动加载' : '需手工确认'}${C.reset}`);
    }
    // 关键诊断：配置了但没加载
    if (r.wire.configured && r.wire.loaded === false) {
      say(`    ${C.yellow}→ 配置已就绪但客户端没加载：重启 ${r.name} 后生效（会中断当前会话）${C.reset}`);
    }
    if (!r.wire.configured && r.autoWritable) {
      say(`    ${C.cyan}→ 可自动写入：node clients.mjs --wire ${r.id}${C.reset}`);
    }
    if (!r.autoWritable) {
      say(`    ${C.yellow}→ 需手工：${r.hint}${C.reset}`);
    }
  }

  say('');
  say(`${C.bold}接入片段${C.reset} ${C.dim}（把 <实例名> 改成这个 Agent 的名字）${C.reset}`);
  say('');
  for (const l of JSON.stringify(snippet, null, 2).split('\n')) say(`  ${C.dim}${l}${C.reset}`);
  say('');
  say(`  ${C.cyan}node clients.mjs --snippet${C.reset} ${C.dim}可单独输出这段${C.reset}`);
  say('');
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
})();
if (isMain) main();
