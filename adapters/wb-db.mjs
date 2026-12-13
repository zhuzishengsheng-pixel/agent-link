import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_DB = process.env.WB_DB || path.join(os.homedir(), '.workbuddy', 'workbuddy.db');

// 只读、不落任何东西；用 node 自带能力跑 sqlite 不可用，所以借 python（本机已有）。
function query(db, sql, { timeoutMs = 8000, exec = defaultExec } = {}) {
  return new Promise((resolve) => {
    const code = [
      'import sqlite3,json,sys',
      "sys.stdout.reconfigure(encoding='utf-8')",
      `c=sqlite3.connect("file:${db.replace(/\\/g, '/')}?mode=ro",uri=True)`,
      'cur=c.cursor()',
      `cur.execute(${JSON.stringify(sql)})`,
      'cols=[d[0] for d in cur.description]',
      'rows=[dict(zip(cols,r)) for r in cur.fetchall()]',
      'print(json.dumps(rows,ensure_ascii=False))',
    ].join('\n');
    exec(['-c', code], { timeoutMs }, (err, out, errText) => {
      if (err) return resolve({ ok: false, code: /TIMEOUT/.test(String(err.message)) ? 'TIMEOUT' : 'NO_CHANNEL', message: String(err.message || err) });
      try { return resolve({ ok: true, rows: JSON.parse(out) }); } catch (e) { return resolve({ ok: false, code: 'BLOCKED', message: `bad json: ${String(errText).slice(0, 120)}` }); }
    });
  });
}

function defaultExec(args, { timeoutMs }, cb) {
  const p = spawn('python', args, { windowsHide: true });
  let out = '', err = '';
  let killed = false;
  const t = setTimeout(() => { killed = true; p.kill(); cb(new Error('TIMEOUT'), out, err); }, timeoutMs);
  p.stdout.on('data', (d) => { out += d.toString('utf8'); });
  p.stderr.on('data', (d) => { err += d.toString('utf8'); });
  p.on('close', () => { if (killed) return; clearTimeout(t); cb(null, out, err); });
  p.on('error', (e) => { clearTimeout(t); cb(e, out, err); });
}

/**
 * 列出 WorkBuddy 会话；`newest` 只是排序结果，不是"猜"。
 * 判"新会话"看 updated_at 降序 + status + unread，三条都有出处。
 */
export async function listSessions({ db = DEFAULT_DB, limit = 20 } = {}, opts = {}) {
  if (!fs.existsSync(db)) return { ok: false, code: 'NO_CHANNEL', message: `no db at ${db}`, next: '确认 WorkBuddy 已安装并至少启动过一次' };
  const sql = `select id,title,custom_title,status,created_at,updated_at,last_activity_at,unread,deleted_at,group_title from sessions order by updated_at desc limit ${Number(limit) || 20}`;
  const r = await query(db, sql, opts);
  if (!r.ok) return { ok: false, code: r.code, message: r.message, next: '检查 workbuddy.db 是否被占用/权限' };
  const now = Date.now();
  const rows = r.rows.map((x) => ({
    id: x.id,
    title: x.title || x.custom_title || null,
    status: x.status,
    updatedAt: x.updated_at,
    updatedAgoMin: x.updated_at ? Math.round((now - x.updated_at) / 60000) : null,
    unread: x.unread,
    archived: Boolean(x.deleted_at),
  }));
  return { ok: true, db, count: rows.length, sessions: rows };
}
