// 配置即声明：把「已知会接入、但还没自注册」的实例提前登记进 hub registry。
//
// 解决的是这个体验问题：客户端/联络站只显示真正 link_register 过的实例，
// 于是用户必须先开一个 Agent 会话（让 MCP 服务起来）才能看到联系人。这里改成：
// 配置里已经写明的接入意图，先作为 source:'declared' 的联系人出现，标明「已声明·配置就绪」。
//
// 两个来源（都只读配置，不猜、不伪造）：
//   1) ~/.workbuddy/mcp.json（可被 AGENT_LINK_WORKBUDDY_MCP 覆盖）：mcpServers.*.env.AGENT_LINK_INSTANCE_NAME
//      —— MCP 服务按会话启动，所以没开会话时只有配置、没有注册。
//   2) registry 源（instances.json）里的 Windows harness 名（win-main / win-sec）
//      —— harness 是桌面实例，只有它自己连上来才会自注册。
//
// 硬规矩：
//   - 只写 name/kind/displayName/reach/note；不伪造 session/port/reportedAt。
//   - 已有 mcp-register 记录的一律跳过（真实自注册永远优先）；之后它自己 register 会自然覆盖声明。
//   - 幂等：内容没变就不写盘。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { declareAgent, homeDir, registryPath } from '#core/registry.mjs';

// harness 名的形状：win-main / win-sec 这类 Windows 桌面实例。
// linux 是另一个 hub 的 peer，workbuddy 走 mcp.json 发现，都不在这里声明。
export const HARNESS_NAME_RE = /^win-[a-z0-9-]+$/i;

export function workbuddyMcpPath(explicit = null) {
  if (explicit) return path.resolve(String(explicit));
  if (process.env.AGENT_LINK_WORKBUDDY_MCP) return path.resolve(process.env.AGENT_LINK_WORKBUDDY_MCP);
  return path.join(os.homedir(), '.workbuddy', 'mcp.json');
}

/**
 * 从 WorkBuddy 的 MCP 配置里发现 agent_link 实例（可以有多条，全部收下）。
 * 读不到文件不算错误：返回 { found:false, candidates:[] }，调用方如实标注「未发现」。
 */
export function discoverFromMcpConfig(file = workbuddyMcpPath()) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { found: false, path: file, candidates: [], error: null }; }
  let j;
  try { j = JSON.parse(raw); } catch (e) {
    return { found: true, path: file, candidates: [], error: `mcp.json 解析失败：${String((e && e.message) || e).slice(0, 200)}` };
  }
  const servers = (j && j.mcpServers && typeof j.mcpServers === 'object') ? j.mcpServers : {};
  const candidates = [];
  for (const [serverKey, cfg] of Object.entries(servers)) {
    const env = cfg && typeof cfg === 'object' && cfg.env && typeof cfg.env === 'object' ? cfg.env : null;
    const name = env && typeof env.AGENT_LINK_INSTANCE_NAME === 'string' ? env.AGENT_LINK_INSTANCE_NAME.trim() : '';
    if (!name) continue;
    const kind = env.AGENT_LINK_INSTANCE_KIND ? String(env.AGENT_LINK_INSTANCE_KIND) : 'mcp-stdio';
    const label = env.AGENT_LINK_INSTANCE_LABEL ? String(env.AGENT_LINK_INSTANCE_LABEL) : name;
    candidates.push({
      name,
      kind,
      displayName: label,
      reach: `mcp-stdio（${serverKey}）`,
      note: `mcp.json 已配置 agent_link（server=${serverKey}，stdio）；MCP 服务按会话启动，开会话并 link_register 前不会自注册`,
      via: 'mcp-config',
      configPath: file,
    });
  }
  return { found: true, path: file, candidates, error: null };
}

/**
 * 从 registry 源（instances.json 的 instances 映射）发现 harness。
 * 只认 win-* 名字或显式 harness:true 的条目；不是 harness 的不声明。
 */
export function discoverHarnesses(instances = {}) {
  const out = [];
  for (const [name, r] of Object.entries(instances || {})) {
    if (!r || typeof r !== 'object') continue;
    if (!HARNESS_NAME_RE.test(name) && r.harness !== true) continue;
    const port = Number(r.port) || null;
    out.push({
      name,
      kind: String(r.kind || r.productId || 'harness'),
      displayName: String(r.displayName || name),
      reach: r.bridge ? String(r.bridge) : (port ? `http://127.0.0.1:${port}` : null),
      note: '配置已登记（instances.json）；尚无 link_register 自注册记录',
      via: 'instances.json',
    });
  }
  return out;
}

/**
 * 收集 + 去重（同名以 mcp.json 的候选优先，因为它带着真实的实例类型/标签）。
 */
export function collectCandidates({ instances = {}, workbuddyMcp = null } = {}) {
  const mcp = discoverFromMcpConfig(workbuddyMcpPath(workbuddyMcp));
  const all = [...mcp.candidates, ...discoverHarnesses(instances)];
  const seen = new Set();
  const candidates = [];
  for (const c of all) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    candidates.push(c);
  }
  return { candidates, mcp };
}

/**
 * 执行声明。幂等；返回每个候选的结果分类，便于调用方如实汇报。
 * 形态：{ ok, path, discovered:[names], declared:[names], unchanged:[names], skipped:[{name,reason}], errors:[{name,message}] }
 */
export function declareKnown({ instances = {}, workbuddyMcp = null } = {}) {
  const { candidates, mcp } = collectCandidates({ instances, workbuddyMcp });
  const out = {
    ok: true, at: new Date().toISOString(), home: homeDir(), path: registryPath(),
    mcpConfig: { found: mcp.found, path: mcp.path, discovered: mcp.candidates.map((c) => c.name) },
    discovered: candidates.map((c) => c.name),
    declared: [], unchanged: [], skipped: [], errors: [],
  };
  if (mcp.error) out.errors.push({ name: '(mcp.json)', message: mcp.error });
  for (const c of candidates) {
    const r = declareAgent({
      name: c.name, kind: c.kind, displayName: c.displayName, reach: c.reach, note: c.note,
    });
    if (!r.ok) { out.errors.push({ name: c.name, message: r.error.message }); continue; }
    if (r.skipped) out.skipped.push({ name: c.name, reason: r.reason });
    else if (r.unchanged) out.unchanged.push(c.name);
    else out.declared.push(c.name);
  }
  if (out.errors.length) out.ok = false;
  return out;
}