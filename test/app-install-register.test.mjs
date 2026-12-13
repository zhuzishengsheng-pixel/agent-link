import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerAgent, registryPath } from '#core/registry.mjs';
import { TOOLS } from '#protocol/mcp-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LINK = path.resolve(HERE, '..', 'link.mjs');
const SERVER = path.resolve(HERE, '..', 'mcp-server.mjs');

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-app-install-'));
  const previous = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = previous;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄未释放 */ }
  });
  return home;
}

function readEntry(name) {
  return JSON.parse(fs.readFileSync(registryPath(), 'utf8')).instances[name];
}

function runCli(home, args) {
  return spawnSync(process.execPath, [LINK, ...args], {
    env: { ...process.env, AGENT_LINK_HOME: home },
    encoding: 'utf8',
    windowsHide: true,
  });
}

const STARTUP_ENV_KEYS = [
  'AGENT_LINK_INSTANCE_NAME', 'AGENT_LINK_INSTANCE_KIND', 'AGENT_LINK_INSTANCE_LABEL',
  'AGENT_LINK_APP_INSTALL', 'AGENT_LINK_SESSION_ID', 'AGENT_LINK_SESSION', 'AGENT_LINK_WAKE_TARGET',
  'GENERIC_CODEX_INSTANCE_NAME', 'GENERIC_CODEX_SESSION_ID', 'GENERIC_CODEX_SESSION', 'GENERIC_CODEX_WAKE_TARGET',
];

function runServer(home, extraEnv = {}) {
  const env = {
    ...process.env,
    AGENT_LINK_HOME: home,
    AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'),
  };
  for (const key of STARTUP_ENV_KEYS) delete env[key];
  Object.assign(env, extraEnv);
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'onboarding-test', version: '0' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'link_onboard', arguments: {} } }),
  ].join('\n') + '\n';
  const result = spawnSync(process.execPath, [SERVER], {
    env, input, encoding: 'utf8', windowsHide: true, timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  const responses = result.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const rpc = responses.find((line) => line.id === 2);
  assert.ok(rpc && rpc.result, `link_onboard 无响应：${result.stdout}`);
  return { result, onboard: JSON.parse(rpc.result.content[0].text) };
}

test('registerAgent：appInstall 往返一致，省略与空串保留旧值，旧条目兼容', (t) => {
  tempHome(t);
  const first = registerAgent({
    name: 'lane-a',
    kind: 'qoder',
    displayName: 'Lane A',
    capabilities: ['coding'],
    reach: 'qoder-session:s1',
    session: 's1',
    appInstall: ' Qoder.exe ',
  });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.entry.appInstall, 'Qoder.exe');
  assert.equal(readEntry('lane-a').appInstall, 'Qoder.exe');
  assert.equal(readEntry('lane-a').displayName, 'Lane A');
  assert.deepEqual(readEntry('lane-a').capabilities, ['coding']);

  assert.equal(registerAgent({ name: 'lane-a', appInstall: '' }).ok, true);
  assert.equal(readEntry('lane-a').appInstall, 'Qoder.exe');
  assert.equal(registerAgent({ name: 'lane-a' }).ok, true);
  assert.equal(readEntry('lane-a').appInstall, 'Qoder.exe');

  assert.equal(registerAgent({ name: 'legacy-lane' }).ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(readEntry('legacy-lane'), 'appInstall'), false);
});

test('registerAgent：坏 appInstall 整体拒绝且不写盘', (t) => {
  tempHome(t);
  const before = fs.existsSync(registryPath()) ? fs.readFileSync(registryPath(), 'utf8') : null;
  for (const value of ['../Qoder.exe', '..\\Qoder.exe', 'C:/Qoder.exe', 'C:\\Qoder.exe', 'Qoder\n.exe', 7, null]) {
    const result = registerAgent({ name: 'bad-lane', appInstall: value });
    assert.equal(result.ok, false, `appInstall=${String(value)} 应被拒绝`);
    assert.equal(result.error.code, 'BAD_INPUT');
    const after = fs.existsSync(registryPath()) ? fs.readFileSync(registryPath(), 'utf8') : null;
    assert.equal(after, before, '拒绝的注册不得产生任何写盘');
  }
});

test('MCP link_register：schema 接受可选 appInstall，仍拒绝未知字段', () => {
  const schema = TOOLS.find((tool) => tool.name === 'link_register').inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['name']);
  assert.equal(schema.properties.appInstall.type, 'string');
});

test('CLI register：新实例透传 appInstall', (t) => {
  const home = tempHome(t);
  const result = runCli(home, ['register', '--name', 'cli-lane', '--app-install', 'Qoder.exe']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.equal(readEntry('cli-lane').appInstall, 'Qoder.exe');
});

test('CLI register：已有实例只增加 appInstall，坏值拒绝且不写盘', (t) => {
  const home = tempHome(t);
  const registry = {
    instances: {
      'agent-link-p1-main': {
        kind: 'qoder',
        displayName: '管理主导',
        capabilities: ['coordination'],
        reach: 'qoder-session:s1',
        session: 's1',
        port: null,
        note: null,
        reportedAt: '2026-11-26T20:27:19.407Z',
        source: 'mcp-register',
        role: 'member',
        sessions: {
          s1: {
            sessionId: 's1',
            epoch: null,
            capabilities: ['coordination'],
            wakeTarget: 's1',
            registeredAt: '2026-11-25T14:15:18.677Z',
            updatedAt: '2026-11-26T20:27:19.408Z',
          },
        },
      },
    },
  };
  fs.writeFileSync(registryPath(), JSON.stringify(registry, null, 2));
  const before = registry.instances['agent-link-p1-main'];
  const result = runCli(home, ['register', '--name', 'agent-link-p1-main', '--app-install', 'Qoder.exe']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.deepEqual(readEntry('agent-link-p1-main'), { ...before, appInstall: 'Qoder.exe' });

  const raw = fs.readFileSync(registryPath(), 'utf8');
  const rejected = runCli(home, ['register', '--name', 'agent-link-p1-main', '--app-install', '../Qoder.exe']);
  assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout);
  assert.equal(JSON.parse(rejected.stdout).error.code, 'BAD_INPUT');
  assert.equal(fs.readFileSync(registryPath(), 'utf8'), raw);
});

test('MCP stdio 加载即注册：显式 env 全字段透传并覆盖 manifest 默认', (t) => {
  const home = tempHome(t);
  runServer(home, {
    AGENT_LINK_INSTANCE_NAME: 'workbuddy',
    AGENT_LINK_INSTANCE_KIND: 'explicit-kind',
    AGENT_LINK_INSTANCE_LABEL: 'Explicit WorkBuddy',
    AGENT_LINK_APP_INSTALL: 'ExplicitHost.exe',
    AGENT_LINK_SESSION_ID: 'real-session-1',
    AGENT_LINK_SESSION: 'real-management-1',
    AGENT_LINK_WAKE_TARGET: 'real-wake-1',
  });
  const entry = readEntry('workbuddy');
  assert.equal(entry.kind, 'explicit-kind');
  assert.equal(entry.displayName, 'Explicit WorkBuddy');
  assert.equal(entry.appInstall, 'ExplicitHost.exe');
  assert.equal(entry.session, 'real-management-1');
  assert.deepEqual(Object.keys(entry.sessions), ['real-session-1']);
  assert.equal(entry.sessions['real-session-1'].wakeTarget, 'real-wake-1');
});

test('MCP stdio manifest 默认注册：缺 sessionId 只写实例，不写 sessions', (t) => {
  const home = tempHome(t);
  runServer(home, { AGENT_LINK_INSTANCE_NAME: 'workbuddy' });
  const entry = readEntry('workbuddy');
  assert.equal(entry.kind, 'workbuddy');
  assert.equal(entry.displayName, 'WorkBuddy');
  assert.equal(entry.appInstall, 'WorkBuddy.exe');
  assert.equal(entry.session, null);
  assert.equal(Object.prototype.hasOwnProperty.call(entry, 'sessions'), false);
});

test('WorkBuddy round-trip：onboard 返回的实际 env 可再次粘贴注册', (t) => {
  const firstHome = tempHome(t);
  const first = runServer(firstHome, { AGENT_LINK_INSTANCE_NAME: 'workbuddy' });
  const env = first.onboard.mcpConfig.agent_link.env;
  assert.equal(env.AGENT_LINK_INSTANCE_NAME, 'workbuddy');
  assert.equal(env.AGENT_LINK_INSTANCE_KIND, 'workbuddy');
  assert.equal(env.AGENT_LINK_INSTANCE_LABEL, 'WorkBuddy');
  assert.equal(env.AGENT_LINK_APP_INSTALL, 'WorkBuddy.exe');
  assert.equal(Object.prototype.hasOwnProperty.call(env, 'AGENT_LINK_SESSION_ID'), false);
  assert.match(first.onboard.mcpEnvSnippet.AGENT_LINK_SESSION_ID, /真实 sessionId/);
  assert.match(first.onboard.onboarding.sessionIdRule, /不得猜/);
  assert.match(first.onboard.onboarding.workbuddyTransport, /gateway → cdp → mailbox/);

  const secondHome = tempHome(t);
  runServer(secondHome, { ...env, AGENT_LINK_HOME: secondHome });
  const second = readEntry('workbuddy');
  assert.deepEqual(
    { kind: second.kind, displayName: second.displayName, appInstall: second.appInstall, session: second.session },
    { kind: 'workbuddy', displayName: 'WorkBuddy', appInstall: 'WorkBuddy.exe', session: null },
  );
  assert.equal(Object.prototype.hasOwnProperty.call(second, 'sessions'), false);
});

test('通用 fixture：只加 generic-codex manifest 即可匹配并默认注册', (t) => {
  const home = tempHome(t);
  runServer(home, {
    GENERIC_CODEX_INSTANCE_NAME: 'fixture-lane',
    GENERIC_CODEX_SESSION_ID: 'fixture-session',
    GENERIC_CODEX_SESSION: 'fixture-management',
    GENERIC_CODEX_WAKE_TARGET: 'fixture-wake',
  });
  const entry = readEntry('fixture-lane');
  assert.equal(entry.kind, 'generic-codex');
  assert.equal(entry.displayName, 'Generic Codex');
  assert.equal(entry.appInstall, 'GenericCodex.exe');
  assert.equal(entry.session, 'fixture-management');
  assert.deepEqual(Object.keys(entry.sessions), ['fixture-session']);
  assert.equal(entry.sessions['fixture-session'].wakeTarget, 'fixture-wake');
});
