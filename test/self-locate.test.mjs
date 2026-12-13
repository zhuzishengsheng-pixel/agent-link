import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateSelf, sessionIdFromTranscript } from '#identity/self-locate.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'self-locate-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const A = '11111111-2222-3333-4444-555555555555';
const B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function newProjectsDir() {
  return fs.mkdtempSync(path.join(root, 'p-'));
}

function mk(projectsDir, dir, uuid, mtimeMs) {
  const d = path.join(projectsDir, dir);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, `${uuid}.jsonl`);
  fs.writeFileSync(f, '{}\n');
  if (mtimeMs) fs.utimesSync(f, new Date(mtimeMs), new Date(mtimeMs));
  return f;
}

test('转录路径最精确：文件名即 sessionId', () => {
  const r = locateSelf({ transcriptPath: `/x/y/${A}.jsonl`, projectsDir: newProjectsDir() });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, A);
  assert.equal(r.via, 'transcript');
});

test('非 jsonl 或文件名无 UUID 一律不认', () => {
  assert.equal(sessionIdFromTranscript('/x/y.json'), null);
  assert.equal(sessionIdFromTranscript('/x/notes.jsonl'), null);
  assert.equal(sessionIdFromTranscript(''), null);
  const r = locateSelf({ transcriptPath: '/x/notes.jsonl', projectsDir: newProjectsDir() });
  assert.equal(r.ok, false);
  assert.equal(r.sessionId, null);
});

test('workspace 目录里只有一个会话记录 → 半精确定位', () => {
  const p = newProjectsDir();
  mk(p, 'd-work-2026-12-10-22-33-14', A, Date.now());
  const r = locateSelf({ workspace: '/d/work/2026-12-10-22-33-14', projectsDir: p });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, A);
  assert.equal(r.via, 'workspace');
});

test('workspace 命中多个会话 → 不猜，回候选', () => {
  const p = newProjectsDir();
  mk(p, 'd-work-2026-12-11-01-02-03', A, Date.now() - 1000);
  mk(p, 'd-work-2026-12-11-01-02-03', B, Date.now() - 2000);
  const r = locateSelf({ workspace: '/q/2026-12-11-01-02-03', projectsDir: p });
  assert.equal(r.ok, false);
  assert.equal(r.sessionId, null);
  assert.equal(r.candidates.length, 2);
  assert.match(r.reason, /不是一对一/);
});

test('不做时间推断：再新的文件也不拿来猜', () => {
  const p = newProjectsDir();
  const now = Date.now();
  mk(p, 'd-a-x-1', A, now - 1000);
  mk(p, 'd-b-x-2', B, now - 3600000);
  const r = locateSelf({ projectsDir: p });
  assert.equal(r.ok, false, '没有一对一映射就必须失败，不能因为文件新就认');
  assert.equal(r.sessionId, null);
  assert.match(r.reason, /不做时间推断/);
});

test('缺少线索时不编造：候选为空、原因明确', () => {
  const r = locateSelf({ projectsDir: newProjectsDir() });
  assert.equal(r.ok, false);
  assert.equal(r.sessionId, null);
  assert.equal(r.candidates.length, 0);
  assert.match(r.reason, /transcriptPath 或 workspace/);
});

test('没有任何会话记录 → 明确失败，不抛异常', () => {
  const r = locateSelf({ projectsDir: path.join(root, 'does-not-exist') });
  assert.equal(r.ok, false);
  assert.equal(r.sessionId, null);
  assert.equal(r.candidates.length, 0);
});
