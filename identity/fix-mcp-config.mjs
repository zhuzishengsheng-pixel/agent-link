#!/usr/bin/env node
// 把 agent-link 以 stdio 方式写进某个 harness 的 mcp.json。
//
// 不内置任何本机路径：目标文件、server 路径、数据目录全部由参数 / 环境 / 模块位置推导，
// 所以在任何机器、任何账户下都能用。
//
// 用法：
//   node identity/fix-mcp-config.mjs [目标 mcp.json]
//   AGENT_LINK_MCP_CONFIG=/path/to/mcp.json node identity/fix-mcp-config.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..', 'mcp-server.mjs');
const HOME = process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
const TARGET = process.argv[2]
  || process.env.AGENT_LINK_MCP_CONFIG
  || path.join(os.homedir(), '.workbuddy', 'mcp.json');

if (!fs.existsSync(SERVER)) {
  console.error(JSON.stringify({ ok: false, error: 'mcp-server.mjs 不存在', server: SERVER }, null, 2));
  process.exit(1);
}

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(TARGET, 'utf8')); } catch (e) {
  console.error(JSON.stringify({ ok: false, error: '目标 mcp.json 读不了', target: TARGET, detail: String((e && e.message) || e).slice(0, 160) }, null, 2));
  process.exit(1);
}

cfg.mcpServers = cfg.mcpServers || {};
cfg.mcpServers.agent_link = {
  type: 'stdio',
  command: process.execPath, // 当前 Node，不写死安装路径
  args: [SERVER],
  env: { AGENT_LINK_HOME: HOME },
};
fs.writeFileSync(TARGET, `${JSON.stringify(cfg, null, 2)}\n`);

const entry = cfg.mcpServers.agent_link;
console.log(JSON.stringify({
  ok: true,
  target: TARGET,
  entry,
  checks: {
    commandExists: fs.existsSync(entry.command),
    serverExists: fs.existsSync(entry.args[0]),
  },
}, null, 2));
