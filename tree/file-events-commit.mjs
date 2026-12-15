#!/usr/bin/env node
// file-events-commit.mjs —— 文件层 ↔ 项目层（git commit）的**查询侧**关联。
//
// 背景（2026-12-15 探针结论）：
//   file-events 账本是 append-only（无 update/annotate 接口），gitCommit 字段只能在事件写入时定；
//   而事件发生在 commit 之前 → 「事后回填」做不到，写时带 gitCommit 只会是父 commit（不是这次推进）。
//   所以连接放在查询侧：git show 的 diff（权威文件清单）↔ file-events 同 path 的事件。
//   纯读：不改账本、不写树、不写任何文件。
//
// 语义（别混）：
//   - linked  = 事件路径出现在该 commit 的 diff 里，且事件时间不晚于提交时间
//   - pending = 路径命中但事件在提交之后（还没被任何 commit 收进去）
//   - unmatched = commit 改了但账本里没有对应事件（采集缺失，如实报）
//
// 用法：
//   node tree/file-events-commit.mjs --repo <git目录> [--commit HEAD] [--json]
//   node tree/file-events-commit.mjs --repo <git目录> --events <events.jsonl 路径>   # 指定事件源（默认真实账本）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const STATUS = { A: 'add', M: 'modify', D: 'delete', R: 'rename', C: 'copy', T: 'modify' };

export function commitInfo(repo, commit = 'HEAD') {
  const out = execFileSync('git', ['-C', repo, 'show', '-s', '--format=%H%x00%cI%x00%s', commit], { encoding: 'utf8' }).trim();
  const [sha, date, subject] = out.split('\0');
  return { sha, date, subject };
}

export function commitDiff(repo, commit = 'HEAD') {
  const raw = execFileSync('git', ['-C', repo, 'show', '--name-status', '--format=', '-M', commit], { encoding: 'utf8' });
  const files = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(/^([A-Z])(\d*)\t(.*)$/);
    if (!m) continue;
    const st = m[1];
    const rest = m[3];
    if (st === 'R' || st === 'C') {
      const parts = rest.split('\t');
      files.push({ action: st === 'R' ? 'rename' : 'copy', from: parts[0], path: parts[parts.length - 1] });
    } else {
      files.push({ action: STATUS[st] || 'modify', path: rest });
    }
  }
  return files;
}

/** 事件绝对路径 → 仓库相对路径（正斜杠）；不在仓库内返回 null（不硬塞） */
export function relInRepo(repo, absPath) {
  if (!absPath) return null;
  let rel;
  try { rel = path.relative(path.resolve(repo), path.resolve(String(absPath))); } catch { return null; }
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

/**
 * 关联一次 commit 与一组 file-events 事件。
 * @param {{repo:string, commit?:string, events:Array<object>}} p
 */
export function linkCommit({ repo, commit = 'HEAD', events = [] } = {}) {
  const info = commitInfo(repo, commit);
  const diff = commitDiff(repo, commit);
  const commitAt = Date.parse(info.date);
  const byRel = new Map();
  for (const e of events) {
    const rel = relInRepo(repo, e && e.path);
    if (!rel) continue;
    if (!byRel.has(rel)) byRel.set(rel, []);
    byRel.get(rel).push(e);
  }
  const linked = [];
  const pending = [];
  const files = diff.map((d) => {
    const evs = byRel.get(d.path) || [];
    const hit = [];
    for (const e of evs) {
      const at = Date.parse(e.at || e.mtime || 0);
      const isLinked = Number.isFinite(at) && at <= commitAt;
      const row = { eventId: e.eventId || null, action: e.action || null, at: e.at || null, batchId: e.batchId || null, linked: isLinked };
      (isLinked ? linked : pending).push({ ...row, path: d.path });
      hit.push(row);
    }
    return { ...d, events: hit, matched: hit.length > 0 };
  });
  const eventRel = new Set();
  for (const e of events) { const rel = relInRepo(repo, e && e.path); if (rel) eventRel.add(rel); }
  const diffPaths = new Set(diff.map((d) => d.path));
  const unmatched = diff.filter((d) => !byRel.has(d.path)).map((d) => d.path);
  const outside = events.filter((e) => !relInRepo(repo, e && e.path)).length;
  return {
    commit: { sha: info.sha, short: info.sha.slice(0, 7), date: info.date, subject: info.subject },
    diffCount: diff.length,
    eventCount: events.length,
    linkedCount: linked.length,
    pendingCount: pending.length,
    outsideRepo: outside,
    files,
    linked,
    pending,
    unmatched,
    // 同一路径在历史里多次改时会重复命中（本次不做归属唯一化，如实标）
    note: unmatched.length ? '有 diff 文件没有对应事件（采集缺失）' : (events.length && !linked.length && !pending.length ? '事件路径都不在本仓库内' : null),
  };
}

// ---------------------------------------------------------------- CLI

function arg(args, name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

function main() {
  const args = process.argv.slice(2);
  const repoArg = arg(args, 'repo', '');
  if (!repoArg) {
    console.error('用法：node tree/file-events-commit.mjs --repo <git目录> [--commit HEAD] [--events <events.jsonl>] [--json]');
    process.exit(2);
  }
  const repo = path.resolve(repoArg);
  const commit = arg(args, 'commit', 'HEAD');
  const eventsFile = arg(args, 'events', null);
  let events = [];
  if (eventsFile) {
    events = fs.readFileSync(eventsFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } else {
    const home = process.env.AGENT_LINK_TREE_HOME || path.join(process.env.AGENT_LINK_HOME || path.join(process.env.USERPROFILE || '', '.agent-link'), 'project-tree');
    const ef = path.join(home, 'agent-file-events', 'events.jsonl');
    if (fs.existsSync(ef)) events = fs.readFileSync(ef, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  }
  const r = linkCommit({ repo, commit, events });
  console.log(JSON.stringify(r, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

// probe-2026-12-15: 真实变更（触发 file-events 事件，用于 commit↔事件 全量真实测试）

// probe-raw-2026-12-15: 真实变更 #2（触发 file-events 事件）
