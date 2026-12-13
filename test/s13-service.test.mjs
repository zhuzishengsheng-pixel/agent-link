import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVICE = path.join(__dirname, '..', 'service.mjs');

// 隔离：临时 home + 随机高位端口，绝不碰真实 ~/.agent-link 和 8790/8791/8780。
function tmpHome(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-link-svc-${tag}-`));
}

async function freePorts(count = 1) {
  const servers = [];
  const ports = [];
  try {
    for (let i = 0; i < count; i += 1) {
      const server = net.createServer();
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      ports.push(server.address().port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

function runService(args, home, ports, env = {}) {
  const r = spawnSync(process.execPath, [SERVICE, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      AGENT_LINK_HOME: home,
      AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'),
      AGENT_LINK_MCP_PORT: String(ports.hub),
      PANEL_PORT: String(ports.panel),
      CLIENT_PORT: String(ports.client),
      AGENT_LINK_CLIENT_AUTOCONNECT: '0',
      ...env,
    },
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function jsonStatus(home, ports, env = {}) {
  const r = runService(['status', '--json'], home, ports, env);
  return { code: r.code, json: JSON.parse(r.out) };
}

function pidsOf(status) {
  return Object.fromEntries(status.json.services.map((s) => [s.name, s.pid]));
}

async function waitChildExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  let timer;
  try {
    await Promise.race([
      once(child, 'exit'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('fake tunnel did not exit')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('service.mjs: start 幂等 → status 绿 → stop 干净', { timeout: 120000 }, async () => {
  const home = tmpHome('a');
  const [hub, panel, client] = await freePorts(3);
  const ports = { hub, panel, client };
  try {
    const before = jsonStatus(home, ports);
    assert.equal(before.code, 1, '未启动时 status 应退出 1');
    assert.equal(before.json.ok, false);
    assert.ok(before.json.services.every((s) => s.alive === false));

    const start = runService(['start'], home, ports);
    assert.equal(start.code, 0, `start 应成功：${start.out}`);

    const st = jsonStatus(home, ports);
    assert.equal(st.code, 0, `启动后 status 应退出 0：${st.code}`);
    assert.equal(st.json.ok, true);
    for (const s of st.json.services) {
      assert.equal(s.alive, true, `${s.name} 应活着`);
      assert.equal(s.http, 200);
      assert.equal(s.health.home, path.resolve(home), `${s.name} 应上报同一个 home`);
    }
    assert.equal(st.json.homeMismatch, false);
    // PID 文件确实落在 home/run 下，且指向活进程
    for (const name of ['hub', 'panel']) {
      const rec = JSON.parse(fs.readFileSync(path.join(home, 'run', `${name}.pid`), 'utf8'));
      assert.equal(rec.home, path.resolve(home));
      assert.ok(rec.pid > 0);
    }

    // 再 start 一次：幂等，不报错、不换 pid
    const again = runService(['start'], home, ports);
    assert.equal(again.code, 0);
    assert.match(again.out, /ALREADY-RUNNING/);

    const stop = runService(['stop'], home, ports);
    assert.equal(stop.code, 0, `stop 应成功：${stop.out}`);
    assert.match(stop.out, /STOPPED/);

    const after = jsonStatus(home, ports);
    assert.equal(after.code, 1, '停完 status 应退出 1');
    assert.ok(after.json.services.every((s) => s.alive === false));
    assert.ok(!after.json.services.some((s) => s.stalePidFile), 'stop 后不应留下残留 PID 文件');
  } finally {
    runService(['stop'], home, ports); // 失败中途也收拾干净
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('service.mjs: restart --service 只换目标 PID，并清理 client 隧道', { timeout: 180000 }, async () => {
  const home = tmpHome('restart-one');
  const [hub, panel, client] = await freePorts(3);
  const ports = { hub, panel, client };
  const env = {
    AGENT_LINK_CLIENT: '1',
    AGENT_LINK_BRIDGE_WATCH: '0',
    AGENT_LINK_WB_NOTIFY: '0',
    AGENT_LINK_MAIL_WAKER: '0',
    AGENT_LINK_RESUME_WATCH: '0',
    AGENT_LINK_EFFECT_RUNNER: '0',
  };
  let fakeTunnel = null;
  try {
    const start = runService(['start', '--json'], home, ports, env);
    assert.equal(start.code, 0, `start 应成功：${start.out}`);
    const before = pidsOf(jsonStatus(home, ports, env));
    assert.deepEqual(Object.keys(before).sort(), ['client', 'hub', 'panel']);

    const bad = runService(['restart', '--service', 'hub', '--json'], home, ports, env);
    assert.equal(bad.code, 2, 'hub 不在单服务重启白名单');
    assert.match(bad.out, /只允许 client 或 panel/);
    assert.deepEqual(pidsOf(jsonStatus(home, ports, env)), before, '非法目标不得换任何 PID');

    const [fakePort] = await freePorts();
    fakeTunnel = spawn(process.execPath, [
      '-e', 'setTimeout(()=>{},60000)', 'ssh', '-L', `127.0.0.1:${fakePort}:127.0.0.1:${ports.panel}`,
    ], { stdio: 'ignore', windowsHide: true });
    await once(fakeTunnel, 'spawn');
    fs.writeFileSync(path.join(home, 'client-state.json'), JSON.stringify({
      tunnels: { probe: { pid: fakeTunnel.pid, localPanelPort: fakePort } },
    }));

    const clientRestart = runService(['restart', '--service', 'client', '--json'], home, ports, env);
    assert.equal(clientRestart.code, 0, `client restart 应成功：${clientRestart.out}`);
    const clientResult = JSON.parse(clientRestart.out);
    assert.equal(clientResult.ok, true);
    assert.equal(clientResult.service, 'client');
    assert.equal(clientResult.stop.state, 'stopped');
    assert.equal(clientResult.start.state, 'started');
    assert.notEqual(clientResult.stop.pid, clientResult.start.pid);
    assert.ok(clientResult.tunnels.some((t) => t.pid === fakeTunnel.pid && t.stopped), 'client restart 应核验并清理已登记隧道');
    await waitChildExit(fakeTunnel);

    const afterClient = pidsOf(jsonStatus(home, ports, env));
    assert.notEqual(afterClient.client, before.client);
    assert.equal(afterClient.hub, before.hub);
    assert.equal(afterClient.panel, before.panel);

    const panelRestart = runService(['restart', '--service', 'panel', '--json'], home, ports, env);
    assert.equal(panelRestart.code, 0, `panel restart 应成功：${panelRestart.out}`);
    const panelResult = JSON.parse(panelRestart.out);
    assert.equal(panelResult.ok, true);
    assert.equal(panelResult.service, 'panel');
    assert.equal(panelResult.stop.state, 'stopped');
    assert.equal(panelResult.start.state, 'started');
    assert.notEqual(panelResult.stop.pid, panelResult.start.pid);
    assert.deepEqual(panelResult.tunnels, []);

    const finalStatus = jsonStatus(home, ports, env);
    assert.equal(finalStatus.code, 0);
    assert.equal(finalStatus.json.ok, true);
    assert.equal(finalStatus.json.homeMismatch, false);
    const afterPanel = pidsOf(finalStatus);
    assert.notEqual(afterPanel.panel, afterClient.panel);
    assert.equal(afterPanel.hub, before.hub);
    assert.equal(afterPanel.client, afterClient.client);
    for (const s of finalStatus.json.services) {
      assert.equal(s.alive, true);
      assert.equal(s.http, 200);
      assert.equal(s.homeMatch, true);
    }

    const audit = fs.readFileSync(path.join(home, 'project-tree', 'audit.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const restarts = audit.filter((r) => r.verb === 'service.restart');
    assert.equal(restarts.length, 2);
    assert.ok(restarts.every((r) => r.tier === 2 && r.decision === 'allow'), '单服务重启必须保留 L2 审计');
  } finally {
    if (fakeTunnel && fakeTunnel.exitCode === null && fakeTunnel.signalCode === null) {
      fakeTunnel.kill();
      await waitChildExit(fakeTunnel).catch(() => {});
    }
    runService(['stop'], home, ports, env);
    fs.rmSync(home, { recursive: true, force: true });
  }
});