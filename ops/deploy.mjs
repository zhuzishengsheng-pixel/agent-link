#!/usr/bin/env node
// agent-link 自启安装 / 卸载 / 状态 / 远程访问（跨平台，零 npm，只用 OS 原生：systemd / schtasks / ssh）。
//
//   node deploy.mjs install    [--home <dir>] [--hub-port N] [--panel-port N] [--client-port N] [--method auto|systemd-system|systemd-user|schtasks|run-key]
//   node deploy.mjs uninstall
//   node deploy.mjs status     [--json]
//   node deploy.mjs access --ssh user@host [--panel-port N] [--hub-port N] [--local-panel-port N] [--local-hub-port N]
//
// 选择原则：能免密 sudo 就装 system 级 systemd（免登录自启）；否则 user 级 systemd + loginctl enable-linger。
// Windows 用计划任务（schtasks，登录自启，无黑窗）拉起 start.vbs --tray：后台 hub+panel+client 与托盘一起装好；
// 若账户无权限建登录任务，自动退到 HKCU\...\Run（同一件事的等价物）。
// 卸载一律保留数据目录（AGENT_LINK_HOME），只拆自启与单元/任务/托盘。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  REPO_ROOT, UNIT_HUB, UNIT_PANEL, UNIT_CLIENT, TASK_NAME, RUN_VALUE,
  homeDir, logDir, runDir, nodeBin, hubHost, hubPort, panelPort, clientPort,
  services, managedServices, clientEnabled, clientService, ensureDirs, run, probePort, portOwner,
  httpGet, systemctl, systemUnitDir, userUnitDir, unitScope, autostartStatus, statusAll, stopAll,
  readPidFile, cmdlineOf, unitMainPid,
} from '../service.mjs';
import { bootstrapInstancesConfig, instancesConfigPath } from '#interface/client.mjs';
// 行动分级：status/access=L0；install/uninstall=L4，必须人工授权（无 approvalId 只建待批准记录，不执行）。
import { gate } from '#protocol/action-tier.mjs';

const IS_WIN = process.platform === 'win32';
const OUT = [];
const log = (s = '') => OUT.push(s);
const flush = () => process.stdout.write(OUT.join('\n') + '\n');

// ---------------------------------------------------------------- 参数

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      flags[k] = v;
    } else flags._.push(a);
  }
  return flags;
}

// 用 CLI 覆盖 env（service.mjs 的所有路径/端口都在调用时读 env，因此这里改了就全生效）
function applyFlags(f) {
  if (typeof f.home === 'string') process.env.AGENT_LINK_HOME = path.resolve(f.home);
  if (f['hub-port'] != null) process.env.AGENT_LINK_MCP_PORT = String(f['hub-port']);
  if (f['panel-port'] != null) process.env.PANEL_PORT = String(f['panel-port']);
  if (f['client-port'] != null) process.env.CLIENT_PORT = String(f['client-port']);
}

const HELP = [
  'node deploy.mjs <install|uninstall|status|access>',
  '',
  '  install     安装自启（Linux: systemd 单元；Windows: 计划任务 + 托盘）并立即启动',
  '  uninstall   摘掉自启、托盘并停止进程（数据目录保留）',
  '  status      自启状态 + hub/panel/client 健康（--json 机读）',
  '  access      打印 SSH 本地转发命令（远端保持只绑 127.0.0.1）',
  '',
  '  --home <dir>        目标 AGENT_LINK_HOME（默认 env 或 ~/.agent-link）',
  '  --hub-port <n>      hub 端口（默认 8791）',
  '  --panel-port <n>    panel 数据内核端口（本机默认 18890；主界面在 client）',
  '  --client-port <n>   客户端/实例选择器端口（默认 8780）',
  '  --method <m>        auto | systemd-system | systemd-user | schtasks | run-key',
  '  --ssh <user@host>   access 的目标主机',
  '  --local-panel-port <n>  access 时本机监听的面板端口（默认=远端 --panel-port；本机该口被占时改这个，远端不用动）',
  '  --local-hub-port <n>    access 时本机监听的 hub 端口（默认=远端 --hub-port）',
  '  --approval <id>     install/uninstall（L4）用：面板批准后拿到的 approvalId（一次性、10 分钟过期）',
  '  --json              机读输出',
].join('\n');

// ---------------------------------------------------------------- systemd（Linux）

const sdq = (p) => (/[\s"'\\]/.test(p) ? `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : p);

function unitContent(kind, o) {
  const isHub = kind === 'hub';
  const script = isHub ? path.join('protocol', 'mcp-http.mjs') : path.join('panel', 'server.mjs');
  const desc = isHub
    ? 'agent-link hub (Streamable HTTP MCP, binds 127.0.0.1 by default)'
    : 'agent-link panel (read-only human console, binds 127.0.0.1)';
  const env = [
    `Environment=AGENT_LINK_HOME=${o.home}`,
    isHub ? `Environment=AGENT_LINK_MCP_HOST=${o.hubHost}` : null,
    isHub ? `Environment=AGENT_LINK_MCP_PORT=${o.hubPort}` : `Environment=PANEL_PORT=${o.panelPort}`,
  ].filter(Boolean);
  const lp = path.join(o.home, 'log', `${kind}.log`);
  return [
    '[Unit]',
    `Description=${desc}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${sdq(o.repo)}`,
    `ExecStart=${sdq(o.node)} ${sdq(path.join(o.repo, script))}`,
    // system 级单元默认跑 root；数据目录属于安装者，所以显式降权，别把 home 里的文件写成 root 的
    ...(o.scope === 'system' && o.runAs ? [`User=${o.runAs.user}`, ...(o.runAs.group ? [`Group=${o.runAs.group}`] : [])] : []),
    ...env,
    'Restart=on-failure',
    'RestartSec=2',
    // 日志统一落到 AGENT_LINK_HOME/log/<kind>.log，service.mjs status 才能读尾巴
    `StandardOutput=append:${lp}`,
    `StandardError=append:${lp}`,
    '',
    '[Install]',
    `WantedBy=${o.scope === 'system' ? 'multi-user.target' : 'default.target'}`,
    '',
  ].join('\n');
}

function canSudo() {
  if (IS_WIN) return false;
  return run('sudo', ['-n', 'true'], { timeout: 8000 }).code === 0;
}

// 非 root 用 sudo 装 system 单元时，服务应以安装者身份跑（数据目录属于他）。
function runAsUser() {
  if (IS_WIN) return null;
  if (typeof process.getuid === 'function' && process.getuid() === 0) return null;
  const user = os.userInfo().username;
  const g = run('id', ['-gn'], { timeout: 5000 });
  return { user, group: g.code === 0 && g.out ? g.out.trim() : null };
}

function writeUnit(scope, name, content) {
  const dir = scope === 'system' ? systemUnitDir() : userUnitDir();
  const target = path.join(dir, name);
  if (scope === 'system') {
    const tmp = path.join(os.tmpdir(), `agent-link-${name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, content, 'utf8');
    const cp = run('sudo', ['-n', 'cp', '-f', tmp, target], { timeout: 20000 });
    try { fs.unlinkSync(tmp); } catch { /* 已删 */ }
    if (cp.code !== 0) return { ok: false, path: target, error: cp.err || cp.out || cp.error || `exit ${cp.code}` };
    run('sudo', ['-n', 'chmod', '644', target], { timeout: 10000 });
    return { ok: true, path: target };
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return { ok: true, path: target };
}

// 端口占用者是不是「本安装自己」：systemd 单元主进程 / run/<name>.pid / 命令行指向本仓库的同一脚本。
// 是的话就是重装，不算冲突；不是才报冲突。
function unitFor(name) {
  if (name === 'hub') return UNIT_HUB;
  if (name === 'client') return UNIT_CLIENT;
  return UNIT_PANEL;
}

function ownerIsOurs(svc, owner, scope) {
  if (!owner || !owner.pid) return false;
  const rec = readPidFile(svc.name);
  if (rec && rec.pid === owner.pid) return true;
  if (scope) {
    if (unitMainPid(scope, unitFor(svc.name)) === owner.pid) return true;
  }
  const cmd = cmdlineOf(owner.pid);
  if (!cmd) return false;
  const norm = cmd.replace(/\\/g, '/').toLowerCase();
  return norm.includes(path.basename(svc.script).toLowerCase()) && norm.includes(REPO_ROOT.replace(/\\/g, '/').toLowerCase());
}

async function portConflicts(scope) {
  const out = [];
  for (const svc of managedServices()) {
    const pf = await probePort(svc.port, svc.host);
    if (pf.free) continue;
    const owner = portOwner(svc.port);
    if (!ownerIsOurs(svc, owner, scope)) out.push({ svc, owner });
  }
  return out;
}

function printConflicts(issues) {
  for (const { svc, owner } of issues) {
    const who = owner && owner.pid ? `pid ${owner.pid}${owner.cmd ? ` (${owner.cmd})` : ''}` : '未知进程';
    log(`  ERROR 端口 ${svc.port} 已被 ${who} 占用，且不是本安装管理的进程`);
    log(`        先停掉它：node service.mjs stop    或 kill 掉该 pid`);
    log(`        或换端口重装：node deploy.mjs install ${svc.name === 'hub' ? '--hub-port' : svc.name === 'client' ? '--client-port' : '--panel-port'} <其它端口>`);
  }
}

async function linuxInstall(opts) {
  const chosen = opts.method && opts.method !== 'auto' ? opts.method : null;
  const sudoOK = canSudo();
  let scope;
  let reason;
  if (chosen === 'systemd-system') {
    if (!sudoOK) { log('  ERROR 指定了 systemd-system，但 sudo -n 不可用（免密 sudo 未配）'); return 1; }
    scope = 'system'; reason = '指定 --method systemd-system 且 sudo -n 可用';
  } else if (chosen === 'systemd-user') {
    scope = 'user'; reason = '指定 --method systemd-user';
  } else if (chosen && chosen !== 'auto') {
    log(`  ERROR Linux 不支持 --method ${chosen}（可选 systemd-system | systemd-user | auto）`);
    return 1;
  } else if (sudoOK) {
    scope = 'system'; reason = 'sudo -n 可用 → system 级单元（开机即起，不需要用户登录）';
  } else {
    scope = 'user'; reason = '无免密 sudo → user 级单元 + loginctl enable-linger（未登录也能起）';
  }

  log(`agent-link deploy install  (linux/${process.arch}, systemd, scope=${scope})`);
  log(`  why       ${reason}`);
  log(`  node      ${opts.node}`);
  log(`  repo      ${opts.repo}`);
  log(`  home      ${opts.home}`);
  log(`  ports     hub ${opts.hubPort} / panel ${opts.panelPort}（均绑 127.0.0.1）`);

  ensureDirs();
  if (scope === 'user') {
    const user = os.userInfo().username;
    const linger = run('loginctl', ['show-user', user, '-p', 'Linger', '--value'], { timeout: 10000 });
    if (linger.code !== 0 || linger.out.trim() !== 'yes') {
      const en = run('loginctl', ['enable-linger', user], { timeout: 20000 });
      log(`  linger    ${en.code === 0 ? 'enabled' : `失败：${en.err || en.out || en.error}`}`);
    } else {
      log('  linger    已开启');
    }
  }

  const issues = await portConflicts(scope);
  if (issues.length) { printConflicts(issues); return 1; }

  // 单元里的路径按 systemd 语法直出；含空白字符的路径会解析出错，先明确报出来
  const spaced = [opts.node, opts.repo, opts.home].filter((p) => /\s/.test(p));
  if (spaced.length) {
    log(`  ERROR 这些路径含空白字符，systemd 单元无法安全表达：${spaced.join(' | ')}`);
    log('        请把仓库/数据目录挪到不含空格的路径，或用 --home 指定一个不含空格的目录');
    return 1;
  }

  opts.scope = scope; // WantedBy 要跟实际范围一致
  opts.runAs = runAsUser(); // 非 root 安装 system 单元时降权跑，日志/run 才不会被写成 root 的
  if (opts.runAs) log(`  run as    ${opts.runAs.user}${opts.runAs.group ? ':' + opts.runAs.group : ''}（system 单元不跑 root）`);
  const hubUnit = unitContent('hub', opts);
  const panelUnit = unitContent('panel', opts);
  const w1 = writeUnit(scope, UNIT_HUB, hubUnit);
  const w2 = writeUnit(scope, UNIT_PANEL, panelUnit);
  if (!w1.ok || !w2.ok) {
    log(`  ERROR 写单元失败：${[w1, w2].filter((x) => !x.ok).map((x) => `${x.path}: ${x.error}`).join('; ')}`);
    return 1;
  }
  log(`  units     ${w1.path}`);
  log(`            ${w2.path}`);

  if (scope === 'system' && opts.runAs) {
    const owner = `${opts.runAs.user}${opts.runAs.group ? ':' + opts.runAs.group : ''}`;
    const ch = run('sudo', ['-n', 'chown', '-R', owner, logDir(), runDir()], { timeout: 20000 });
    log(`  chown     ${ch.code === 0 ? `${owner} ${logDir()} ${runDir()}` : `失败：${(ch.err || ch.out || ch.error || '').split(/\r?\n/)[0]}`}`);
  }

  // 先落安装记录（端口/目录真相之一，status 与启动器都读它），再 daemon-reload/start
  writeRecord({ ...opts, platform: `linux-${process.arch}`, method: `systemd-${scope}`, units: [w1.path, w2.path] });

  const reload = systemctl(scope, ['daemon-reload'], { timeout: 30000 });
  if (reload.code !== 0) {
    log(`  ERROR systemctl daemon-reload 失败：${reload.err || reload.out || reload.error}`);
    if (scope === 'user') log('        提示：没有 sudo 时用 user 级需要可用的 user bus（登录会话里跑，或装 sudo 后用 system 级）');
    return 1;
  }
  const en = systemctl(scope, ['enable', UNIT_HUB, UNIT_PANEL], { timeout: 30000 });
  log(`  enable    ${en.code === 0 ? 'ok' : `失败：${en.err || en.out || en.error}`}`);
  const st = systemctl(scope, ['start', UNIT_HUB, UNIT_PANEL], { timeout: 60000 });
  if (st.code !== 0) log(`  start     首轮失败：${st.err || st.out || st.error}`);

  // 起来后按健康端点验收；不健康就再 restart 一次（单元文件被改过时生效）
  let health = [];
  let ok = false;
  for (let attempt = 0; attempt < 2 && !ok; attempt++) {
    health = [];
    for (const svc of services()) {
      const started = Date.now();
      let h = { ok: false };
      for (;;) {
        h = await httpGet(svc.host, svc.port, svc.healthPath);
        if (h.ok || Date.now() - started > 12000) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      health.push({ svc, h });
    }
    ok = health.every((x) => x.h.ok);
    if (!ok && attempt === 0) systemctl(scope, ['restart', UNIT_HUB, UNIT_PANEL], { timeout: 60000 });
  }

  for (const { svc, h } of health) {
    log(`  ${svc.name.padEnd(9)} ${h.ok ? `OK  ${svc.url}  GET ${svc.healthPath} ${h.status}` : `FAIL  ${svc.url}  ${h.error || `HTTP ${h.status}`}`}`);
  }
  const auto = autostartStatus();
  if (auto.installed) {
    log(`  is-enabled ${auto.enabled.map((x) => `${x.unit}=${x.value}`).join('  ')}`);
    log(`  is-active  ${auto.active.map((x) => `${x.unit}=${x.value}`).join('  ')}`);
  }
  log(`  logs      ${path.join(logDir(), '{hub,panel}.log')}   （或 journalctl -u ${UNIT_HUB}）`);
  log(`  uninstall node deploy.mjs uninstall   （数据目录 ${opts.home} 保留）`);
  if (!ok) {
    log('  结果: 安装完成但服务未通过健康探测，退出码 1');
    for (const { svc } of health) log(`        看日志: ${path.join(logDir(), `${svc.name}.log`)}`);
    return 1;
  }
  log('  结果: 已安装并启动（systemctl is-enabled: enabled）');
  return 0;
}

// ---------------------------------------------------------------- Windows 计划任务

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function winUser() {
  const r = run('whoami', [], { timeout: 8000 });
  if (r.code === 0 && r.out) return r.out.trim();
  return process.env.USERNAME || os.userInfo().username;
}

function taskXml(vbsPath, user) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>agent-link: logon autostart of hub+panel via node service.mjs start</Description>
    <Author>agent-link deploy.mjs</Author>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEsc(user)}</UserId><Delay>PT5S</Delay></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEsc(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>"${xmlEsc(vbsPath)}" --tray</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function writeRecord(rec) {
  try {
    ensureDirs();
    fs.writeFileSync(path.join(homeDir(), 'deploy.json'), JSON.stringify({ ...rec, installedAt: new Date().toISOString() }, null, 2) + '\n');
  } catch { /* 记录失败不影响安装本身 */ }
}

function readRecord() {
  try { return JSON.parse(fs.readFileSync(path.join(homeDir(), 'deploy.json'), 'utf8')); } catch { return null; }
}

async function windowsInstall(opts) {
  const chosen = opts.method && opts.method !== 'auto' ? opts.method : null;
  const vbs = path.join(opts.repo, 'start.vbs');
  if (!fs.existsSync(vbs)) { log(`  ERROR 缺少启动器：${vbs}`); return 1; }
  if (!fs.existsSync(opts.node)) log(`  WARN  node 绝对路径不存在：${opts.node}`);

  // 计划任务在“登录时的用户会话”里跑，读的是用户持久环境变量，不是本 shell 的临时 env。
  // 所以自定义 home 必须先落成用户级环境变量，否则自启会起在默认目录上。
  const persisted = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "[Console]::Out.Write([Environment]::GetEnvironmentVariable('AGENT_LINK_HOME','User'))"], { timeout: 15000 });
  const persistedHome = persisted.code === 0 && persisted.out ? persisted.out.trim() : '';
  const defaultHome = path.join(os.homedir(), '.agent-link');
  const taskHome = persistedHome || defaultHome;
  if (path.resolve(taskHome) !== path.resolve(opts.home)) {
    log('  ERROR 自启会起在另一个数据目录，和本次 --home 不一致');
    log(`        任务继承的用户环境变量 AGENT_LINK_HOME = ${persistedHome || '(未设置 → 默认)'}`);
    log(`        本次目标 = ${opts.home}`);
    log('        修法：setx AGENT_LINK_HOME "<目标目录>" 后重开终端再 install，或省略 --home 用默认目录');
    return 1;
  }

  log(`agent-link deploy install  (windows/${process.arch})`);
  log(`  node      ${opts.node}`);
  log(`  repo      ${opts.repo}`);
  log(`  home      ${opts.home}`);
  log(`  ports     hub ${opts.hubPort} / panel ${opts.panelPort} / client ${opts.clientPort}（均绑 127.0.0.1）`);
  log('  launcher  ' + vbs + '  （wscript 无黑窗；--tray 起托盘）');

  ensureDirs();
  const cfgRes = bootstrapInstancesConfig({ panelPort: opts.panelPort, hubPort: opts.hubPort, clientPort: opts.clientPort });
  log(`  instances ${cfgRes.path}${cfgRes.existed ? '（已存在，未改）' : '（已按本次端口生成，可手改）'}`);
  if (cfgRes.existed && cfgRes.localPanelPort && cfgRes.localPanelPort !== opts.panelPort) {
    log(`  WARN  配置里 local.panel.port=${cfgRes.localPanelPort}，本次安装面板端口=${opts.panelPort}：页面会连不上本机面板`);
    log('        改 app-instances.json 的 local.panel.port，或删掉该文件后重装让它按新端口生成');
  }
  const oldTray = stopTray();
  if (oldTray.length) log(`  tray      先退出旧托盘 pid ${oldTray.join(',')}，随后随本次启动重开`);
  const issues = await portConflicts(null);
  if (issues.length) { printConflicts(issues); return 1; }

  const xmlPath = path.join(runDir(), 'agent-link-task.xml');
  const body = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(taskXml(vbs, winUser()), 'utf16le')]);
  fs.writeFileSync(xmlPath, body);

  // 先落安装记录再启动：启动器只跑 `service.mjs start`，端口来自 deploy.json（不是命令行）
  writeRecord({ ...opts, platform: `windows-${process.arch}`, method: 'schtasks', task: TASK_NAME, taskXml: xmlPath, launcher: vbs });

  let method = 'schtasks';
  let created = chosen === 'run-key' ? { code: 1, err: 'skipped' } : run('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', xmlPath, '/F'], { timeout: 30000 });
  if (created.code !== 0) {
    if (chosen === 'schtasks') {
      log(`  ERROR 建计划任务失败（--method schtasks 指定，不回退）：${created.err || created.out || created.error}`);
      log('        提示：以管理员身份重开终端再 install，或用 --method run-key');
      return 1;
    }
    // 非管理员时 ONLOGON 任务可能被策略拒绝：退到 HKCU Run（同一件事的等价物，不是另一套服务）
    const reg = run('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `wscript.exe "${vbs}"`, '/f'], { timeout: 15000 });
    if (reg.code !== 0) {
      log(`  ERROR 计划任务失败且 HKCU Run 也失败：${created.err || created.out || created.error} | ${reg.err || reg.out || reg.error}`);
      return 1;
    }
    method = 'run-key';
    log(`  schtasks  ${(created.err || created.out || 'denied').split(/\r?\n/)[0].slice(0, 120)}`);
    log(`  fallback  已注册 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\${RUN_VALUE}`);
  } else {
    log(`  schtasks  /Create /TN ${TASK_NAME} → ok（登录时自启，触发延迟 5s）`);
  }

  // 立即起一次，证明这条自启链真能跑通
  const started = method === 'schtasks'
    ? run('schtasks', ['/Run', '/TN', TASK_NAME], { timeout: 20000 })
    : (() => {
      const p = spawn('wscript.exe', [vbs, '--tray'], { detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
      return { code: 0, out: 'wscript started', err: '' };
    })();
  if (started && started.code !== 0) log(`  WARN  立即启动返回非 0：${started.err || started.out || ''}`);

  const health = [];
  for (const svc of managedServices()) {
    const t0 = Date.now();
    let h = { ok: false };
    for (;;) {
      h = await httpGet(svc.host, svc.port, svc.healthPath);
      if (h.ok || Date.now() - t0 > 30000) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    health.push({ svc, h });
  }
  const ok = health.every((x) => x.h.ok);

  // 方法可能是 schtasks 或 run-key，装完补一次准确记录
  writeRecord({ ...opts, platform: `windows-${process.arch}`, method, task: TASK_NAME, taskXml: xmlPath, launcher: vbs });

  for (const { svc, h } of health) {
    log(`  ${svc.name.padEnd(9)} ${h.ok ? `OK  ${svc.url}  GET ${svc.healthPath} ${h.status}` : `FAIL  ${svc.url}  ${h.error || `HTTP ${h.status}`}`}`);
  }
  const auto = autostartStatus();
  log(`  autostart ${auto.method}${auto.installed ? '（已装）' : '（未装）'}  查询: ${method === 'schtasks' ? `schtasks /Query /TN ${TASK_NAME}` : `reg query HKCUSoftwareMicrosoftWindowsCurrentVersionRun /v ${RUN_VALUE}`}`);
  log(`  logs      ${path.join(logDir(), '{hub,panel}.log')}`);
  log(`  uninstall node deploy.mjs uninstall   （数据目录 ${opts.home} 保留）`);
  if (!ok) {
    log('  结果: 自启已注册，但服务未通过健康探测，退出码 1');
    for (const { svc } of health) log(`        看日志: ${path.join(logDir(), `${svc.name}.log`)}`);
    return 1;
  }
  log(`  结果: 已安装并启动（${method === 'schtasks' ? '计划任务已注册' : 'HKCU Run 项已注册'}，登录后自动起）`);
  return 0;
}

// ---------------------------------------------------------------- Windows 托盘

// 找本项目自己的托盘进程（powershell -File <repo>\tray.ps1）：核对命令行里的脚本绝对路径，
// 只动自己这一份，不误杀别人的 PowerShell。
function listTrayPids() {
  const ps = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(powershell|pwsh)' -and $_.CommandLine -like '*tray.ps1*' } | ForEach-Object { [Console]::Out.WriteLine($_.ProcessId.ToString() + '|' + $_.CommandLine) }",
  ], { timeout: 20000 });
  if (ps.code !== 0 || !ps.out) return [];
  const want = path.join(REPO_ROOT, 'tray.ps1').replace(/\\/g, '/').toLowerCase();
  const out = [];
  for (const line of ps.out.split(/\r?\n/)) {
    const i = line.indexOf('|');
    if (i < 0) continue;
    const pid = Number(line.slice(0, i));
    const cmd = line.slice(i + 1).replace(/\\/g, '/').toLowerCase();
    if (Number.isInteger(pid) && pid > 0 && cmd.includes(want)) out.push(pid);
  }
  return out;
}

function stopTray() {
  const pids = listTrayPids();
  for (const pid of pids) {
    try { process.kill(pid); } catch { /* 已退出 */ }
  }
  return pids;
}

// ---------------------------------------------------------------- uninstall

async function linuxUninstall(opts) {
  const scope = unitScope();
  log('agent-link deploy uninstall  (linux)');
  log(`  home      ${opts.home}（保留，不删任何数据）`);
  if (!scope) {
    log('  units     未安装 systemd 单元，跳过');
  } else {
    const st = systemctl(scope, ['stop', UNIT_HUB, UNIT_PANEL], { timeout: 60000 });
    log(`  stop      ${st.code === 0 ? 'ok' : `(非 0：${(st.err || st.out || '').split(/\r?\n/)[0]})`}`);
    const dis = systemctl(scope, ['disable', UNIT_HUB, UNIT_PANEL], { timeout: 30000 });
    log(`  disable   ${dis.code === 0 ? 'ok' : `(非 0：${(dis.err || dis.out || '').split(/\r?\n/)[0]})`}`);
    const dir = scope === 'system' ? systemUnitDir() : userUnitDir();
    for (const u of [UNIT_HUB, UNIT_PANEL]) {
      const target = path.join(dir, u);
      if (!fs.existsSync(target)) { log(`  rm        ${target} 已不存在`); continue; }
      const rm = scope === 'system' ? run('sudo', ['-n', 'rm', '-f', target], { timeout: 15000 }) : { code: 0, err: '' };
      if (scope !== 'system') { try { fs.unlinkSync(target); } catch { /* 已删 */ } }
      log(`  rm        ${target}  ${rm.code === 0 ? 'ok' : `失败：${rm.err || rm.out || rm.error}`}`);
    }
    systemctl(scope, ['daemon-reload'], { timeout: 30000 });
  }
  // 顺手停掉不是 systemd 管、但还占着端口的本服务进程
  const res = await stopAll({ adopt: false });
  for (const r of res.results) {
    if (r.state === 'stopped' && r.pid) log(`  cleanup   ${r.svc.name} pid ${r.pid} 已停（${r.how || 'gone'}）`);
    else if (r.state === 'unmanaged') log(`  cleanup   ${r.svc.name} 端口 ${r.svc.port} 上的进程未受管（无 PID 文件），未处理`);
    else if (r.state === 'foreign') log(`  cleanup   ${r.svc.name} 端口 ${r.svc.port} 被别的进程占着，未处理`);
    else if (r.state === 'refused') log(`  cleanup   ${r.svc.name} 拒绝处理：${r.reason}`);
  }
  try { fs.unlinkSync(path.join(opts.home, 'deploy.json')); } catch { /* 没有就算了 */ }
  log('  结果: 自启已摘除，进程已停；数据目录保留（要彻底清就自己删 AGENT_LINK_HOME）');
  return 0;
}

async function windowsUninstall(opts) {
  log('agent-link deploy uninstall  (windows)');
  log(`  home      ${opts.home}（保留，不删任何数据）`);
  const tray = stopTray();
  log(`  tray      ${tray.length ? `已退出 pid ${tray.join(',')}` : '未在跑'}`);
  const q = run('schtasks', ['/Query', '/TN', TASK_NAME], { timeout: 15000 });
  if (q.code === 0) {
    run('schtasks', ['/End', '/TN', TASK_NAME], { timeout: 20000 });
    const del = run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { timeout: 20000 });
    log(`  schtasks  delete ${TASK_NAME} → ${del.code === 0 ? 'ok' : `失败：${(del.err || del.out || '').split(/\r?\n/)[0]}`}`);
  } else {
    log(`  schtasks  ${TASK_NAME} 未安装，跳过`);
  }
  const reg = run('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', RUN_VALUE, '/f'], { timeout: 15000 });
  log(`  run-key   ${reg.code === 0 ? 'HKCU Run 项已删' : '无 HKCU Run 项（跳过）'}`);

  const res = await stopAll({ adopt: false });
  for (const r of res.results) {
    if (r.state === 'stopped' && r.pid) log(`  cleanup   ${r.svc.name} pid ${r.pid} 已停（${r.how || 'gone'}）`);
    else if (r.state === 'unmanaged') log(`  cleanup   ${r.svc.name} 端口 ${r.svc.port} 上的进程未受管（无 PID 文件），未处理`);
    else if (r.state === 'foreign') log(`  cleanup   ${r.svc.name} 端口 ${r.svc.port} 被别的进程占着，未处理`);
    else if (r.state === 'refused') log(`  cleanup   ${r.svc.name} 拒绝处理：${r.reason}`);
  }
  try { fs.unlinkSync(path.join(opts.home, 'deploy.json')); } catch { /* 没有就算了 */ }
  try { fs.unlinkSync(path.join(opts.home, 'run', 'agent-link-task.xml')); } catch { /* 没有就算了 */ }
  log('  结果: 自启已摘除，进程已停；数据目录保留（要彻底清就自己删 AGENT_LINK_HOME）');
  return 0;
}

// ---------------------------------------------------------------- status

async function deployStatus(asJson) {
  const st = await statusAll();
  const rec = readRecord();
  if (asJson) {
    process.stdout.write(JSON.stringify({ ...st, record: rec }, null, 2) + '\n');
    return st.ok ? 0 : 1;
  }
  const auto = st.autostart;
  log(`agent-link deploy status  (${st.platform}, node ${st.node.version})`);
  log(`  home        ${st.home}`);
  log(`  repo        ${st.repo}`);
  log(`  node        ${st.node.bin}`);
  if (clientEnabled()) {
    log(`  client      http://127.0.0.1:${clientPort()}/  实例清单 ${instancesConfigPath()}${fs.existsSync(instancesConfigPath()) ? '' : '（尚未生成，首次启动/安装会生成）'}`);
  }
  log(`  autostart   ${auto.method}${auto.installed ? '（已装）' : '（未装）'}`);
  if (auto.method === 'systemd-system' || auto.method === 'systemd-user') {
    log(`  unit dir    ${auto.unitDir}`);
    log(`  enabled     ${auto.enabled.map((x) => `${x.unit}=${x.value}`).join('  ')}`);
    log(`  active      ${auto.active.map((x) => `${x.unit}=${x.value}`).join('  ')}`);
  } else if (auto.method === 'schtasks') {
    log(`  task        ${auto.task}${auto.taskQuery && auto.taskQuery.stateLine ? `  ${auto.taskQuery.stateLine}` : ''}`);
    if (auto.taskQuery && auto.taskQuery.error) log(`  task query  ${String(auto.taskQuery.error).split(/\r?\n/)[0]}`);
  } else if (auto.method === 'run-key') {
    log(`  run key     HKCU\\...\\Run\\${auto.runKey.name}（非管理员 fallback）`);
  }
  for (const s of st.services) {
    const note = s.viaTunnel ? '  [SSH 隧道→远端]' : (s.homeMatch === false ? '  [home 与本机不一致]' : '');
    log(`  ${s.name.padEnd(11)} ${s.alive ? `UP    ${s.host}:${s.port}  GET ${s.healthPath} ${s.http}  pid ${s.pid ?? '(untracked)'}${note}` : `DOWN  ${s.host}:${s.port}  ${s.error || 'no response'}`}`);
  }
  if (rec) log(`  installed   ${rec.installedAt}  method=${rec.method}  hub=${rec.hubPort} panel=${rec.panelPort}`);
  log('  卸载：node deploy.mjs uninstall   （数据目录保留）');
  return st.ok ? 0 : 1;
}

// ---------------------------------------------------------------- access（远程访问）

function access(flags) {
  const target = typeof flags.ssh === 'string' ? flags.ssh : null;
  const hp = Number(flags['hub-port'] || hubPort());       // 远端 hub 端口
  const pp = Number(flags['panel-port'] || panelPort());   // 远端面板端口
  const lpp = Number(flags['local-panel-port'] || pp);     // 本机监听的面板端口
  const lhp = Number(flags['local-hub-port'] || hp);       // 本机监听的 hub 端口
  if (!target) {
    process.stderr.write('用法: node deploy.mjs access --ssh user@host [--panel-port N] [--hub-port N] [--local-panel-port N] [--local-hub-port N]\n');
    return 2;
  }
  const fwd = `-L ${lpp}:127.0.0.1:${pp} -L ${lhp}:127.0.0.1:${hp}`;
  const local = [`ssh -N ${fwd} ${target}`];
  const robust = `ssh -N -o ServerAliveInterval=60 -o ExitOnForwardFailure=yes ${fwd} ${target}`;
  if (flags.json) {
    process.stdout.write(JSON.stringify({
      ok: true, target,
      remote: { panelPort: pp, hubPort: hp }, local: { panelPort: lpp, hubPort: lhp },
      commands: local, robust,
      panelUrl: `http://127.0.0.1:${lpp}/`, hubUrl: `http://127.0.0.1:${lhp}/mcp/`,
      note: '远端保持默认只绑 127.0.0.1；不要改成 0.0.0.0 或做公网端口映射。',
    }, null, 2) + '\n');
    return 0;
  }
  log('在你**自己这台电脑**上执行（远端服务保持只绑 127.0.0.1，不裸暴露公网）：');
  log('');
  log(`  ${local[0]}`);
  log('');
  log(`然后浏览器打开  http://127.0.0.1:${lpp}/`);
  log(`MCP 客户端填     http://127.0.0.1:${lhp}/mcp/`);
  if (lpp !== pp || lhp !== hp) log(`（本机 ${lpp}/${lhp} → 远端 ${pp}/${hp}；本机端口被占就用 --local-panel-port/--local-hub-port 换本地口，远端不用动）`);
  log('');
  log('网络抖就加保活：');
  log(`  ${robust}`);
  log('');
  log('安全提示：不要把 AGENT_LINK_MCP_HOST / 面板改成 0.0.0.0，也不要做公网端口映射——');
  log('         跨机访问只走 SSH 隧道（与 ChatNut 同形）。');
  return 0;
}

// ---------------------------------------------------------------- main

async function main(argv) {
  const f = parseFlags(argv);
  const cmd = f._[0] || 'status';
  applyFlags(f);
  const opts = {
    node: nodeBin(),
    repo: REPO_ROOT,
    home: homeDir(),
    hubHost: hubHost(),
    hubPort: hubPort(),
    panelPort: panelPort(),
    clientPort: clientPort(),
    scope: IS_WIN ? null : (f.method === 'systemd-user' ? 'user' : 'system'),
    method: typeof f.method === 'string' ? f.method : 'auto',
  };
  const approvalId = typeof f.approval === 'string' ? f.approval : null;
  const gated = async (verb, args, fn) => {
    try { return await gate({ verb, args, who: 'deploy-cli', approvalId, exec: fn }); }
    catch (e) { return { ok: false, tier: 4, verb, error: { code: 'GATE_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看 deploy 日志；动作未执行' } }; }
  };
  const blocked = (g) => {
    if (g.ok || !g.error) return false;
    const e = g.error;
    process.stderr.write(`动作未执行：${e.code || 'ERROR'} · ${e.message || ''}\n`);
    if (e.code === 'NEEDS_APPROVAL') {
      process.stderr.write([
        '这是 L4 动作，必须人工授权。',
        `approvalId: ${e.approvalId}`,
        '到面板「授权」区批准（或 GET /api/approvals 查看、POST /api/approve {"approvalId":"…","decision":"approve"}），',
        `然后带 --approval ${e.approvalId} 重试（10 分钟内有效、一次性）。`,
      ].join('\n') + '\n');
    } else if (e.next) {
      process.stderr.write(`${e.next}\n`);
    }
    return true;
  };

  switch (cmd) {
    case 'install': {
      const g = await gated('deploy.install', {
        home: opts.home, hubPort: opts.hubPort, panelPort: opts.panelPort, clientPort: opts.clientPort,
        method: opts.method, scope: opts.scope,
      }, () => (IS_WIN ? windowsInstall(opts) : linuxInstall(opts)));
      flush();
      if (blocked(g)) return 2;
      return Number.isInteger(g.result) ? g.result : (g.ok ? 0 : 1);
    }
    case 'uninstall': {
      const g = await gated('deploy.uninstall', { home: opts.home }, () => (IS_WIN ? windowsUninstall(opts) : linuxUninstall(opts)));
      flush();
      if (blocked(g)) return 2;
      return Number.isInteger(g.result) ? g.result : (g.ok ? 0 : 1);
    }
    case 'status': {
      const g = await gated('deploy.status', { json: Boolean(f.json) }, async () => ({ ok: true, code: await deployStatus(Boolean(f.json)) }));
      flush();
      if (blocked(g)) return 1;
      return g.result && Number.isInteger(g.result.code) ? g.result.code : 1;
    }
    case 'access': {
      const g = await gated('deploy.access', { ssh: typeof f.ssh === 'string' ? f.ssh : null }, async () => ({ ok: true, code: access(f) }));
      flush();
      if (blocked(g)) return 1;
      return g.result && Number.isInteger(g.result.code) ? g.result.code : 1;
    }
    case 'help':
    case '-h':
    case '--help':
      process.stdout.write(HELP + '\n');
      return 0;
    default:
      process.stderr.write(`未知命令: ${cmd}\n\n${HELP}\n`);
      return 2;
  }
}

main(process.argv.slice(2)).then((c) => { process.exitCode = c | 0; }).catch((e) => {
  process.stderr.write(`deploy.mjs 异常: ${(e && e.stack) || e}\n`);
  process.exitCode = 1;
});