#!/usr/bin/env node
// G-TREE-03 CLI：plan 只读；apply/restore 必须真实注册身份、逐项审批与 --confirm true。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { treeHome, defaultRegistryPath, repoPath } from '#core/tree.mjs';
import { planQuarantine, applyQuarantine, restoreQuarantine } from '#tree/tree-quarantine.mjs';
import { decideApproval } from '#protocol/action-tier.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  return [
    '用法：',
    '  node tools/tree-quarantine-files.mjs plan --out <新清单.json> [--limit 200]',
    '  node tools/tree-quarantine-files.mjs apply --plan <清单> --candidate <id> --who <注册名> [--approval <id>] --confirm true',
    '  node tools/tree-quarantine-files.mjs restore --op <quarantine/operations/op-...> --who <注册名> [--approval <id>] --confirm true',
    '  node tools/tree-quarantine-files.mjs approve --approval <id> --by <审批人>',
    '',
    '可选：--tree-home <绝对路径> --agent-home <绝对路径> --registry <registry.md> --repo <代码仓> --roots-config <agent-roots.json>',
    'plan 默认只读；未带 approval 的 apply/restore 只创建 pending，不移动文件。',
  ].join('\n');
}

function parse(argv) {
  const args = { candidateIds: [] };
  const flags = new Set(['out', 'limit', 'plan', 'candidate', 'who', 'approval', 'confirm', 'note', 'op', 'by', 'tree-home', 'agent-home', 'registry', 'repo', 'roots-config']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`位置参数不受支持：${token}`);
    const key = token.slice(2);
    if (!flags.has(key)) throw new Error(`未知参数：${token}`);
    const value = argv[i + 1];
    if (value == null || value.startsWith('--')) throw new Error(`参数缺值：${token}`);
    i += 1;
    if (key === 'candidate') args.candidateIds.push(value);
    else args[key] = value;
  }
  return args;
}

function context(args) {
  const agentHome = args['agent-home'] ? path.resolve(args['agent-home']) : (process.env.AGENT_LINK_HOME || null);
  const env = agentHome ? { ...process.env, AGENT_LINK_HOME: agentHome } : process.env;
  return {
    treeHomeDir: args['tree-home'] ? path.resolve(args['tree-home']) : treeHome(env),
    registryMd: args.registry ? path.resolve(args.registry) : defaultRegistryPath(env),
    repo: args.repo ? path.resolve(args.repo) : repoPath(env),
    rootsConfig: args['roots-config'] ? path.resolve(args['roots-config']) : path.join(HERE, 'config', 'agent-roots.json'),
    agentHome,
    env,
  };
}

async function main(argv) {
  const mode = argv[0];
  if (!['plan', 'apply', 'restore', 'approve'].includes(mode)) return { ok: false, error: { code: 'USAGE', message: usage() } };
  const args = parse(argv.slice(1));
  const ctx = context(args);
  if (mode === 'approve') {
    if (!args.approval || !args.by) return { ok: false, error: { code: 'BAD_INPUT', message: 'approve 需要 --approval 与 --by' } };
    return decideApproval({ approvalId: args.approval, decision: 'approve', by: args.by, home: ctx.treeHomeDir, effectHome: ctx.agentHome });
  }
  if (mode === 'plan') {
    return planQuarantine({ ...ctx, out: args.out, limit: args.limit == null ? undefined : Number(args.limit) });
  }
  if (args.confirm !== 'true') return { ok: false, error: { code: 'CONFIRM_REQUIRED', message: '必须显式传 --confirm true' } };
  if (mode === 'apply') {
    return applyQuarantine({
      ...ctx,
      planPath: args.plan,
      candidateIds: args.candidateIds,
      who: args.who,
      approvalId: args.approval,
      confirm: true,
      note: args.note,
    });
  }
  return restoreQuarantine({
    ...ctx,
    opPath: args.op,
    who: args.who,
    approvalId: args.approval,
    confirm: true,
    note: args.note,
  });
}

const result = await main(process.argv.slice(2));
process.stdout.write(JSON.stringify(result, null, 2) + '\n');
if (!result.ok) process.exitCode = 1;
