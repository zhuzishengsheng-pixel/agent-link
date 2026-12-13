#!/usr/bin/env node
// 用量采集：把宿主的「一手数据」归一到 agent-link 的会话维度，落成快照。
// 为什么要放进 agent-link 而不是散在外面的脚本：
//   - 模型/成本/切换 这些事实属于「谁干了什么、花了多少」，是协议层该管的事；
//   - 数据源随宿主不同（WB 是本地 SQLite，Qoder 将来是别的），归一格式必须统一；
//   - 会话是主键，所有表都靠 sessionId 对齐，才谈得上「互相对应」。
//
// 用法：
//   node usage/collect.mjs            采集一次，写 latest.json 与当日快照
//   node usage/collect.mjs --print    采集并打印摘要
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const HOME = process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
const OUT_DIR = path.join(HOME, 'usage');

function sqlite(db, script, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const p = spawn('python', ['-c', script], { windowsHide: true, env: { ...process.env, WB_DB: db } });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, error: 'TIMEOUT' }); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d.toString('utf8'); });
    p.stderr.on('data', (d) => { err += d.toString('utf8'); });
    p.on('close', () => {
      clearTimeout(timer);
      if (err) return resolve({ ok: false, error: err.slice(0, 300) });
      try { resolve({ ok: true, data: JSON.parse(out) }); } catch { resolve({ ok: false, error: 'bad json' }); }
    });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e.message || e) }); });
  });
}

// 一次读全：会话、每会话 credit、模型切换。全部只读。
const SCRIPT = `
import sqlite3, os, json, sys
db = os.environ['WB_DB']
c = sqlite3.connect('file:' + db.replace('\\\\','/') + '?mode=ro', uri=True)
cur = c.cursor()
out = {'sessions': [], 'switches': [], 'usage': []}
try:
    cur.execute("SELECT id, title, status, model, created_at, last_activity_at, deleted_at, unread FROM sessions")
    for r in cur.fetchall():
        out['sessions'].append({'id': r[0], 'title': r[1], 'status': r[2], 'model': r[3],
            'createdAt': r[4], 'lastActivityAt': r[5], 'deletedAt': r[6], 'unread': r[7]})
except Exception as e:
    out['sessionsError'] = str(e)
try:
    cur.execute("SELECT session_id, used, size, credit_json FROM session_usage")
    for r in cur.fetchall():
        out['usage'].append({'sessionId': r[0], 'used': r[1], 'size': r[2], 'creditJson': r[3]})
except Exception as e:
    out['usageError'] = str(e)
try:
    cur.execute("SELECT session_id, from_model_name, to_model_name, created_at FROM session_model_switch_events")
    for r in cur.fetchall():
        out['switches'].append({'sessionId': r[0], 'from': r[1], 'to': r[2], 'at': r[3]})
except Exception as e:
    out['switchesError'] = str(e)
print(json.dumps(out, ensure_ascii=False))
`;

function normModel(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_]+/g, '');
}

function creditOf(json) {
  if (!json) return 0;
  try {
    const d = JSON.parse(json);
    let sum = 0;
    for (const v of Object.values(d)) if (typeof v === 'number') sum += v;
    return Math.round(sum * 100) / 100;
  } catch { return 0; }
}

async function collect() {
  const db = process.env.WB_DB || path.join(os.homedir(), '.workbuddy', 'workbuddy.db');
  if (!fs.existsSync(db)) {
    return { ok: false, error: `找不到宿主数据库：${db}`, hint: '非 WorkBuddy 宿主需要各自的 adapter' };
  }
  const r = await sqlite(db, SCRIPT);
  if (!r.ok) return { ok: false, error: r.error };

  const raw = r.data;
  const creditBy = new Map(raw.usage.map((u) => [u.sessionId, creditOf(u.creditJson)]));
  const outCnt = new Map(), inCnt = new Map();
  for (const s of raw.switches) {
    outCnt.set(normModel(s.from), (outCnt.get(normModel(s.from)) || 0) + 1);
    inCnt.set(normModel(s.to), (inCnt.get(normModel(s.to)) || 0) + 1);
  }

  const sessions = raw.sessions.map((s) => ({
    sessionId: s.id,
    title: s.title || null,
    status: s.status || null,
    model: s.model || null,
    credit: creditBy.get(s.id) || 0,
    unread: s.unread == null ? 0 : s.unread,
    lastActivityAt: s.lastActivityAt || null,
    deleted: Boolean(s.deletedAt),
    switchedOut: outCnt.get(normModel(s.model)) || 0,
    switchedIn: inCnt.get(normModel(s.model)) || 0,
  }));

  const byModel = new Map();
  for (const s of sessions) {
    const k = normModel(s.model) || '(none)';
    const cur = byModel.get(k) || { model: s.model || '(未记录)', sessions: 0, active: 0, credit: 0, switchedOut: 0, switchedIn: 0 };
    cur.sessions += 1;
    if (!s.deleted) cur.active += 1;
    cur.credit = Math.round((cur.credit + s.credit) * 100) / 100;
    cur.switchedOut = outCnt.get(k) || 0;
    cur.switchedIn = inCnt.get(k) || 0;
    byModel.set(k, cur);
  }

  const snapshot = {
    collectedAt: new Date().toISOString(),
    source: db,
    host: 'workbuddy',
    totals: {
      sessions: sessions.length,
      active: sessions.filter((s) => !s.deleted).length,
      credit: Math.round(sessions.reduce((a, s) => a + s.credit, 0) * 100) / 100,
      switches: raw.switches.length,
    },
    byModel: [...byModel.values()].sort((a, b) => b.credit - a.credit),
    sessions: sessions.sort((a, b) => String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || ''))),
    errors: [raw.sessionsError, raw.usageError, raw.switchesError].filter(Boolean),
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const latest = path.join(OUT_DIR, 'latest.json');
  const daily = path.join(OUT_DIR, `sessions-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(latest, JSON.stringify(snapshot, null, 2), 'utf8');
  fs.writeFileSync(daily, JSON.stringify(snapshot, null, 2), 'utf8');
  return { ok: true, snapshot, latest, daily };
}

const wantPrint = process.argv.includes('--print');
const res = await collect();
if (!res.ok) {
  console.error('采集失败:', res.error, res.hint || '');
  process.exit(1);
}
if (wantPrint) {
  const s = res.snapshot;
  console.log(`会话 ${s.totals.sessions}（在用 ${s.totals.active}）· 总 credit ${s.totals.credit} · 切换 ${s.totals.switches} 次`);
  console.log('--- 按模型 ---');
  for (const m of s.byModel) {
    console.log(`${m.model.padEnd(24)} 会话 ${String(m.sessions).padStart(3)} · credit ${String(m.credit).padStart(9)} · 换出 ${m.switchedOut} / 换入 ${m.switchedIn}`);
  }
}
console.log('已写入', res.latest);
