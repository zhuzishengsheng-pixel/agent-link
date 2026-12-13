// closeout.test.mjs —— 工作收尾：只测纯函数与记录写入，全程临时 home，不碰真 ~/.agent-link。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';

const prev = {
  home: process.env.AGENT_LINK_HOME,
  tree: process.env.AGENT_LINK_TREE_HOME,
  repo: process.env.AGENT_LINK_REPO,
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'closeout-'));
process.env.AGENT_LINK_HOME = path.join(root, 'home');
process.env.AGENT_LINK_TREE_HOME = path.join(root, 'home', 'project-tree');
process.env.AGENT_LINK_REPO = path.join(root, 'repo');
fs.mkdirSync(process.env.AGENT_LINK_TREE_HOME, { recursive: true });
fs.mkdirSync(process.env.AGENT_LINK_REPO, { recursive: true });

const co = await import('#core/closeout.mjs');
const s = await import('#core/tree-store.mjs');
const { createSession, TOOLS } = await import('#protocol/mcp-core.mjs');

const HOME = process.env.AGENT_LINK_HOME;
const TREE = process.env.AGENT_LINK_TREE_HOME;

test.after(() => {
  for (const [k, v] of Object.entries(prev)) {
    const name = k === 'home' ? 'AGENT_LINK_HOME' : k === 'tree' ? 'AGENT_LINK_TREE_HOME' : 'AGENT_LINK_REPO';
    if (v === undefined) delete process.env[name]; else process.env[name] = v;
  }
  removeTempDir(root);
});

function closeoutLines() {
  const dir = path.join(TREE, 'closeout');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}\.jsonl$/.test(x)).sort()) {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const line of raw.split(/\r?\n/).filter((x) => x.trim())) out.push(JSON.parse(line));
  }
  return out;
}

// 测试工作区本身就在 OS 临时目录（Windows 上常为 D:\Temp\...）下，默认规则里的 "Temp/" 标记
// 会把这里的所有产物都判成 temp —— 那是正确行为，只是挡住了分类/评级的其他分支。
// 所以写盘测试用一份“去掉 Temp/ 标记”的规则变体；默认规则逐字校验在上一条测试里。
function rulesForDiskTest() {
  const r = co.defaultRules();
  r.classify.tempPathMarkers = r.classify.tempPathMarkers.filter((m) => m !== 'Temp/');
  return r;
}

test('规则文件：首次运行写入默认值；内置默认与文件同构', () => {
  const p = co.rulesPath(HOME);
  assert.equal(fs.existsSync(p), false, '临时 home 里本来没有规则文件');
  const r = co.loadRules({ home: HOME });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.equal(r.rules.version, 1);
  assert.equal(fs.existsSync(p), true);
  const onDisk = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.deepEqual(onDisk.classify.scratchPolicies, ['scratch']);
  assert.equal(onDisk.verdict.archiveMinBytes, 52428800);
  // 再读一次：不再重写，内容一致
  const again = co.loadRules({ home: HOME });
  assert.equal(again.created, false);
  assert.equal(again.rules.verdict.archiveMinBytes, 52428800);
});

test('分类：路径标记 > scratch 策略 > media > doc > code > unknown；大小写不敏感', () => {
  const rules = co.defaultRules();
  const at = (p, extra = {}) => co.classifyArtifact({ path: p, bytes: 1, isDirectory: false, ...extra }, rules);
  assert.equal(at('D:/proj/_work/tmp.bin'), 'temp', '_work/ 路径');
  assert.equal(at('C:\\proj\\_work\\out.mp4'), 'temp', '反斜杠 _work 也命中（统一正斜杠后）');
  assert.equal(at('/tmp/clip.mp4'), 'temp');
  assert.equal(at('D:/cache/al-cascade/blob.md'), 'temp', 'al-cascade 标记');
  assert.equal(at('D:/Proj/_WORK/video.mp4'), 'temp', '大小写混写路径也命中');
  assert.equal(at('D:/data/clip.mp4', { retention: { policy: 'scratch' } }), 'temp', 'scratch retention 优先于扩展名');
  assert.equal(at('D:/data/clip.mp4'), 'media');
  assert.equal(at('D:/data/shot.PNG'), 'media');
  assert.equal(at('D:/docs/README.md'), 'doc');
  assert.equal(at('D:/docs/report.MD'), 'doc');
  assert.equal(at('D:/code/closeout.mjs'), 'code');
  assert.equal(at('D:/code/data.json'), 'code');
  assert.equal(at('D:/code/run'), 'unknown', '无扩展名');
  assert.equal(at('D:/code/archive.zip'), 'unknown', '未收录扩展名');
});

test('评级：temp→disposable；大媒体未引用→archive；被引用/未超阈值→keep；unknown→keep', () => {
  const rules = co.defaultRules();
  const min = rules.verdict.archiveMinBytes;
  assert.equal(co.verdictOf({ class: 'temp', bytes: 10, referenced: false }, rules), 'disposable');
  assert.equal(co.verdictOf({ class: 'media', bytes: min + 1, referenced: false }, rules), 'archive');
  assert.equal(co.verdictOf({ class: 'media', bytes: min + 1, referenced: true }, rules), 'keep', '被引用的媒体保留');
  assert.equal(co.verdictOf({ class: 'media', bytes: min, referenced: false }, rules), 'keep', '等于阈值不算“超过”');
  assert.equal(co.verdictOf({ class: 'media', bytes: 1024, referenced: false }, rules), 'keep');
  assert.equal(co.verdictOf({ class: 'unknown', bytes: min * 10, referenced: false }, rules), 'keep', 'unknown 保守不误删');
  assert.equal(co.verdictOf({ class: 'doc', bytes: min * 10, referenced: false }, rules), 'keep');
});

test('进度：按 project 统计 done/running/pending/blocked；deltaDone 0 与 1', () => {
  const nodes = [
    { id: 'p:x', type: 'project', parentId: 'root', title: '项目X', status: null },
    { id: 'p:x/i:1', type: 'iteration', parentId: 'p:x', title: '轮次1', status: null },
    { id: 'p:x/i:1/t:1', type: 'task', parentId: 'p:x/i:1', title: '做完的', status: 'done' },
    { id: 'p:x/i:1/t:2', type: 'task', parentId: 'p:x/i:1', title: '在做的', status: 'running' },
    { id: 'p:x/t:3', type: 'task', parentId: 'p:x', title: '待办的', status: 'pending' },
    { id: 'p:x/t:4', type: 'task', parentId: 'p:x', title: '卡住的', status: 'blocked' },
    { id: 'p:y', type: 'project', parentId: 'root', title: '项目Y', status: null },
    { id: 'p:y/t:1', type: 'task', parentId: 'p:y', title: '别的项目的', status: 'done' },
  ];
  const a = co.summarizeProgress(nodes, { projectId: 'p:x', taskId: 'p:x/i:1/t:1' });
  assert.equal(a.total, 4);
  assert.equal(a.done, 1);
  assert.equal(a.running, 1);
  assert.equal(a.pending, 1);
  assert.equal(a.blocked, 1);
  assert.equal(a.deltaDone, 0, '本来 status 就是 done → 0');
  assert.equal(a.project.title, '项目X');
  const b = co.summarizeProgress(nodes, { projectId: 'p:x', taskId: 'p:x/i:1/t:2' });
  assert.equal(b.deltaDone, 1, '进行中 → 本次 +1');
  assert.equal(b.done, 1, '只统计该 project');
});

test('renderHuman：含标题、项目、进度、产物四段', () => {
  const record = co.collectCloseout({
    task: { id: 'p:x/t:1', title: '收尾这个任务', status: 'done', projectId: 'p:x', projectTitle: '项目X', who: 'bot', note: '一句补充' },
    nodes: [
      { id: 'p:x', type: 'project', parentId: 'root', title: '项目X', status: null },
      { id: 'p:x/t:1', type: 'task', parentId: 'p:x', title: '收尾这个任务', status: 'done' },
    ],
    artifacts: [
      { path: path.join(root, 'a.md'), bytes: 2048, isDirectory: false },
      { path: path.join(root, '_work', 'big.mp4'), bytes: 60 * 1024 * 1024, isDirectory: false },
    ],
    rules: (() => {
      const r = co.defaultRules();
      r.classify.tempPathMarkers = r.classify.tempPathMarkers.filter((m) => m !== 'Temp/');
      return r;
    })(),
    now: '2026-12-11T09:00:00.000Z',
  });
  assert.equal(record.at, '2026-12-11T09:00:00.000Z');
  assert.equal(record.who, 'bot');
  assert.equal(record.note, '一句补充');
  assert.equal(record.rulesVersion, 1);
  assert.equal(record.artifacts.length, 2);
  assert.equal(record.artifacts[0].class, 'doc');
  assert.equal(record.artifacts[0].verdict, 'keep');
  assert.equal(record.artifacts[1].class, 'temp');
  assert.equal(record.artifacts[1].verdict, 'disposable');

  const human = co.renderHuman(record);
  const lines = human.split('\n');
  assert.match(lines[0], /^收尾 · 收尾这个任务$/);
  assert.match(lines[1], /^项目 {2}项目X$/);
  assert.match(lines[2], /^进度 {2}1 完成 \/ 0 进行中 \/ 0 待办 {2}（本次 \+0）$/);
  assert.match(lines[3], /^产物 {2}2 项$/);
  assert.equal(lines.length, 6, '4 段 + 2 个产物');
  assert.match(lines[4], /doc .* keep/);
});

test('MCP：非 done 调 link_closeout 返回 NOT_CLOSED；验收后自动落一条；显式再收一次 append', async () => {
  assert.ok(TOOLS.some((t) => t.name === 'link_closeout'));
  assert.ok(TOOLS.some((t) => t.name === 'link_closeout_list'));

  // 走盘上规则文件：closeout 在验收自动触发时读的就是它。用去掉 Temp/ 的变体（见 rulesForDiskTest）。
  fs.writeFileSync(co.rulesPath(HOME), `${JSON.stringify(rulesForDiskTest(), null, 2)}\n`, 'utf8');

  const p = await s.createProjectEntry({ name: '收尾项目', createdBy: 'tester' });
  assert.equal(p.ok, true, JSON.stringify(p));
  const t = await s.addTaskEntry({ project: '收尾项目', title: '做完的活', createdBy: 'tester' });
  assert.equal(t.ok, true, JSON.stringify(t));

  const session = createSession({ configSnippet: { type: 'stdio' } });
  const reg = JSON.parse((await session.callTool('link_register', { name: 'closeout-bot', sessionId: 'sess-closeout-1' })).content[0].text);
  assert.equal(reg.ok, true, JSON.stringify(reg));

  const early = JSON.parse((await session.callTool('link_closeout', { task: t.task.id })).content[0].text);
  assert.equal(early.ok, false);
  assert.equal(early.error.code, 'NOT_CLOSED');
  assert.match(early.error.next, /先交付并验收/);

  const artifact = path.join(root, 'out.md');
  fs.writeFileSync(artifact, '# done\n');
  const delivered = await s.deliverTaskEntry({ project: '收尾项目', task: t.task.id, artifact, by: 'tester' });
  assert.equal(delivered.ok, true);
  const accepted = await s.acceptTaskEntry({
    project: '收尾项目', task: t.task.id, decision: 'accept',
    evidence: { kind: 'artifact', ref: artifact }, by: 'tester',
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.closeout.recorded, true);

  const afterAccept = closeoutLines();
  assert.equal(afterAccept.length, 1, '验收成功路径自动记一条（无需 agent 写）');
  const auto = afterAccept[0];
  assert.equal(auto.taskId, t.task.id);
  assert.equal(auto.who, 'tester');
  assert.equal(auto.rulesVersion, 1);
  assert.equal(auto.status, 'done');
  assert.equal(auto.projectTitle, '收尾项目');
  assert.equal(auto.artifacts.length, 1);
  assert.equal(auto.artifacts[0].verdict, 'keep');
  assert.equal(auto.artifacts[0].referenced, true);

  const before = fs.readFileSync(path.join(TREE, 'closeout', `${auto.at.slice(0, 7)}.jsonl`), 'utf8');
  const manual = JSON.parse((await session.callTool('link_closeout', { task: t.task.id, note: '手动再收一次' })).content[0].text);
  assert.equal(manual.ok, true, JSON.stringify(manual));
  assert.equal(manual.record.who, 'closeout-bot', 'who 取当前已注册会话，不自报');
  assert.equal(manual.record.note, '手动再收一次');
  assert.equal(manual.record.rulesVersion, 1);
  assert.equal(manual.human.split('\n')[0], '收尾 · 做完的活');

  const after = fs.readFileSync(path.join(TREE, 'closeout', `${auto.at.slice(0, 7)}.jsonl`), 'utf8');
  assert.ok(after.startsWith(before), 'append-only：旧内容原样保留');
  const all = closeoutLines();
  assert.equal(all.length, 2, '两行都在');
  assert.equal(all[0].taskId, t.task.id);
  assert.equal(all[1].taskId, t.task.id);
  assert.equal(all[1].who, 'closeout-bot');

  const list = JSON.parse((await session.callTool('link_closeout_list', { limit: 5 })).content[0].text);
  assert.equal(list.ok, true);
  assert.equal(list.records.length, 2);
  assert.equal(list.records[0].note, '手动再收一次', '最新在前');
  assert.match(list.human, /收尾 · 做完的活/);
});

test('没有产物的任务也记一条（产物 0 项），不因缺失而跳过', async () => {
  const p = await s.createProjectEntry({ name: '空产物项目', createdBy: 'tester' });
  assert.equal(p.ok, true, JSON.stringify(p));
  const t = await s.addTaskEntry({ project: '空产物项目', title: '没有产物的活', createdBy: 'tester' });
  const d = await s.deliverTaskEntry({ project: '空产物项目', task: t.task.id, by: 'tester' });
  assert.equal(d.ok, true, JSON.stringify(d));
  const a = await s.acceptTaskEntry({ project: '空产物项目', task: t.task.id, decision: 'accept', evidence: { kind: 'human' }, by: 'tester' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.closeout.recorded, true);
  const rec = closeoutLines().find((r) => r.taskId === t.task.id);
  assert.ok(rec, '没有 artifacts 也要有收尾记录');
  assert.equal(rec.artifacts.length, 0);
  assert.match(co.renderHuman(rec), /产物 {2}0 项/);
});
