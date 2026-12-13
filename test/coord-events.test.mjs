// coord-events 分页游标 + SSE 排空/续传的行为测试。
// 隔离：每个用例自己的临时 AGENT_LINK_HOME（coord.mjs 的 homeDir() 每次调用现读 env）+ 随机高位端口，
// 不碰生产 ~/.agent-link，不起停既有服务，只做本机 127.0.0.1 的一次性客户端进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, '..', 'interface', 'client.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

// ---------- 纯函数夹具：临时 home + 直接写事件文件 ----------
function tempHome(prefix, { withLogDir = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  if (withLogDir) fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  process.env.AGENT_LINK_HOME = home;
  return { root, home, events: path.join(home, 'log', 'coord-events.jsonl') };
}
function evLine(k) { return JSON.stringify({ type: 'heartbeat', name: `n${k}`, k }); }
// rows: 要落的物理行；bad 是 1 基行号，那些行写成不可解析的垃圾
function seedEvents(file, count, { bad = [] } = {}) {
  const rows = [];
  for (let i = 0; i < count; i += 1) rows.push(evLine(i + 1));
  for (const b of bad) rows[b - 1] = '{ 这不是 JSON';
  fs.writeFileSync(file, rows.join('\n') + (rows.length ? '\n' : ''));
  return rows.length;
}
// 按契约把一页页游标走到底：任何一步不推进就判死循环，直接失败
function drain(cursor, limit) {
  const ids = [];
  let pages = 0;
  const seenBad = [];
  for (;;) {
    pages += 1;
    if (pages > 500) throw new Error(`分页未在 500 页内收敛（limit=${limit}）`);
    const r = readEvents(cursor, limit);
    if (r.hasMore && r.nextSince <= cursor) throw new Error(`游标卡住：since=${cursor} nextSince=${r.nextSince}`);
    ids.push(...r.events.map((e) => e.id));
    if (r.badFrames) seenBad.push({ page: pages, count: r.badFrames, lineIds: r.badLineIds });
    cursor = r.nextSince;
    if (!r.hasMore) return { ids, cursor, pages, seenBad };
  }
}

const coord = await import('#core/coord.mjs');
const { readEvents } = coord;

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ---------- A. 游标语义 ----------
test('readEvents：文件不存在 → 空页且游标不动', () => {
  tempHome('al-coord-ev-missing-');
  const r = readEvents(0, 200);
  assert.equal(r.ok, true);
  assert.deepEqual(r.events, []);
  assert.equal(r.nextSince, 0);
  assert.equal(r.hasMore, false);
  assert.equal(r.totalLines, 0);
  assert.equal(r.staleCursor, false);
});

test('readEvents：0/100/200/201/600 条按 limit 分页，ID 无重无漏', () => {
  for (const n of [0, 100, 200, 201, 600]) {
    const h = tempHome('al-coord-ev-page-');
    seedEvents(h.events, n);
    const first = readEvents(0, 200);
    assert.equal(first.events.length, Math.min(n, 200), `n=${n} 首页条数`);
    // 这是原 BUG 的正面对拍：旧实现这里会回 nextSince=n（尾号），把 200 之后的行整段跳掉
    assert.equal(first.nextSince, Math.min(n, 200), `n=${n} 游标只到实际扫过的位置`);
    assert.equal(first.hasMore, n > 200, `n=${n} hasMore`);
    const walked = drain(0, 200);
    assert.deepEqual(walked.ids, range(1, n), `n=${n} 逐页 ID 必须等于 1..${n}`);
    assert.equal(new Set(walked.ids).size, walked.ids.length, `n=${n} 不得重复`);
    assert.equal(walked.cursor, n, `n=${n} 末游标=行数`);
  }
});

test('readEvents：limit 夹取与游标推进上限', () => {
  const h = tempHome('al-coord-ev-limit-');
  seedEvents(h.events, 600);
  assert.equal(coord.MAX_EVENT_LIMIT, 1000);
  const big = readEvents(0, 5000);
  assert.equal(big.limit, 1000);
  assert.equal(big.events.length, 600);
  assert.equal(big.hasMore, false);
  const zero = readEvents(0, 0);
  assert.deepEqual(zero.events, []);
  assert.equal(zero.nextSince, 0, 'limit=0 是只看不动，不推进游标');
  assert.equal(zero.hasMore, true);
});

test('readEvents：坏行在首/中/尾都跳过且不死循环', () => {
  for (const bad of [[1], [5], [10], [1, 5, 10], [4, 5]]) {
    const h = tempHome('al-coord-ev-bad-');
    const total = seedEvents(h.events, 10, { bad });
    assert.equal(total, 10);
    const onePage = readEvents(0, 200);
    const good = range(1, 10).filter((k) => !bad.includes(k));
    assert.deepEqual(onePage.events.map((e) => e.id), good, `坏行 ${bad} 只应少这些 ID`);
    assert.equal(onePage.badFrames, bad.length);
    assert.deepEqual(onePage.badLineIds, bad.slice(0, 20));
    assert.equal(onePage.nextSince, 10, '游标要越过坏行');
    assert.equal(onePage.hasMore, false);
    const walked = drain(0, 2); // 小 limit 反复穿越坏行区，验证每页都有进展
    assert.deepEqual(walked.ids, good, `坏行 ${bad} 分页后仍无漏`);
    assert.equal(walked.cursor, 10);
    assert.ok(walked.seenBad.length > 0, '坏行必须有诊断，不许无声吞掉');
  }
});

test('readEvents：游标越过文件末尾（截断/换文件）→ 从头重放并报 staleCursor', () => {
  const h = tempHome('al-coord-ev-stale-');
  seedEvents(h.events, 10);
  const r = readEvents(999, 200);
  assert.equal(r.staleCursor, true);
  assert.equal(r.events.length, 10);
  assert.equal(r.nextSince, 10);
  assert.equal(r.hasMore, false);
  const exact = readEvents(10, 200);
  assert.equal(exact.staleCursor, false, '正好在末尾不算过期游标');
  assert.deepEqual(exact.events, []);
});

test('readEvents：since/limit 非负整数边界', () => {
  const h = tempHome('al-coord-ev-edge-');
  seedEvents(h.events, 5);
  for (const bad of [-1, -9999, NaN, Infinity, -Infinity, 'abc', null, undefined, '']) {
    const r = readEvents(bad, 200);
    assert.equal(r.ok, true, `since=${String(bad)} 不该抛`);
    assert.equal(r.events.length, 5, `since=${String(bad)} 归零后从头取`);
    assert.equal(r.nextSince, 5);
  }
  assert.equal(readEvents(2.9, 200).events.length, 3, '小数游标向下取整');
  assert.equal(readEvents(0, 'abc').events.length, 0, '非数 limit 归 0：只看不动');
  assert.equal(readEvents(0, 2.9).limit, 2, '小数 limit 向下取整');
  assert.equal(readEvents(0, -5).hasMore, true);
});

// ---------- A2. 提交边界：换行才算写完 ----------
test('readEvents：未以换行结尾的尾段不提交——不推进游标、不算坏行，补完后按原游标取到', () => {
  const h = tempHome('al-coord-ev-tail-');
  fs.writeFileSync(h.events, '{"type":"a"}\n{"type":"par');
  const first = readEvents(0, 200);
  assert.deepEqual(first.events.map((e) => e.id), [1], '只交付已写完的第一行');
  assert.equal(first.nextSince, 1, '游标不得越过未提交尾段（越过就把第二条永久丢了）');
  assert.equal(first.badFrames, 0, '写一半不是损坏，不该计坏行');
  assert.equal(first.hasMore, false, '只剩未提交尾段时 hasMore 必须为 false，排空链才不会空转');
  assert.ok(first.pendingTailBytes > 0, '尾段长度要能从结果里看出来');
  fs.appendFileSync(h.events, 'tial"}\n');
  const second = readEvents(first.nextSince, 200);
  assert.deepEqual(second.events.map((e) => e.id), [2], '尾段补完后接得上');
  assert.equal(second.events[0].type, 'partial');
  assert.equal(second.badFrames, 0);
  assert.equal(second.nextSince, 2);
  assert.deepEqual(readEvents(0, 200).events.map((e) => e.id), [1, 2], '从 0 重读两条都在');
});

test('readEvents：pendingTailBytes 按 UTF-8 计字节，空白尾段亦然且不动游标', () => {
  const h = tempHome('al-coord-ev-tail-bytes-');
  const frag = '{"k":"万象棋🏁';
  fs.writeFileSync(h.events, `{"n":1}\n${frag}`);
  const r = readEvents(0, 200);
  assert.equal(r.pendingTailBytes, Buffer.byteLength(frag, 'utf8'), '单位是 UTF-8 字节数');
  assert.ok(r.pendingTailBytes > frag.length, '中文 3 字节、emoji 4 字节，必须大于 JS 字符数');
  assert.equal(r.nextSince, 1, '尾段字节数怎么算都不推进游标');
  assert.equal(r.hasMore, false);
  fs.writeFileSync(h.events, '{"n":1}\n   ');
  const blank = readEvents(0, 200);
  assert.equal(blank.pendingTailBytes, 3, '未写完的纯空白尾段也报真实字节数，不归零');
  assert.equal(blank.nextSince, 1);
  assert.equal(blank.hasMore, false);
  assert.equal(blank.emptyFrames, 0, '未提交尾段不进空行计数');
  fs.writeFileSync(h.events, '{"n":1}\n');
  assert.equal(readEvents(0, 200).pendingTailBytes, 0, '整行以换行收尾时没有尾段');
});

test('readEvents：补完但损坏的行仍是坏行——带诊断跳过且只推进一次', () => {
  const h = tempHome('al-coord-ev-tail-bad-');
  fs.writeFileSync(h.events, '{"type":"a"}\n{"type":"par');
  assert.equal(readEvents(0, 200).badFrames, 0);
  fs.appendFileSync(h.events, 'sed~~\n');
  const r = readEvents(1, 200);
  assert.deepEqual(r.events, [], '完整坏行不产出事件');
  assert.equal(r.badFrames, 1);
  assert.deepEqual(r.badLineIds, [2]);
  assert.equal(r.nextSince, 2, '完整坏行推进一次，不再回来');
  assert.equal(readEvents(2, 200).badFrames, 0, '再读不重复计同一条');
});

test('readEvents：空行保留物理位置，后续行号不漂移', () => {
  const h = tempHome('al-coord-ev-blank-');
  fs.writeFileSync(h.events, '{"n":1}\n\n   \n{"n":2}\n');
  const r = readEvents(0, 200);
  assert.deepEqual(r.events.map((e) => e.id), [1, 4], '空行占行号，第二条仍落在物理第 4 行');
  assert.equal(r.emptyFrames, 2, '纯空白行按分隔处理，不计损坏');
  assert.equal(r.badFrames, 0);
  assert.equal(r.totalLines, 4);
  assert.equal(r.nextSince, 4);
});

test('readEvents：服务器行号优先，事件自带 id 不许覆盖', () => {
  const h = tempHome('al-coord-ev-srv-id-');
  fs.writeFileSync(h.events, '{"id":999,"k":"a"}\n{"id":"7","k":"b"}\n');
  const r = readEvents(0, 200);
  assert.deepEqual(r.events.map((e) => e.id), [1, 2], 'id 一律等于已消费行数');
  assert.deepEqual(r.events.map((e) => e.k), ['a', 'b'], '业务字段原样保留');
});

test('readEvents：读不动（EISDIR）时游标原样保留并带 readError', () => {
  const h = tempHome('al-coord-ev-eisdir-', { withLogDir: false });
  fs.mkdirSync(path.join(h.home, 'log', 'coord-events.jsonl'), { recursive: true });
  const r = readEvents(7, 200);
  assert.equal(r.ok, true, '读失败是诊断不是崩溃');
  assert.match(String(r.readError), /EISDIR/);
  assert.equal(r.nextSince, 7, '读失败既不推进也不重置游标');
  assert.equal(r.hasMore, false);
  assert.deepEqual(r.events, []);
});

// ---------- B. 真实 HTTP/SSE ----------
function startClient(home, port, extraEnv = {}) {
  const proc = spawn(process.execPath, [CLIENT], {
    env: { ...process.env, AGENT_LINK_HOME: home, CLIENT_PORT: String(port), AGENT_LINK_CLIENT_AUTOCONNECT: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const err = [];
  proc.stderr.on('data', (d) => err.push(String(d)));
  return waitJson(`http://127.0.0.1:${port}/api/health`).then(() => ({ proc, port, err })).catch((e) => { try { proc.kill(); } catch { /* 已退 */ } throw e; });
}
async function waitJson(url, timeoutMs = 12000) {
  const started = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch { /* 还没起来 */ }
    if (Date.now() - started > timeoutMs) throw new Error(`timeout ${url}`);
    await sleep(150);
  }
}
// SSE 读端：按帧解析 id / event / data，够 expected 条业务事件就收工（不靠服务端关闭）
function sseCollect(port, { expected, since = null, lastEventId = null, timeoutMs = 25000, stopAfterIds = null }) {
  return new Promise((resolve, reject) => {
    const ids = [];
    const notices = [];
    const req = http.get({
      host: '127.0.0.1', port, path: since == null ? '/api/coord-events' : `/api/coord-events?since=${since}`,
      headers: lastEventId == null ? {} : { 'last-event-id': String(lastEventId) },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      const timer = setTimeout(() => { req.destroy(new Error(`SSE 超时：已收 ${ids.length}/${expected}`)); }, timeoutMs);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          let id = null; let event = 'message'; const data = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('id:')) id = Number(line.slice(3).trim());
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (data.length === 0) continue; // 注释帧（keepalive / retry）
          if (event === 'message') ids.push(id);
          else notices.push({ event, id, data: data.join('') });
          if (stopAfterIds && ids.length >= stopAfterIds) { clearTimeout(timer); req.destroy(); resolve({ ids, notices, res, early: true }); return; }
        }
        if (ids.length >= expected) { clearTimeout(timer); req.destroy(); resolve({ ids, notices, res }); }
      });
      res.on('close', () => {
        clearTimeout(timer);
        if (ids.length >= expected || stopAfterIds) return;
        reject(new Error(`SSE 提前结束：已收 ${ids.length}/${expected} notices=${notices.map((n) => n.event).join(',')} err=${''}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('SSE 传输超时')));
    req.on('error', (e) => { if (!stopAfterIds) reject(e); });
  });
}

test('SSE：积压 600 条不再追加也能一次连接内全部送达', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-600-');
  seedEvents(h.events, 600);
  const port = await freePort();
  const { proc, err } = await startClient(h.home, port);
  try {
    const got = await sseCollect(port, { expected: 600 });
    assert.deepEqual(got.ids, range(1, 600), 'ID 必须严格 1..600 无重无漏（旧实现在第 200 条后跳到尾）');
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
  assert.ok(!err.join('').includes('client.mjs 起不来'), '客户端启动日志');
});

test('SSE：自动重连的 Last-Event-ID 优先于最初 URL 的 ?since', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-resume-');
  seedEvents(h.events, 600);
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    // 同一个 ?since=0 URL 再带恢复头：浏览器 new EventSource('/api/coord-events?since=0') 重连时只会带 Last-Event-ID，
    // 若初始参数抢过恢复头，每次重连都从 0 重放一遍。
    const reconnected = await sseCollect(port, { expected: 400, since: 0, lastEventId: 200 });
    assert.equal(reconnected.ids[0], 201, '重连必须从已收到之后继续');
    assert.deepEqual(reconnected.ids, range(201, 600), '不得重放 1..200');
    const first = await sseCollect(port, { expected: 10, since: 0, stopAfterIds: 3 });
    assert.equal(first.ids[0], 1, '没有恢复头时，首次连接按 ?since=0 从头取');
    const q = await sseCollect(port, { expected: 10, since: 590 });
    assert.deepEqual(q.ids, range(591, 600), '单独 ?since=590 首条 591');
    const junk = await sseCollect(port, { expected: 5, since: -3, lastEventId: 'abc', stopAfterIds: 2 });
    assert.equal(junk.ids[0], 1, '两个游标都非法时退回 0，而不是报错或跳过开头');
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true, '中途断开后客户端仍健康（排空链随连接关闭停止）');
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});

test('SSE：先挂监听后排首帧——连接建立后写入的 300 条积压自动排空', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-race-');
  seedEvents(h.events, 1);
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    const collecting = sseCollect(port, { expected: 301, timeoutMs: 30000 });
    await sleep(400); // 让连接完成首帧排空并进入监听态
    const extra = [];
    for (let i = 2; i <= 301; i += 1) extra.push(evLine(i));
    fs.appendFileSync(h.events, extra.join('\n') + '\n'); // 单批就超过 SSE_BATCH=200：靠 hasMore 自驱排空
    const got = await collecting;
    assert.deepEqual(got.ids, range(1, 301), '首帧 1 条 + 后写 300 条，一条不能少');
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});

test('SSE：运行中新落坏行 → 命名 diagnostic 帧，业务事件继续且不卡死', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-bad-');
  seedEvents(h.events, 1);
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    const collecting = sseCollect(port, { expected: 3, timeoutMs: 30000 });
    await sleep(400);
    fs.appendFileSync(h.events, '{ 坏行\n');
    fs.appendFileSync(h.events, `${evLine(2)}\n${evLine(3)}\n`);
    const got = await collecting;
    // 物理行号即 ID：1=建连前那条，2=坏行（跳过），3、4=坏行之后的两条好事件
    assert.deepEqual(got.ids, [1, 3, 4], '坏行前后都必须送达，且坏行不占 ID');
    const diag = got.notices.filter((n) => n.event === 'diagnostic');
    assert.ok(diag.length >= 1, '坏行必须显式诊断，不许无声');
    assert.match(diag.map((d) => d.data).join(''), /BAD_FRAMES_SKIPPED/);
    assert.equal(got.notices.some((n) => n.event === 'watch-error'), false, '正常目录不该报监听失效');
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});

test('SSE：游标越过末尾 → 先 resync 命名帧再从头重放', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-resync-');
  seedEvents(h.events, 5);
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    const got = await sseCollect(port, { expected: 5, since: 999, timeoutMs: 20000 });
    assert.deepEqual(got.ids, [1, 2, 3, 4, 5], '过期游标要重放，而不是静默给一个空页');
    const rs = got.notices.filter((n) => n.event === 'resync');
    assert.equal(rs.length, 1, '一次重放一条 resync');
    assert.match(rs[0].data, /cursor-past-end/);
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});

test('SSE：同一行分两段写入——尾段等写完再交付一次，不重不漏也不空转', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-tail-');
  seedEvents(h.events, 1);
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    const collecting = sseCollect(port, { expected: 2, timeoutMs: 30000 });
    await sleep(400); // 首帧排空并进入监听态
    fs.appendFileSync(h.events, '{"type":"heart'); // 半行：此刻不该交付，也不该报坏行
    await sleep(900);
    fs.appendFileSync(h.events, 'eat","k":2}\n'); // 补完：靠这次 fs 事件交付一次
    const got = await collecting;
    assert.deepEqual(got.ids, [1, 2], '分两段写入的一行只交付一次');
    assert.equal(got.notices.filter((n) => n.event === 'diagnostic').length, 0, '未提交尾段不是坏行，不许报诊断');
    assert.equal(got.notices.some((n) => n.event === 'watch-error'), false);
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});

test('SSE：事件文件读不动 → READ_FAILED 且游标保留，恢复后从原位续传', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-eisdir-');
  fs.mkdirSync(h.events, { recursive: true }); // 把事件路径造为目录：不动权限也能稳定触发 EISDIR
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    const collecting = sseCollect(port, { expected: 2, since: 1, timeoutMs: 30000 });
    await sleep(600);
    fs.rmSync(h.events, { recursive: true, force: true });
    // 先写旁路文件再改名进位：避免"文件已创建但内容为空"被误判成截断重放，那样测不到游标保留
    const staged = path.join(h.home, 'log', 'staged.jsonl');
    fs.writeFileSync(staged, `${evLine(1)}\n${evLine(2)}\n${evLine(3)}\n`);
    fs.renameSync(staged, h.events);
    const got = await collecting;
    const diag = got.notices.filter((n) => n.event === 'diagnostic').map((d) => d.data).join('');
    assert.match(diag, /READ_FAILED/);
    assert.match(diag, /EISDIR/);
    assert.deepEqual(got.ids, [2, 3], '失败期间游标停在 1：恢复后既不回退重放 1，也不跳过 2');
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});

test('SSE：事件目录不可监视 → 显式 watch-error 并关连接（不留静默连接）', { timeout: 60000 }, async () => {
  const h = tempHome('al-coord-sse-nowatch-', { withLogDir: false });
  const port = await freePort();
  const { proc } = await startClient(h.home, port);
  try {
    assert.equal(fs.existsSync(path.join(h.home, 'log')), false, '前置条件：客户端启动不得自建 log 目录，否则本例测不到监听失败');
    await assert.rejects(
      () => sseCollect(port, { expected: 1, timeoutMs: 8000 }),
      (e) => {
        assert.match(String(e.message), /SSE 提前结束/, '连接必须被关闭，而不是挂着一个永远收不到事件的流');
        assert.match(String(e.message), /watch-error/, '关闭前必须显式告知监听失败');
        return true;
      },
    );
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true, '关连接不影响客户端本身');
  } finally {
    try { proc.kill(); } catch { /* 已退 */ }
  }
});
