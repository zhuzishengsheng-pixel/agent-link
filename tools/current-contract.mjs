#!/usr/bin/env node
// current-contract.mjs —— 从源码核验当前契约，输出稳定 JSON。
//
// 为什么要有这个文件：端口、工具数、生产写者这些数字以前靠人记在文档里，改代码不改文档就漂移。
// 这里不抄数字，全部现读源码：工具数真实导入 TOOLS，端口/端点是解析 mcp-http.mjs 的默认值行，
// 协议版本导入 PROTOCOL，写者状态由「Rust 有没有 send 子命令 + 生产 JS 有没有接线」推导。
// 只读：不启动服务、不写 ~/.agent-link、不碰网络和 HOME。
//
// 用法：
//   node tools/current-contract.mjs          # 缩进 JSON
//   node tools/current-contract.mjs --raw    # 单行 JSON
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, PROTOCOL } from '#protocol/mcp-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// 端口与端点不做硬编码：解析不到就抛错，让契约显式失败，而不是悄悄回落到旧数字。
function mcpHttpDefaults() {
  const src = readSource(path.join('protocol', 'mcp-http.mjs'));
  const portM = src.match(/AGENT_LINK_MCP_PORT\s*\|\|\s*(\d+)/);
  const endpointM = src.match(/const\s+ENDPOINT\s*=\s*'([^']+)'/);
  const hostM = src.match(/AGENT_LINK_MCP_HOST\s*\|\|\s*'([^']+)'/);
  if (!portM) throw new Error('protocol/mcp-http.mjs 里找不到 AGENT_LINK_MCP_PORT 的默认端口');
  if (!endpointM) throw new Error('protocol/mcp-http.mjs 里找不到 ENDPOINT 常量');
  if (!hostM) throw new Error('protocol/mcp-http.mjs 里找不到 AGENT_LINK_MCP_HOST 的默认值');
  return { port: Number(portM[1]), endpoint: endpointM[1], host: hostM[1] };
}

// 生产信箱写者：JS。证据是 delivery/mailbox.mjs 存在且导出 deliver()，并持有 mailbox 文件锁路径。
function mailboxProductionWriter() {
  const src = readSource(path.join('delivery', 'mailbox.mjs'));
  const hasDeliver = /export\s+async\s+function\s+deliver\s*\(/.test(src);
  const hasLock = /locks['"]\s*,\s*`mailbox-\$\{base\}\.lock`/.test(src) || /mailbox-\$\{base\}\.lock/.test(src);
  if (!hasDeliver) throw new Error('delivery/mailbox.mjs 里找不到 deliver()，生产写者判断失效');
  if (!hasLock) throw new Error('delivery/mailbox.mjs 里找不到 mailbox 文件锁路径，生产写者判断失效');
  return 'js';
}

// Rust mailbox 写状态：
//   absent              —— native 核心里没有 mailbox send
//   experimental-opt-in —— 有 send 子命令，但生产 JS 路径（link.mjs / core / delivery / protocol）不调用，
//                          只能手工直接跑二进制；不是默认投递路径
//   wired               —— 生产 JS 已调用 Rust 核心写信（契约需要随之更新）
function rustMailboxWriteState() {
  const rustSrc = readSource(path.join('native', 'agent-link-core', 'src', 'main.rs'));
  const rustHasSend = /\(\s*"mailbox"\s*,\s*"send"\s*\)/.test(rustSrc);
  if (!rustHasSend) return 'absent';
  const productionJs = [
    'link.mjs',
    'service.mjs',
    'mcp-server.mjs',
    ...fs.readdirSync(path.join(ROOT, 'core')).map((f) => path.join('core', f)),
    ...fs.readdirSync(path.join(ROOT, 'delivery')).map((f) => path.join('delivery', f)),
    ...fs.readdirSync(path.join(ROOT, 'protocol')).map((f) => path.join('protocol', f)),
  ].filter((rel) => rel.endsWith('.mjs'));
  const wired = productionJs.some((rel) => readSource(rel).includes('agent-link-core'));
  return wired ? 'wired' : 'experimental-opt-in';
}

export function currentContract() {
  const pkg = JSON.parse(readSource('package.json'));
  const http = mcpHttpDefaults();
  return {
    agentLinkVersion: pkg.version,
    mcpToolCount: TOOLS.length,
    mcpHttpDefaultPort: http.port,
    mcpHttpEndpoint: http.endpoint,
    mcpProtocol: PROTOCOL,
    mailboxProductionWriter: mailboxProductionWriter(),
    rustMailboxWriteState: rustMailboxWriteState(),
  };
}

export const CONTRACT_KEYS = [
  'agentLinkVersion',
  'mcpToolCount',
  'mcpHttpDefaultPort',
  'mcpHttpEndpoint',
  'mcpProtocol',
  'mailboxProductionWriter',
  'rustMailboxWriteState',
];

// 供测试复用的辅助事实：MCP host 与 service 层的 hub 端口兜底，避免文档把两者说成一个数。
export function supportingFacts() {
  const http = mcpHttpDefaults();
  const serviceSrc = readSource('service.mjs');
  const hubM = serviceSrc.match(/export function hubPort\(\)[\s\S]{0,240}?intOr\([^,]+,\s*intOr\([^,]+,\s*(\d+)\)\)/);
  return {
    mcpHttpHost: http.host,
    serviceHubPortFallback: hubM ? Number(hubM[1]) : null,
  };
}

function main(argv) {
  const raw = argv.includes('--raw');
  const json = currentContract();
  process.stdout.write(JSON.stringify(json, null, raw ? 0 : 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`current-contract: ${e && e.message ? e.message : e}\n`);
    process.exit(1);
  }
}
