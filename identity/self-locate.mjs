// 会话自定位：身份只允许「确定」和「不知道」两种结果，没有「大概是」。
//
// 确定来源只有两条，都是可核对的一对一映射：
//   1) transcript —— 转录文件路径里的 UUID 就是 sessionId；宿主按会话注入，不会串。
//   2) workspace  —— projects 下同名目录里**恰好只有一个** .jsonl，目录与会话一对一。
//
// 任何推断一律不做（文件时间、最近修改、目录相近）：猜错就是冒充别人，
// 代价远高于「不知道」。定位不到就返回 ok:false + 候选，由人或上游显式指定。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MAX_CANDIDATES = 5;

// 只接受 .jsonl 转录路径，且文件名里要有完整 UUID；别的一律不认。
export function sessionIdFromTranscript(p) {
  if (typeof p !== 'string' || !p) return null;
  if (!/\.jsonl$/i.test(p)) return null;
  const m = p.match(UUID_RE);
  return m ? m[0].toLowerCase() : null;
}

export function defaultProjectsDir(homedir = os.homedir()) {
  return path.join(homedir, '.workbuddy', 'projects');
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

function listTranscripts(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.jsonl$/i.test(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!UUID_RE.test(name)) continue;
    const sessionId = sessionIdFromTranscript(name);
    if (!sessionId) continue;
    out.push({ sessionId, file: path.join(dir, name) });
  }
  return out;
}

function brief(rows) {
  return rows.slice(0, MAX_CANDIDATES).map((r) => ({ sessionId: r.sessionId, file: r.file }));
}

export function locateSelf({ transcriptPath = null, workspace = null, projectsDir = null } = {}) {
  const base = projectsDir || defaultProjectsDir();

  // 1) 转录路径：一对一，精确
  const fromTranscript = sessionIdFromTranscript(transcriptPath);
  if (fromTranscript) {
    return { ok: true, sessionId: fromTranscript, via: 'transcript', candidates: [] };
  }

  // 2) workspace 目录：目录名与 workspace 对应，且目录里恰好一个会话记录才算确定
  const wsName = workspace ? path.basename(String(workspace).replace(/[\\/]+$/, '')) : null;
  if (wsName) {
    const hitDirs = listDirs(base).filter((d) => d.toLowerCase().endsWith(wsName.toLowerCase()));
    if (!hitDirs.length) {
      return { ok: false, sessionId: null, via: null, candidates: [], reason: `projects 下没有以「${wsName}」结尾的目录，无法定位` };
    }
    const rows = hitDirs.flatMap((d) => listTranscripts(path.join(base, d)));
    if (rows.length === 1) {
      return { ok: true, sessionId: rows[0].sessionId, via: 'workspace', candidates: [] };
    }
    return {
      ok: false, sessionId: null, via: null, candidates: brief(rows),
      reason: `该 workspace 对应 ${hitDirs.length} 个目录、${rows.length} 个会话记录，不是一对一；请直接给 transcriptPath`,
    };
  }

  return { ok: false, sessionId: null, via: null, candidates: [], reason: '缺少定位线索：需要 transcriptPath 或 workspace 之一，不做时间推断' };
}
