// current-contract.test.mjs —— 契约与源码漂移守卫。
// 重点不是把 41 钉死，而是：文档/配置声称的端口、工具面、写者必须与源码一致。
// 不依赖真实 HOME、不联网、不启动服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { TOOLS, PROTOCOL } from '#protocol/mcp-core.mjs';
import { currentContract, supportingFacts, CONTRACT_KEYS } from '../tools/current-contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const contract = currentContract();
const facts = supportingFacts();

test('契约字段稳定且类型正确', () => {
  assert.deepEqual(Object.keys(contract), CONTRACT_KEYS);
  assert.equal(typeof contract.agentLinkVersion, 'string');
  assert.match(contract.agentLinkVersion, /^\d+\.\d+\.\d+/);
  assert.equal(typeof contract.mcpToolCount, 'number');
  assert.equal(typeof contract.mcpHttpDefaultPort, 'number');
  assert.equal(typeof contract.mcpHttpEndpoint, 'string');
  assert.ok(contract.mcpHttpEndpoint.startsWith('/'));
  assert.equal(typeof contract.mcpProtocol, 'string');
  assert.equal(contract.mailboxProductionWriter, 'js');
  assert.ok(
    ['absent', 'experimental-opt-in', 'wired'].includes(contract.rustMailboxWriteState),
    `rustMailboxWriteState 非法：${contract.rustMailboxWriteState}`,
  );
});

test('agentLinkVersion 来自 package.json', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(contract.agentLinkVersion, pkg.version);
});

test('工具数是真实导入的 TOOLS 长度，不是文档抄来的数字', () => {
  assert.ok(Number.isInteger(contract.mcpToolCount));
  assert.ok(contract.mcpToolCount > 0);
  assert.equal(contract.mcpToolCount, TOOLS.length);
  const names = TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, 'TOOLS 里有重名工具');
  for (const n of names) assert.match(n, /^link_/, `工具名不符合 link_* 约定：${n}`);
  for (const t of TOOLS) assert.equal(typeof t.description, 'string');
});

test('mcpHttpDefaultPort / ENDPOINT 与 protocol/mcp-http.mjs 源码一致', () => {
  const src = read(path.join('protocol', 'mcp-http.mjs'));
  const portM = src.match(/AGENT_LINK_MCP_PORT\s*\|\|\s*(\d+)/);
  const endpointM = src.match(/const\s+ENDPOINT\s*=\s*'([^']+)'/);
  assert.ok(portM, 'mcp-http.mjs 里没有可解析的默认端口');
  assert.ok(endpointM, 'mcp-http.mjs 里没有可解析的 ENDPOINT');
  assert.equal(contract.mcpHttpDefaultPort, Number(portM[1]));
  assert.equal(contract.mcpHttpEndpoint, endpointM[1]);
});

test('MCP HTTP 只绑回环，且与 service 层 hub 端口是两个不同口径', () => {
  assert.equal(facts.mcpHttpHost, '127.0.0.1');
  // mcp-http.mjs 模块默认与 service.mjs 的 hubPort 兜底不是同一个数；文档不能把两者混成一个。
  assert.equal(typeof facts.serviceHubPortFallback, 'number');
  assert.notEqual(
    facts.serviceHubPortFallback,
    contract.mcpHttpDefaultPort,
    'service 兜底端口等于模块默认端口，请复核 docs/CURRENT-CONTRACT.md 的口径描述',
  );
  const upstream = read('service.mjs');
  assert.match(upstream, /AGENT_LINK_MCP_PORT/);
  assert.match(upstream, /export function hubPort\(/);
});

test('mcpProtocol 来自 mcp-core 的 PROTOCOL 常量', () => {
  assert.equal(contract.mcpProtocol, PROTOCOL);
  assert.match(read(path.join('protocol', 'mcp-core.mjs')), /export const PROTOCOL = '[^']+'/);
});

test('生产信箱写者是 JS：delivery/mailbox.mjs 导出 deliver 并持 mailbox 文件锁', () => {
  const src = read(path.join('delivery', 'mailbox.mjs'));
  assert.match(src, /export\s+async\s+function\s+deliver\s*\(/);
  assert.match(src, /run['"]\s*,\s*['"]locks['"]/);
  assert.match(src, /mailbox-\$\{base\}\.lock/);
});

test('Rust mailbox 写状态与源码事实一致（不冒充已验收）', () => {
  const rustSrc = read(path.join('native', 'agent-link-core', 'src', 'main.rs'));
  const rustHasSend = /\(\s*"mailbox"\s*,\s*"send"\s*\)/.test(rustSrc);
  if (!rustHasSend) {
    assert.equal(contract.rustMailboxWriteState, 'absent');
    return;
  }
  const wiredJs = ['link.mjs', 'service.mjs', 'mcp-server.mjs']
    .filter((rel) => fs.existsSync(path.join(ROOT, rel)))
    .some((rel) => read(rel).includes('agent-link-core'));
  if (wiredJs) {
    assert.equal(contract.rustMailboxWriteState, 'wired');
  } else {
    assert.equal(contract.rustMailboxWriteState, 'experimental-opt-in');
  }
});

test('workbuddy.json 的 cdp 端口必须是 wb-cdp 的候选端口之一（9222 产品口优先，9223 兜底）', () => {
  const cfg = JSON.parse(read(path.join('config', 'harnesses', 'workbuddy.json')));
  const cdp = (cfg.transports || []).find((t) => t.id === 'cdp');
  assert.ok(cdp, 'workbuddy.json 缺少 cdp 通道');
  const adapter = read(path.join('adapters', 'wb-cdp.mjs'));
  const portConstM = adapter.match(/export const CDP_PORT\s*=\s*(\d+)/);
  const candM = adapter.match(/CDP_PORT_CANDIDATES\s*=\s*\[([^\]]+)\]/);
  assert.ok(portConstM, 'wb-cdp.mjs 里找不到 CDP_PORT 常量');
  assert.ok(candM, 'wb-cdp.mjs 里找不到 CDP_PORT_CANDIDATES');
  const fixedPort = Number(portConstM[1]);
  const resolved = candM[1]
    .split(',')
    .map((s) => s.trim())
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s === 'CDP_PORT' ? fixedPort : null))
    .filter((n) => n !== null);
  assert.ok(
    resolved.includes(Number(cdp.endpoint.port)),
    `workbuddy.json 的 cdp 端口 ${cdp.endpoint.port} 不在 wb-cdp 探测候选 ${resolved.join('/')} 内`,
  );
  // 产品口 9222 必须排在专用口前面：9223 是 Agent Link 固化启动口，不是唯一正确端口。
  assert.equal(resolved[0], 9222, 'CDP 探测顺序应以产品口 9222 打头');
});

test('CLI 输出与导入调用一致，且不触网/不写 HOME', () => {
  const out = execFileSync(process.execPath, [path.join('tools', 'current-contract.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.deepEqual(JSON.parse(out), contract);
  const raw = execFileSync(process.execPath, [path.join('tools', 'current-contract.mjs'), '--raw'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.deepEqual(JSON.parse(raw), contract);
});

test('README 不再声称旧端口与旧工具数，并指向契约文件', () => {
  const md = read('README.md');
  assert.ok(md.includes(String(contract.mcpHttpDefaultPort)), 'README 未给出 mcp-http 模块默认端口');
  assert.ok(!/:\s*18891\s+MCP/.test(md), 'README 仍把 18891 当作 mcp-http 模块默认端口');
  assert.ok(!/38\s*个/.test(md), 'README 仍写死 38 个工具');
  assert.ok(!/核心工具（\d+\s*个）/.test(md), 'README 工具面标题仍写死数量');
  assert.ok(md.includes('docs/CURRENT-CONTRACT.md'), 'README 未指向 docs/CURRENT-CONTRACT.md');
  assert.ok(md.includes('tools/current-contract.mjs'), 'README 未说明工具数/端口的可核验来源');
});

test('docs/CURRENT-CONTRACT.md 与源码口径一致', () => {
  const md = read(path.join('docs', 'CURRENT-CONTRACT.md'));
  assert.ok(md.includes(String(contract.mcpHttpDefaultPort)));
  assert.ok(md.includes(contract.mcpHttpEndpoint));
  assert.ok(md.includes('node tools/current-contract.mjs'));
  assert.ok(md.includes(contract.rustMailboxWriteState));
  assert.ok(!/38\s*个|36\s*个|39\s*个/.test(md), 'CURRENT-CONTRACT.md 出现了写死的旧工具数');
});

test('docs/ARCHITECTURE.md 已清除过时工具面数字并指向契约文件', () => {
  const md = read(path.join('docs', 'ARCHITECTURE.md'));
  assert.ok(!/当前 MCP 工具面为\s*\d+\s*个/.test(md), 'ARCHITECTURE 首段仍写死工具面数量');
  assert.ok(!/link_\*\s*\d+\s*个工具/.test(md), 'ARCHITECTURE 仍写死 link_* 工具数量');
  assert.ok(md.includes('docs/CURRENT-CONTRACT.md'), 'ARCHITECTURE 未指向 docs/CURRENT-CONTRACT.md');
});
