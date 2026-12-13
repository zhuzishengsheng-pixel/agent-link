#!/usr/bin/env node
// bridge-status.mjs —— 给人和脚本看的桥状态：已加载 / 未加载 / 掉线，以及原因和能否自愈。
// 只读探测；默认顺手刷新 run/bridge-status.json 快照（--no-write 可关）。
//
//   node bridge-status.mjs           人可读
//   node bridge-status.mjs --json    机读
//   node bridge-status.mjs --no-write
import { bridgeStatusAll } from './bridge-health.mjs';
import { readPlan, planSummary } from '#ops/resume-plan.mjs';

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const noWrite = argv.includes('--no-write');

const snap = await bridgeStatusAll({ write: !noWrite });
const resume = planSummary(readPlan(), Date.now());
snap.resume = resume;

if (json) {
  process.stdout.write(JSON.stringify(snap, null, 2) + '\n');
} else {
  const L = [];
  L.push(`session-bridge 状态  ${snap.at}  autoRestart=${snap.armed ? 'armed' : 'off'}  idleWindow=${Math.round(snap.idleMs / 60000)}min`);
  for (const t of snap.targets) {
    const state = t.portOpen ? 'LOADED' : t.state.toUpperCase();
    L.push(`  ${t.name.padEnd(9)} ${String(t.port).padEnd(6)} ${state.padEnd(22)} ${t.reason || ''}`);
    L.push(`            插件 latest=${t.plugin.latestVersion || '-'} ${t.plugin.latestVerdict} ${t.plugin.matched}  catalogs=${(t.plugin.catalogs || []).map((c) => `${c.file}:${c.registered ? '有' : '无'}`).join(',') || '-'}  running=${t.runningVersion || (t.portOpen ? '(桥在线，未查进程)' : '(未启动)')}`);
    L.push(`            活跃度 ${t.activity.idle ? 'idle' : 'ACTIVE'}  最近写盘 ${t.activity.latestAgeMs == null ? '-' : `${Math.round(t.activity.latestAgeMs / 1000)}s 前`}  近窗文件 ${t.activity.activeCount}  ${t.activity.latestFile || ''}`);
    L.push(`            自愈 ${t.selfHeal.armed ? 'armed' : 'off'}  safeNow=${t.selfHeal.safeNow ? 'yes' : 'no'}${t.selfHeal.blockers.length ? `  blockers=${t.selfHeal.blockers.join(',')}` : ''}`);
  }
  if (!snap.targets.length) L.push('  没有本机桥目标（实例真源里没有带 port+installRoot 的 local-app）');
  if (resume.exists) {
    L.push(`  resume-plan ${resume.status}${resume.active ? ' (active)' : ''}  ${resume.doneCount}/${resume.total} steps  planId=${resume.planId}`);
    L.push(`             runnable=[${(resume.runnable || []).join(',')}]  deadline=${resume.deadlineAt}${resume.stalledReason ? `  STALLED=${resume.stalledReason}` : ''}`);
  } else {
    L.push('  resume-plan 无计划');
  }
  process.stdout.write(L.join('\n') + '\n');
}