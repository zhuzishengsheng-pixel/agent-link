#!/usr/bin/env node
// Agent-link MCP 服务器（stdio）。任何 harness 的 Agent 接进来，自己读协议、自注册、双向对接。
// 协议核心在 mcp-core.mjs，与 Streamable HTTP 传输口共用；这里只负责 stdio 收发。
import readline from 'node:readline';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSession, handleRpc } from '#protocol/mcp-core.mjs';
import { registerAgent, homeDir } from '#core/registry.mjs';
import { loadHarnessManifests } from '#protocol/harness-registry.mjs';
import { matchHarness } from '#protocol/harness-contract.mjs';
import { ensurePanel } from '#ops/ensure-panel.mjs';

const SELF = fileURLToPath(import.meta.url);

// 按本机真实路径现算的 stdio 配置——换台机器也给出正确值，不写死。
// harness 在 MCP 配置里写 AGENT_LINK_INSTANCE_NAME 最好；宿主不传 env 时，
// 先按 manifest 的 match/onboarding 声明解析，最后才用父进程名映射兜底。
const DEFAULT_HARNESS_MAP = {
  'Qoder CN.exe': 'win-sec',
  'Qoder.exe': 'win-main',
  'WorkBuddy.exe': 'workbuddy',
};
const INSTANCE_NAME_ENV = 'AGENT_LINK_INSTANCE_NAME';
const INSTANCE_KIND_ENV = 'AGENT_LINK_INSTANCE_KIND';
const INSTANCE_LABEL_ENV = 'AGENT_LINK_INSTANCE_LABEL';
const APP_INSTALL_ENV = 'AGENT_LINK_APP_INSTALL';
const SESSION_ID_ENV = 'AGENT_LINK_SESSION_ID';
const SESSION_ENV = 'AGENT_LINK_SESSION';
const WAKE_TARGET_ENV = 'AGENT_LINK_WAKE_TARGET';

function harnessMap() {
  try {
    const p = path.join(homeDir(), 'harness-map.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return { ...DEFAULT_HARNESS_MAP, ...j };
  } catch { /* 没有就用默认 */ }
  return DEFAULT_HARNESS_MAP;
}

function parentProcessName() {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${process.ppid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    const m = /^"([^"]+)"/.exec(String(out).trim());
    return m ? m[1] : null;
  } catch { return null; }
}

function logRegister(line) {
  try {
    const d = path.join(homeDir(), 'log');
    fs.mkdirSync(d, { recursive: true });
    fs.appendFileSync(path.join(d, 'mcp-register.log'), `${new Date().toISOString()} ${line}\n`);
  } catch { /* 日志失败不影响本体 */ }
}

function readEnv(env, ...keys) {
  for (const key of keys) {
    if (!key) continue;
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function resolveStartupRegistration(parentName) {
  const loaded = loadHarnessManifests();
  const manifests = loaded.manifests;
  const explicitName = readEnv(process.env, INSTANCE_NAME_ENV);
  const explicitKind = readEnv(process.env, INSTANCE_KIND_ENV);
  let instName = explicitName;
  let via = explicitName ? `env:${INSTANCE_NAME_ENV}` : null;
  let matched = matchHarness(manifests, {
    name: instName || '', kind: explicitKind || '', env: process.env, command: parentName || '',
  });

  // manifest 可以声明自己的 instanceNameEnv；显式标准 env 优先，父进程映射只兜底。
  if (!instName && matched.ok) {
    const nameEnv = matched.manifest.onboarding && matched.manifest.onboarding.instanceNameEnv;
    const manifestName = readEnv(process.env, nameEnv);
    if (manifestName) {
      instName = manifestName;
      via = `env:${nameEnv}`;
      matched = matchHarness(manifests, {
        name: instName, kind: explicitKind || '', env: process.env, command: parentName || '',
      });
    }
  }
  if (!instName && parentName) {
    const mapped = harnessMap()[parentName];
    if (mapped && String(mapped).trim()) {
      instName = String(mapped).trim();
      via = `parent:${parentName}`;
      matched = matchHarness(manifests, {
        name: instName, kind: explicitKind || '', env: process.env, command: parentName,
      });
    }
  }

  const onboarding = matched.ok && matched.manifest && matched.manifest.onboarding || null;
  const kind = explicitKind || (onboarding && onboarding.kind) || 'agent';
  const displayName = readEnv(process.env, INSTANCE_LABEL_ENV) || (onboarding && onboarding.displayName) || instName;
  const appInstall = readEnv(process.env, APP_INSTALL_ENV) || (onboarding && onboarding.appInstall) || null;
  const sessionId = readEnv(process.env, SESSION_ID_ENV, onboarding && onboarding.sessionIdEnv);
  const session = readEnv(process.env, SESSION_ENV, onboarding && onboarding.sessionEnv);
  const wakeTarget = readEnv(process.env, WAKE_TARGET_ENV, onboarding && onboarding.wakeTargetEnv);

  const envSnippet = { AGENT_LINK_HOME: process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link') };
  if (instName) {
    envSnippet[INSTANCE_NAME_ENV] = instName;
    envSnippet[INSTANCE_KIND_ENV] = kind;
    envSnippet[INSTANCE_LABEL_ENV] = displayName;
    if (appInstall) envSnippet[APP_INSTALL_ENV] = appInstall;
    if (session) envSnippet[SESSION_ENV] = session;
    // 没有真实 sessionId 就只注册实例；wakeTarget 不能脱离会话单独落盘。
    if (sessionId) {
      envSnippet[SESSION_ID_ENV] = sessionId;
      if (wakeTarget) envSnippet[WAKE_TARGET_ENV] = wakeTarget;
    }
  }

  return {
    loaded, matched, instName, via, onboarding, envSnippet,
    fields: { kind, displayName, appInstall, sessionId, session, wakeTarget },
  };
}

const pn = parentProcessName();
const startup = resolveStartupRegistration(pn);
if (startup.instName) {
  const f = startup.fields;
  const payload = {
    name: startup.instName,
    kind: f.kind,
    displayName: f.displayName,
    reach: 'stdio:mcp-server',
  };
  if (f.appInstall) payload.appInstall = f.appInstall;
  if (f.session) payload.session = f.session;
  if (f.sessionId) {
    payload.sessionId = f.sessionId;
    if (f.wakeTarget) payload.wakeTarget = f.wakeTarget;
  }
  try {
    const registered = registerAgent(payload);
    if (!registered.ok) logRegister(`register rejected name=${startup.instName} via=${startup.via} ppid=${process.ppid} code=${registered.error && registered.error.code} err=${registered.error && registered.error.message}`);
    else logRegister(`registered name=${startup.instName} via=${startup.via} ppid=${process.ppid} parent=${pn || '?'} manifest=${startup.matched.ok ? startup.matched.manifest.id : 'none'} session=${f.sessionId ? 'registered' : 'none'}`);
  } catch (e) {
    logRegister(`register failed name=${startup.instName} via=${startup.via} ppid=${process.ppid} err=${String((e && e.message) || e)}`);
  }
} else {
  logRegister(`no-name ppid=${process.ppid} parent=${pn || '?'} env=none`);
}

// 面板自愈：会话在，面板就在。进程活不过会话是环境事实，靠“会话存在”保证可用，
// 不指望它常驻；离线查看走单文件快照。失败只记一行，不拖慢 stdio 启动。
ensurePanel()
  .then((r) => { if (r && !r.ok) logRegister(`panel ensure skipped port=${r.port} err=${r.error || 'unknown'}`); })
  .catch(() => { /* 自愈失败不影响协议面 */ });

const configSnippet = {
  type: 'stdio',
  command: process.execPath,
  args: [SELF],
  env: startup.envSnippet,
};

const session = createSession({ configSnippet });

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const resp = await handleRpc(session, msg);
  if (resp) send(resp);
});