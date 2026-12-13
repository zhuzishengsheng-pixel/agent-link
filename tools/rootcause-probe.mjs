#!/usr/bin/env node
// rootcause-probe.mjs —— 只读取证：把“桥为什么掉、为什么必须再重启一次”的现场落成 JSON。
// 不写安装目录、不重启 App、不打印 token。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probeTcp, listAppProcesses } from '#delivery/bridge-health.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVERSE = path.join(REPO, '..', 'reverse-20261101');
const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
const base = process.env.ROOTCAUSE_BASE || 'F:/Qoder/Qoder CN';
const port = Number(process.env.ROOTCAUSE_PORT || 47901);

function stat(p) { try { const s = fs.statSync(p); return { mtime: s.mtime.toISOString(), size: s.size }; } catch { return null; } }
function readAudit() {
  const p = path.join(process.env.AGENT_LINK_HOME || path.join(process.env.USERPROFILE || '', '.agent-link'), 'log', 'bridge-watch-audit.jsonl');
  let lines = [];
  try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return { path: p, exists: false, rows: 0, actions: {}, applies: [] }; }
  const actions = {};
  const applies = [];
  for (const line of lines) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    actions[r.action || '?'] = (actions[r.action || '?'] || 0) + 1;
    if (r.action === 'apply' || r.action === 'preseed') applies.push(r);
  }
  return { path: p, exists: true, rows: lines.length, actions, applies };
}
function bridgeLog() {
  const p = path.join(process.env.USERPROFILE || '', '.qoder-cn', 'session-bridge', 'bridge.log');
  let lines = [];
  try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => /listening on|deactivated|server error/.test(l)); } catch { /* missing */ }
  return {
    path: p,
    tail: lines.slice(-10).map((l) => l.replace(/tokenFp=[0-9a-f]+/i, 'tokenFp=<redacted>')),
  };
}
function versions() {
  const vd = path.join(base, '.qoder-versions');
  let names = [];
  try { names = fs.readdirSync(vd).filter((n) => { try { return fs.statSync(path.join(vd, n)).isDirectory(); } catch { return false; } }); } catch { return []; }
  return names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((v) => {
    const root = path.join(vd, v, 'resources', 'extensions');
    return {
      version: v,
      dir: stat(path.join(vd, v)),
      catalog: stat(path.join(root, 'catalog.v1.json')),
      pluginDir: stat(path.join(root, 'local.session-bridge')),
    };
  });
}

const state = installer.ensureBridgeState(base);
const allNames = installer.allVersionDirNames(base);
const ready = new Set(installer.versionDirs(base));
const target = { name: 'win-sec', base, port, exe: path.join(base, '.qoder-versions', '0.5.11', 'Qoder CN.exe'), product: { exeName: 'Qoder CN.exe', dataDir: path.join(process.env.USERPROFILE || '', '.qoder-cn') } };
const out = {
  at: new Date().toISOString(),
  base,
  port,
  portState: await probeTcp(port),
  state,
  pendingVersions: allNames.filter((v) => !ready.has(v)),
  versions: versions(),
  appProcesses: listAppProcesses(target),
  audit: readAudit(),
  bridgeLog: bridgeLog(),
  note: '只读现场；不重启 App、不写安装目录、不打印凭据',
};
const i = process.argv.indexOf('--out');
if (i >= 0 && process.argv[i + 1]) {
  const p = path.resolve(process.argv[i + 1]);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(out, null, 2) + '\n');
  console.log(p);
} else {
  console.log(JSON.stringify(out, null, 2));
}