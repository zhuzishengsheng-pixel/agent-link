// source-events.mjs —— 只为新增能力提供的统一事件日志：append-only、去重键、现有 file-lock。
// 旧 mailbox / task / approval 日志仍是各自的事实源，不迁移、不复制。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from '#core/file-lock.mjs';

function homeDir(home) { return path.resolve(home || process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
export function sourceEventsPath(home) { return path.join(homeDir(home), 'log', 'source-events.jsonl'); }

function parseLines(text) {
  const events = [];
  let badFrames = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j && typeof j === 'object' && j.eventId) events.push(j);
      else badFrames += 1;
    } catch { badFrames += 1; }
  }
  return { events, badFrames };
}

export function readSourceEvents({ home, sourceId = null, since = 0, limit = 500 } = {}) {
  const p = sourceEventsPath(home);
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, path: p, events: [], total: 0, badFrames: 0, missing: true };
    return { ok: false, path: p, events: [], total: 0, badFrames: 0, error: { code: 'READ_FAILED', message: String((e && e.message) || e).slice(0, 200) } };
  }
  const { events, badFrames } = parseLines(text);
  let rows = events;
  if (sourceId) rows = rows.filter((e) => e.sourceId === sourceId);
  rows = rows.filter((e) => Number(e.seq) > Number(since || 0));
  const total = rows.length;
  const capped = Math.max(0, Math.min(Number(limit) || 500, 5000));
  return { ok: true, path: p, events: rows.slice(-capped), total, badFrames, missing: false };
}

export async function appendSourceEvent({
  sourceId, kind, dedupeKey = null, subject = null, payload = null, at = null, home,
} = {}) {
  if (!sourceId || typeof sourceId !== 'string') return { ok: false, error: { code: 'BAD_INPUT', message: 'sourceId 必填' } };
  if (!kind || typeof kind !== 'string') return { ok: false, error: { code: 'BAD_INPUT', message: 'kind 必填' } };
  if (payload != null && typeof payload !== 'object') return { ok: false, error: { code: 'BAD_INPUT', message: 'payload 必须是对象或 null' } };
  const p = sourceEventsPath(home);
  const lock = `${p}.lock`;
  const out = await withFileLock(lock, async () => {
    let events = [], badFrames = 0;
    try {
      const r = parseLines(fs.readFileSync(p, 'utf8'));
      events = r.events;
      badFrames = r.badFrames;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return { ok: false, error: { code: 'READ_FAILED', message: String((e && e.message) || e).slice(0, 200) } };
    }
    if (dedupeKey) {
      const prev = events.find((e) => e.sourceId === sourceId && e.dedupeKey === dedupeKey);
      if (prev) return { ok: true, duplicate: true, event: prev, path: p, total: events.length, badFrames };
    }
    const seq = events.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0) + 1;
    const event = {
      v: 1,
      eventId: `evt_${crypto.randomUUID()}`,
      seq,
      sourceId,
      kind,
      dedupeKey: dedupeKey ? String(dedupeKey) : null,
      subject: subject == null ? null : String(subject).slice(0, 500),
      payload: payload == null ? null : payload,
      at: at || new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fd = fs.openSync(p, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(event) + '\n');
      try { fs.fsyncSync(fd); } catch { /* 某些平台不支持 fsync 目录/文件句柄 */ }
    } finally { fs.closeSync(fd); }
    return { ok: true, duplicate: false, event, path: p, total: events.length + 1, badFrames };
  });
  return out;
}

export default { sourceEventsPath, readSourceEvents, appendSourceEvent };