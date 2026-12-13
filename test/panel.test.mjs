import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { registerAgent } from '#core/registry.mjs';
import { deliver, inbox } from '#delivery/mailbox.mjs';
import { createProjectEntry, addTaskEntry, updateTaskEntry, deliverTaskEntry } from '#core/tree-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'panel', 'server.mjs');

// 起隔离面板：AGENT_LINK_HOME 指向临时根，端口随机高位避免撞车。
function startPanel(home) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [SERVER], {
      env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 8000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, port, base: `http://127.0.0.1:${port}` }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

const post = (base, p, obj) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) }).then((x) => x.json());

test('Panel 新线：registry 联系人 + mailbox 聊天 + 两层溯源 + 动态索引 + SSE', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-newline-'));
  const prevHome = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;

  // 用新线模块播种（与面板子进程共享同一 home）：注册 peers、双向信箱、项目任务 + 真实产物文件。
  registerAgent({ name: 'alpha', kind: 'qoder', displayName: '阿尔法', capabilities: ['coding'], reach: 'native:9001' });
  registerAgent({ name: 'beta', kind: 'cursor', capabilities: ['review'] });
  await deliver({ from: 'alpha', to: 'beta', text: 'hello beta' });
  await deliver({ from: 'beta', to: 'alpha', text: 'hi alpha' });
  const pc = await createProjectEntry({ name: '溯源项目', createdBy: 'panel' });
  const t1 = await addTaskEntry({ project: '溯源项目', title: '写产物', assignee: 'alpha', createdBy: 'mgr' });
  const artDir = path.join(home, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  const artPath = path.join(artDir, 'out.txt');
  fs.writeFileSync(artPath, 'artifact-bytes-123');
  await deliverTaskEntry({ project: '溯源项目', task: t1.task.id, artifact: artPath, by: 'alpha' });
  const t2 = await addTaskEntry({ project: '溯源项目', title: '缺产物', createdBy: 'mgr' });
  await updateTaskEntry({ project: '溯源项目', task: t2.task.id, status: 'running', artifact: path.join(home, 'nope.bin'), updatedBy: 'beta' });
  const projectId = pc.project.id;

  const { proc, base } = await startPanel(home);
  t.after(() => {
    proc.kill();
    if (prevHome === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
    removeTempDir(home);
  });

  await t.test('GET /api/index 聚合 peers/projects/messages（联系人来自 registry，无老线 instances）', async () => {
    const r = await fetch(`${base}/api/index`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.peerCount, 2);
    const names = r.peers.map((p) => p.name);
    assert.ok(names.includes('alpha') && names.includes('beta'));
    assert.equal(r.instances, undefined, '不应再有老线 state.json instances');
    const alpha = r.peers.find((p) => p.name === 'alpha');
    assert.equal(alpha.kind, 'qoder');
    assert.deepEqual(alpha.capabilities, ['coding']);
    assert.equal(alpha.reach, 'native:9001');
    assert.equal(alpha.online, true);
    const seeded = r.projects.find((p) => p.id === projectId);
    assert.ok(seeded, '种子项目应在索引里');
    assert.equal(seeded.taskCount, 2);
    assert.equal(seeded.byStatus.done, 1);
    assert.equal(seeded.byStatus.running, 1);
    assert.ok(r.messageCount >= 2);
    assert.ok(r.updatedAt);
    assert.ok(r.pointers.provenance.includes('/api/provenance'));
    assert.ok(seeded.tasks[0].provenance.includes('/api/provenance?project='));
  });

  await t.test('GET /api/messages 聚合双向信箱：稳定 id、来源文件、按 at 排序、peer 过滤', async () => {
    const r = await fetch(`${base}/api/messages`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.ok(r.total >= 2);
    const texts = r.messages.map((m) => m.text);
    assert.ok(texts.includes('hello beta') && texts.includes('hi alpha'));
    for (const m of r.messages) {
      assert.ok(m.id.includes(':'), 'id 应是 file:line');
      assert.ok(m.file.endsWith('.jsonl'));
      assert.equal(typeof m.line, 'number');
      assert.ok('from' in m && 'to' in m && 'at' in m && 'meta' in m);
    }
    const ats = r.messages.map((m) => Date.parse(m.at));
    for (let i = 1; i < ats.length; i++) assert.ok(ats[i] >= ats[i - 1], '应按 at 升序');
    const pa = await fetch(`${base}/api/messages?peer=alpha`).then((x) => x.json());
    assert.ok(pa.messages.length >= 1);
    assert.ok(pa.messages.every((m) => m.from === 'alpha' || m.to === 'alpha'));
  });

  await t.test('POST /api/send 私聊 → 进对方 mailbox（新线，不走 ChatNut 房间）', async () => {
    const before = inbox({ name: 'beta' }).total;
    const r = await post(base, '/api/send', { to: 'beta', text: 'panel 私聊' });
    assert.equal(r.ok, true);
    assert.equal(r.delivered, false);
    assert.equal(r.deliveryState, 'queued');
    assert.equal(r.via, 'mailbox');
    assert.equal(r.message.from, 'panel');
    const after = inbox({ name: 'beta' });
    assert.equal(after.total, before + 1);
    assert.equal(after.messages[after.messages.length - 1].text, 'panel 私聊');
  });

  await t.test('POST /api/send 群聊 @名字 → 只发被 @ 的', async () => {
    const a0 = inbox({ name: 'alpha' }).total, b0 = inbox({ name: 'beta' }).total;
    const r = await post(base, '/api/send', { to: '__group__', text: '@alpha 只给你' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(inbox({ name: 'alpha' }).total, a0 + 1);
    assert.equal(inbox({ name: 'beta' }).total, b0);
  });

  await t.test('POST /api/send 群聊无 @ → 发给所有 peer', async () => {
    const a0 = inbox({ name: 'alpha' }).total, b0 = inbox({ name: 'beta' }).total;
    const r = await post(base, '/api/send', { to: '__group__', text: '大家好' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 2);
    assert.equal(inbox({ name: 'alpha' }).total, a0 + 1);
    assert.equal(inbox({ name: 'beta' }).total, b0 + 1);
  });

  await t.test('POST /api/send 非法收件人 → BAD_INPUT，面板不崩', async () => {
    const r = await post(base, '/api/send', { to: '../evil', text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BAD_INPUT');
    const idx = await fetch(`${base}/api/index`).then((x) => x.json());
    assert.equal(idx.ok, true);
  });

  await t.test('GET /api/provenance 结构化溯源 + 产物文件证据（bytes/sha256/mtime）', async () => {
    const r = await fetch(`${base}/api/provenance?project=${encodeURIComponent(projectId)}&task=1`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.task.createdBy, 'mgr');
    assert.equal(r.task.updatedBy, 'alpha');
    assert.equal(r.task.assignee, 'alpha');
    assert.equal(r.task.status, 'done');
    assert.ok(r.task.createdAt && r.task.updatedAt);
    assert.equal(r.project.id, projectId);
    assert.ok('gitPath' in r.project && 'createdAt' in r.project);
    assert.ok(Array.isArray(r.task.history) && r.task.history.length >= 2);
    assert.ok(r.task.history.every((h) => 'who' in h && 'when' in h && 'what' in h));
    const ev = r.artifactEvidence;
    assert.equal(ev.exists, true);
    assert.equal(ev.missing, false);
    assert.equal(ev.path, artPath);
    const expected = fs.readFileSync(artPath);
    assert.equal(ev.bytes, expected.length);
    assert.equal(ev.sha256, crypto.createHash('sha256').update(expected).digest('hex'));
    assert.ok(ev.mtime);
    assert.ok(r.pointers.self.includes('/api/provenance'));
  });

  await t.test('GET /api/provenance 产物不存在 → missing，绝不谎报', async () => {
    const r = await fetch(`${base}/api/provenance?project=${encodeURIComponent(projectId)}&task=2`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.artifactEvidence.exists, false);
    assert.equal(r.artifactEvidence.missing, true);
    assert.equal(r.artifactEvidence.sha256, undefined);
  });

  await t.test('GET /api/provenance 缺参数 → 400', async () => {
    const res = await fetch(`${base}/api/provenance?project=${encodeURIComponent('溯源项目')}`);
    assert.equal(res.status, 400);
  });

  await t.test('SSE 事件驱动：mailbox 新消息 → 推 index（不轮询）', async () => {
    const ac = new AbortController();
    const res = await fetch(`${base}/api/events`, { signal: AbortSignal.any([ac.signal, AbortSignal.timeout(8000)]) });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').includes('text/event-stream'));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const probe = 'sse-probe-' + Date.now();
    await deliver({ from: 'alpha', to: 'beta', text: probe }); // 测试进程与面板共享 home，触发面板 fs.watch
    const found = await (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) return false;
          buf += dec.decode(value, { stream: true });
          if (buf.includes(probe)) return true;
        }
      } catch { return false; }
    })();
    try { await reader.cancel(); } catch { /* 已关 */ }
    ac.abort();
    assert.ok(found, 'SSE 应事件驱动推送含新消息的 index');
    assert.ok(buf.includes('event: index'));
  });

  await t.test('GET / 302 到主界面；GET /kernel 返回内核调试页（CSP + 第三个索引 tab）；静态路径穿越被挡', async () => {
    // panel 不再是第二个界面：根路径一律把人类送回 client 8780。
    const r = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), process.env.AGENT_LINK_CLIENT_URL || 'http://127.0.0.1:8780/');
    // 前端只剩内核调试页 /kernel，静态资源仍按根路径可达（app.js 里的绝对引用不破）。
    const k = await fetch(`${base}/kernel`);
    assert.equal(k.status, 200);
    assert.ok(k.headers.get('content-security-policy').includes("default-src 'self'"));
    const html = await k.text();
    assert.ok(html.includes('智能体联络站'));
    assert.ok(html.includes('这是数据内核调试页，主界面在 client 8780'), '内核页应明示主界面在 8780');
    assert.ok(html.includes('data-view="index"'), '应有第三个索引 tab');
    assert.ok(html.includes('data-view="task">项目'), '任务 tab 的可见文案应为「项目」');
    assert.ok(!html.includes('任务板'), '「任务板」文案已改名为「项目」');
    assert.equal((await fetch(`${base}/app.js`)).status, 200);
    const bad = await fetch(`${base}/foo%5C..%5Cserver.mjs`);
    assert.equal(bad.status, 400);
  });

  await t.test('POST 非 JSON → 415；超大 body → 413', async () => {
    const ct = await fetch(`${base}/api/send`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(ct.status, 415);
    const big = JSON.stringify({ to: 'beta', text: 'a'.repeat(70000) });
    const bigRes = await fetch(`${base}/api/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
    assert.equal(bigRes.status, 413);
  });

  await t.test('POST /api/task add/update 落 projects 并进索引，记 updatedBy/history', async () => {
    const add = await post(base, '/api/task', { action: 'add', project: '溯源项目', title: '面板加的任务' });
    assert.equal(add.ok, true);
    assert.equal(add.task.createdBy, 'panel');
    const tid = add.task.id;
    const up = await post(base, '/api/task', { action: 'update', project: '溯源项目', taskId: tid, status: 'running' });
    assert.equal(up.ok, true);
    assert.equal(up.task.updatedBy, 'panel');
    assert.ok(up.task.history.length >= 2);
    const idx = await fetch(`${base}/api/index`).then((x) => x.json());
    const seeded = idx.projects.find((p) => p.id === projectId);
    assert.equal(seeded.taskCount, 3);
  });

  await t.test('gitStatus：索引与溯源都带只读 git 状态（未绑目录 → no-git-path）', async () => {
    const idx = await fetch(`${base}/api/index`).then((x) => x.json());
    const p = idx.projects.find((x) => x.id === projectId);
    assert.ok(p, '溯源项目 应在索引里');
    assert.ok(p.gitStatus, '索引项目应带 gitStatus');
    assert.equal(p.gitStatus.available, false);
    assert.equal(p.gitStatus.reason, 'no-git-path');
    const prov = await fetch(`${base}/api/provenance?project=${encodeURIComponent(projectId)}&task=1`).then((x) => x.json());
    assert.ok(prov.project.gitStatus, '溯源 project 层应带 gitStatus');
    assert.equal(prov.project.gitStatus.available, false);
  });

  await t.test('gitStatus：面板建项目传 gitPath → 索引/溯源显示分支与短提交；坏路径只提醒', { skip: NO_GIT }, async () => {
    const repoDir = path.join(home, 'git-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args) => spawnSync('git', args, { cwd: repoDir, windowsHide: true, encoding: 'utf8', timeout: 30000 });
    assert.equal(git(['init']).status, 0);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a');
    assert.equal(git(['add', '-A']).status, 0);
    const c = git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', '面板提交']);
    assert.equal(c.status, 0, c.stderr);

    const bad = await post(base, '/api/task', { action: 'create-project', name: '路径不存在项目', gitPath: path.join(home, 'nope-dir') });
    assert.equal(bad.ok, true, '坏路径不阻断建项目');
    assert.equal(bad.warnings.length, 1);
    const good = await post(base, '/api/task', { action: 'create-project', name: '面板 git 项目', gitPath: repoDir });
    assert.equal(good.ok, true);
    assert.equal(good.project.gitPath, repoDir);
    assert.deepEqual(good.warnings, []);

    const idx = await fetch(`${base}/api/index`).then((x) => x.json());
    const p = idx.projects.find((x) => x.id === 'p:面板-git-项目');
    assert.ok(p);
    assert.equal(p.gitStatus.available, true);
    assert.ok(p.gitStatus.branch === 'master' || p.gitStatus.branch === 'main', `branch=${p.gitStatus.branch}`);
    assert.ok(/^[0-9a-f]{7,}$/.test(p.gitStatus.commit.short));
    assert.equal(p.gitStatus.commit.subject, '面板提交');
    assert.ok(!Number.isNaN(Date.parse(p.gitStatus.commit.time)));
    const badItem = idx.projects.find((x) => x.id === 'p:路径不存在项目');
    assert.equal(badItem.gitStatus.available, false);
    assert.equal(badItem.gitStatus.reason, 'path-not-found');

    const add = await post(base, '/api/task', { action: 'add', project: '面板-git-项目', title: '带版本的任务' });
    assert.equal(add.ok, true);
    const prov = await fetch(`${base}/api/provenance?project=${encodeURIComponent('p:面板-git-项目')}&task=${add.task.id}`).then((x) => x.json());
    assert.equal(prov.project.gitStatus.available, true);
    assert.equal(prov.project.gitStatus.commit.subject, '面板提交');
  });
});

// 本机有没有 git 决定真实仓库用例是否跳过（无 git 环境仍要跑完其余契约）。
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

// 独立隔离根：mailbox 路径是普通文件 → deliver 的 mkdirSync 抛错 → /api/send 结构化 CONFIG 兜底，面板不崩。
test('Panel /api/send deliver 抛错 → CONFIG 兜底（保留上一轮语义）', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-config-'));
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ instances: { alpha: { kind: 'agent', displayName: 'alpha', capabilities: [], reportedAt: new Date().toISOString(), source: 'mcp-register' } } }));
  fs.writeFileSync(path.join(home, 'mailbox'), 'i am a file, not a dir'); // 使 mailboxDir 不可 mkdir
  const { proc, base } = await startPanel(home);
  t.after(() => { proc.kill(); removeTempDir(home); });

  await t.test('send → ok:false delivered:false error.code CONFIG', async () => {
    const r = await post(base, '/api/send', { to: 'alpha', text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.delivered, false);
    assert.equal(r.error.code, 'CONFIG');
    assert.ok(r.error.next);
  });

  await t.test('面板仍活着：/api/index ok，peers 来自 registry', async () => {
    const r = await fetch(`${base}/api/index`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.peerCount, 1);
    assert.deepEqual(r.messages, []);
  });
});