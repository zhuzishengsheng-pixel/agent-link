#!/usr/bin/env node
// bridge-safe-restart.mjs —— 手动执行“停桥后安全重启”：默认只评估，不重启。
//
//   node bridge-safe-restart.mjs --name win-sec           只看安全闸
//   node bridge-safe-restart.mjs --base F:/Qoder/Qoder CN 按安装根找
//   node bridge-safe-restart.mjs --name win-sec --apply   安全闸全过才拉起 wscript 助手
//
// 安全闸（缺一不可）：桥口确实没在听、App 进程存在、盘上插件就位、近 idleWindow 无会话写盘、
// 近 1 小时重启次数未超预算、距上次重启超过最小间隔。--apply 也不跳过任何一条。
import path from 'node:path';
import { resolveTargets, assessRestart, launchRestart, autoRestartArmed, idleMsFromEnv } from './bridge-health.mjs';
import { readPlan, planSummary, recordRestart } from '#ops/resume-plan.mjs';

const argv = process.argv.slice(2);
const get = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const name = get('--name');
const base = get('--base');
const apply = argv.includes('--apply');
const json = argv.includes('--json');
const noResume = argv.includes('--no-resume');
const homeArg = get('--home');
const home = homeArg ? path.resolve(homeArg) : undefined;

const targets = resolveTargets();
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const target = targets.find((t) => (name && t.name === name) || (base && norm(t.base).toLowerCase() === norm(base).toLowerCase()));

if (!target) {
  process.stderr.write(`找不到桥目标。可用：${targets.map((t) => t.name).join(', ') || '(none)'}\n`);
  process.exit(2);
}

const assessment = await assessRestart(target, { idleMs: idleMsFromEnv(), armed: autoRestartArmed() });
const plan = readPlan(home);
const resume = planSummary(plan, Date.now(), home || undefined);
const resumeActive = Boolean(resume.exists && resume.active);
const output = {
  ...assessment,
  resume: {
    ...resume,
    required: !resumeActive && !noResume,
    noResume,
    gate: resumeActive ? 'armed-plan-present' : (noResume ? 'explicit-no-resume' : 'missing-armed-plan'),
  },
};

if (apply) {
  if (!resumeActive && !noResume) {
    output.result = {
      launched: false, error: 'NO_RESUME_PLAN',
      reasons: ['没有 armed/running 的 resume-plan；重启后会话会冷掉。先 arm 计划，或显式加 --no-resume'],
    };
    process.stdout.write(JSON.stringify(output, null, json ? 2 : 1) + String.fromCharCode(10));
    process.exit(4);
  }
  if (!assessment.safe) {
    output.result = { launched: false, error: 'unsafe', reasons: assessment.safety };
  } else {
    if (resumeActive) output.resume.preRestart = await recordRestart(home || undefined, plan, 'pre-restart');
    output.result = launchRestart(target, assessment, { reason: 'manual_safe_restart' });
    if (resumeActive && output.result && output.result.launched) {
      output.resume.postRestart = await recordRestart(home || undefined, plan, 'post-restart');
    }
  }
}

process.stdout.write(JSON.stringify(output, null, json ? 2 : 1) + String.fromCharCode(10));
if (apply) process.exit(output.result && output.result.launched ? 0 : (output.result && output.result.error === 'NO_RESUME_PLAN' ? 4 : 3));
