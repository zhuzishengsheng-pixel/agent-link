#!/usr/bin/env node
// 发布验收：核对「快照本地 HEAD」与「GitHub 远端 HEAD」是否一致。
//
// 为什么要有这个（2026-12-14 教训）：
//   发完「请推送」就结束回合、等对方回执——结果 main 读了没推，
//   一天后才发现 GitHub 仍停在旧 commit。人对人的"等回执"靠不住，必须能一键核对。
//
// 判据（2026-12-15 修正）：比 **tree**（内容树），不是比 commit sha。
//   推送方若用 GitHub API "快进挂载"（创建新 commit 带同一 tree），commit 对象不同（author/date 不同 → sha 不同），
//   但文件内容一字不差。比 sha 会把已更新误判成"未推"。tree 相同才算内容一致。
//
// 用法：
//   node tools/verify-publish.mjs --snapshot D:/AgentCache/agent-link-public-v8
//   node tools/verify-publish.mjs --snapshot <dir> --repo <owner/name>
// 退出码：0 内容一致；2 不一致（还没推上去）；3 查不到（网络/仓库/快照不是 git 仓）
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const snapshot = path.resolve(arg('snapshot', 'D:/AgentCache/agent-link-public-v8'));
const repo = arg('repo', 'zhuzishengsheng-pixel/agent-link');

function localInfo() {
  try {
    const head = execFileSync('git', ['-C', snapshot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const tree = execFileSync('git', ['-C', snapshot, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    return head && tree ? { head, tree } : null;
  } catch { return null; }
}

async function remoteInfo() {
  const res = await fetch(`https://api.github.com/repos/${repo}/commits?per_page=1`, {
    headers: { 'user-agent': 'agent-link-verify-publish', accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  const j = await res.json();
  const c = Array.isArray(j) ? j[0] : null;
  return {
    head: (c && c.sha) || null,
    tree: (c && c.commit && c.commit.tree && c.commit.tree.sha) || null,
  };
}

const local = localInfo();
if (!local) {
  console.log(JSON.stringify({ ok: false, error: '快照不是 git 仓库或读不到 HEAD', snapshot }, null, 2));
  process.exit(3);
}

try {
  const remote = await remoteInfo();
  // 内容判据 = tree 相等；commit 对象不同只说明推送方用了 API 挂载，不代表没推。
  const match = Boolean(remote.tree) && remote.tree === local.tree;
  console.log(JSON.stringify({
    ok: match,
    snapshot,
    repo,
    localHead: local.head,
    remoteHead: remote.head,
    localTree: local.tree,
    remoteTree: remote.tree,
    shaEqual: remote.head === local.head,
    match,
  }, null, 2));
  process.exit(match ? 0 : 2);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e), snapshot, repo, localHead: local.head, localTree: local.tree }, null, 2));
  process.exit(3);
}
