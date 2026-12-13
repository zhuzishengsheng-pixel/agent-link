// 读收回执（auto-ack）语义验收：读完自动 ack 到本页最大 seq；空页/超时不 ack；
// limit 截断不越界；重复读幂等；autoAck=false 不写 ack；read ack 不改任务完成状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINK = path.join(REPO, 'link.mjs');

const prevHome = process.env.AGENT_LINK_HOME;
const prevTree = process.env.AGENT_LINK_TREE_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-autoack-'));
const treeHome = path.join(home, 'project-tree');
process.env.AGENT_LINK_HOME = home;
process.env.AGENT_LINK_TREE_HOME = treeHome;
fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });

const mb = await import('#delivery/mailbox.mjs');
const ledger = await import('#core/delivery-ledger.mjs');
const { createSession, TOOLS } = await import('#protocol/mcp-core.mjs');

test.after(() => {
  if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  if (prevTree == null) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevTree;
  removeTempDir(home);
});

function cli(args) {
  const r = spawnSync(process.execPath, [LINK, ...args], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHome },
    encoding: 'utf8',
    timeout: 30000,
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 断言里会看到 stdout */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

const ackFile = (name) => path.join(home, 'run', `inbox-ack-${name}.json`);
const ackEvents = (name) => ledger.readEvents({ to: name }).filter((e) => e.evt === 'ack');

test('工具描述：autoAck 是读收回执，明确不等于任务完成', () => {
  const inboxTool = TOOLS.find((t) => t.name === 'link_inbox');
  assert.ok(inboxTool.inputSchema.properties.autoAck, 'link_inbox 必须有 autoAck 参数');
  assert.equal(inboxTool.inputSchema.properties.autoAck.type, 'boolean');
  assert.match(inboxTool.description, /读收回执/);
  assert.match(inboxTool.description, /不等于任务完成/);
  const ackTool = TOOLS.find((t) => t.name === 'link_ack');
  assert.match(ackTool.description, /不表示任务完成/);
});

test('非空页：--auto-ack 把 ack 推到本页最大 seq，记录 ackKind=read', async () => {
  for (const text of ['one', 'two', 'three']) await mb.deliver({ from: 'sender', to: 'auto1', text });
  const r = cli(['inbox', '--name', 'auto1', '--since', '0', '--auto-ack']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.messages.map((m) => m.seq), [1, 2, 3]);
  assert.equal(r.json.autoAck.state, 'acked');
  assert.equal(r.json.autoAck.ackedUpTo, 3);
  assert.equal(r.json.autoAck.ackKind, 'read');
  assert.equal(r.json.autoAck.msgIds.length, 3);
  assert.equal(r.json.readCursorPersisted, true, 'observed 游标同时落盘');
  assert.equal(mb.readAckCursor('auto1'), 3);
  const file = JSON.parse(fs.readFileSync(ackFile('auto1'), 'utf8'));
  assert.equal(file.cursor, 3);
  assert.equal(file.ackKind, 'read');
  const ev = ackEvents('auto1');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].upTo, 3);
  assert.equal(ev[0].ackKind, 'read');
  assert.equal(ledger.peerState('auto1').ackUpTo, 3);
});

test('--ack-on-read 是 --auto-ack 的别名；手工 ack 仍标 manual', async () => {
  await mb.deliver({ from: 'sender', to: 'auto1', text: 'four' });
  const r = cli(['inbox', '--name', 'auto1', '--since', '3', '--ack-on-read']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.autoAck.state, 'acked');
  assert.equal(r.json.autoAck.ackedUpTo, 4);

  await mb.deliver({ from: 'sender', to: 'manual1', text: 'x' });
  const a = await mb.ack({ name: 'manual1', upTo: 1 });
  assert.equal(a.acked, true);
  assert.equal(a.ackKind, 'manual');
  assert.equal(JSON.parse(fs.readFileSync(ackFile('manual1'), 'utf8')).ackKind, 'manual');
  assert.equal(ackEvents('manual1')[0].ackKind, 'manual');
});

test('无 flag 时输出不带 autoAck；空页不 ack', async () => {
  await mb.deliver({ from: 'sender', to: 'auto2', text: 'only' });
  const plain = cli(['inbox', '--name', 'auto2', '--since', '0']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.json.messages.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(plain.json, 'autoAck'), false);
  assert.equal(fs.existsSync(ackFile('auto2')), false, '不传 flag 不许写 ack');

  const empty = cli(['inbox', '--name', 'auto2', '--since', '1', '--auto-ack']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.json.messages.length, 0);
  assert.equal(empty.json.autoAck.state, 'skipped');
  assert.equal(empty.json.autoAck.reason, 'empty');
  assert.equal(fs.existsSync(ackFile('auto2')), false);
  assert.equal(ackEvents('auto2').length, 0);
});

test('--wait 超时不 ack', () => {
  const r = cli(['inbox', '--name', 'auto2', '--since', '1', '--wait', '1', '--auto-ack']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.timedOut, true);
  assert.equal(r.json.messages.length, 0);
  assert.equal(r.json.autoAck.state, 'skipped');
  assert.equal(r.json.autoAck.reason, 'timeout');
  assert.equal(fs.existsSync(ackFile('auto2')), false);
  assert.equal(ackEvents('auto2').length, 0);
});

test('limit 截断：只 ack 返回页，不碰未返回的更后消息', async () => {
  for (let i = 1; i <= 5; i += 1) await mb.deliver({ from: 'sender', to: 'auto3', text: `m${i}` });
  const r = cli(['inbox', '--name', 'auto3', '--since', '0', '--limit', '2', '--auto-ack']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.messages.map((m) => m.seq), [1, 2]);
  assert.equal(r.json.maxSeq, 5);
  assert.equal(r.json.autoAck.ackedUpTo, 2);
  assert.equal(mb.readAckCursor('auto3'), 2);
  const ev = ackEvents('auto3');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].upTo, 2, '未返回的 seq 3-5 不许被 ack');
});

test('重复读幂等：同一 since 再读不追加第二条 ack，游标文件不被重写', () => {
  const before = fs.readFileSync(ackFile('auto3'), 'utf8');
  const r = cli(['inbox', '--name', 'auto3', '--since', '0', '--limit', '2', '--auto-ack']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.autoAck.state, 'unchanged');
  assert.equal(r.json.autoAck.ackedUpTo, 2);
  assert.equal(fs.readFileSync(ackFile('auto3'), 'utf8'), before);
  assert.equal(ackEvents('auto3').length, 1);
});

test('MCP link_inbox：autoAck=false 不写 ack；autoAck=true 只发读收回执', async () => {
  await mb.deliver({ from: 'sender', to: 'mcp1', text: 'a' });
  await mb.deliver({ from: 'sender', to: 'mcp1', text: 'b' });
  const session = createSession({});

  const off = await session.callTool('link_inbox', { name: 'mcp1', since: 0 });
  const offObj = JSON.parse(off.content[0].text);
  assert.equal(offObj.ok, true);
  assert.equal(offObj.messages.length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(offObj, 'autoAck'), false);
  assert.equal(fs.existsSync(ackFile('mcp1')), false);
  assert.equal(ackEvents('mcp1').length, 0);

  const on = await session.callTool('link_inbox', { name: 'mcp1', since: 0, autoAck: true });
  const onObj = JSON.parse(on.content[0].text);
  assert.equal(onObj.autoAck.state, 'acked');
  assert.equal(onObj.autoAck.ackedUpTo, 2);
  assert.equal(onObj.autoAck.ackKind, 'read');
  assert.equal(onObj.autoAck.msgIds.length, 2);
  assert.equal(mb.readAckCursor('mcp1'), 2);
  assert.equal(ackEvents('mcp1')[0].ackKind, 'read');
});

test('读收回执不改任务完成状态：任务树条目字节不变，任务仍是 pending', async () => {
  const ts = await import('#core/tree-store.mjs');
  const created = await ts.addTaskEntry({ project: 'AutoAckProj', title: 'proof task', createdBy: 'tester', who: 'tester' });
  assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300));
  const taskId = created.task.id;
  const entriesPath = path.join(treeHome, 'entries.jsonl');
  const before = fs.readFileSync(entriesPath);

  await mb.deliver({ from: 'sender', to: 'taskuser', text: '请执行', meta: { kind: 'task', taskId } });
  const r = cli(['inbox', '--name', 'taskuser', '--since', '0', '--auto-ack']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.autoAck.state, 'acked');
  assert.equal(r.json.autoAck.ackKind, 'read');

  const after = fs.readFileSync(entriesPath);
  assert.equal(Buffer.compare(before, after), 0, '读回收据不许写任务树');
  const list = await ts.listTasksFromTree({ project: 'AutoAckProj' });
  assert.equal(list.ok, true);
  const task = list.tasks.find((t) => t.id === taskId);
  assert.ok(task, '任务还在');
  assert.equal(task.status, 'pending', 'ack 消息不等于任务完成');
  assert.equal(ackEvents('taskuser').length, 1, '只记读收回执一条');
});