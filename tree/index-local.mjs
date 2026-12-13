// index-local.mjs —— #89-A：Agent Link 侧「本地手动索引」包装（零依赖，Node 直跑）。
// 只做一件事：在固定的专用 home 上，用固定白名单 roots 触发一次 wsindex `scan`（只读盘点），
// 然后把 latest / receipt / status 读回来。不跑 daily、不 prune、不 quarantine、不 purge，
// 也绝不扫描或写入每日 8 根索引的数据目录。索引产物可丢弃、可重建，不是第二份业务真源。
// 本刀只交付后端与测试面：CLI/面板一键入口留给下一刀。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
export const CC_WORK = path.resolve(REPO_ROOT, '..');
export const WSINDEX_SCRIPT = path.join(CC_WORK, 'tools', 'wsindex', 'wsindex.py');
export const DAILY_HOME = path.join(CC_WORK, 'handover', 'wsindex');
export const MANUAL_HOME = path.join(CC_WORK, 'handover', 'wsindex-manual');
export const ALLOWED_ROOTS = Object.freeze([
  REPO_ROOT,
  path.join(CC_WORK, 'reverse-20261101'),
  path.join(CC_WORK, 'handover'),
]);
// 这两个目录本身就是索引产物：一旦落在某个 root 底下，必须显式排除，否则手动索引会去
// 吃每日 8 根的 61 GB 数据（或索引自己）。
export const NEVER_SCANNED = Object.freeze([DAILY_HOME, MANUAL_HOME]);

const DEFAULT_PYTHON = 'python';
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const TAIL_CHARS = 2000;

function keyOf(p) {
  return path.resolve(String(p)).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

function atOrUnder(p, prefix) {
  const a = keyOf(p);
  const b = keyOf(prefix);
  return a === b || a.startsWith(`${b}/`);
}

// 谁包含谁：两个目录有交集（含完全独立）时要分开处理——只要互相包含就得防泄漏。
function overlaps(a, b) {
  return atOrUnder(a, b) || atOrUnder(b, a);
}

function fail(code, message, next, extra = {}) {
  return { ok: false, code, message, next, ...extra };
}

function readJsonSafe(p) {
  try {
    return { ok: true, json: JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

function readRaw(p) {
  try {
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}

function clip(s, n = TAIL_CHARS) {
  const text = String(s == null ? '' : s);
  return text.length <= n ? text : `…${text.slice(-n)}`;
}

export function localStamp(d = new Date()) {
  const p = (x, w = 2) => String(x).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 手动索引专用 config 模板：三个固定 roots + 两条强制排除。 */
export function templateConfig({ home = MANUAL_HOME, roots = ALLOWED_ROOTS, dailyHome = DAILY_HOME } = {}) {
  const list = roots.map(String);
  const drives = [...new Set(list.map((r) => keyOf(r).slice(0, 1)).filter((c) => /[a-z]/.test(c)))];
  return {
    version: 1,
    scope: 'agent-link-manual-3roots',
    generated_by: 'index-local.mjs (#89-A)',
    note: '手动索引专用：roots 白名单固定为 agent-link / reverse-20261101 / handover；'
      + '排除每日 8 根索引产物与本 home 自身产物。只读 scan，产物可丢弃可重建，不是业务真源。',
    workspace: CC_WORK,
    default_project: '未分类',
    roots: list.map((p) => ({ label: `M_${path.basename(p)}`, path: p })),
    exclude_dir_names: ['node_modules', '.git', '__pycache__', '.venv', 'venv', '.mypy_cache',
      '.pytest_cache', 'site-packages', '.ipynb_checkpoints', '.cache'],
    exclude_dirs: [
      { path: dailyHome, kind: 'cache', note: '每日 8 根 wsindex 数据：手动索引不得扫描/写入' },
      { path: home, kind: 'cache', note: '手动索引自己的产物：不自我索引' },
    ],
    personal_dirs: [],
    projects: [
      { prefix: REPO_ROOT, project: 'Agent Link' },
      { prefix: path.join(CC_WORK, 'reverse-20261101'), project: '逆向/桥接' },
      { prefix: path.join(CC_WORK, 'handover'), project: '交接包' },
    ],
    kinds: {
      media_ext: ['.mp4', '.mov', '.mkv', '.png', '.jpg', '.jpeg', '.wav', '.mp3'],
      source_ext: ['.mjs', '.js', '.ts', '.py', '.json', '.rs', '.c', '.h'],
      vendor_ext: ['.exe', '.dll', '.so', '.asar'],
      model_ext: [],
      evidence_ext: ['.log', '.jsonl', '.csv', '.tsv'],
      secret_names: [],
      secret_ext: ['.key', '.p12', '.pfx', '.pem'],
    },
    status_rules: {
      backup_name_patterns: ['*.bak-*'],
      backup_path_prefixes: [],
      historical_path_prefixes: [],
      temp_path_prefixes: [path.join(CC_WORK, 'tmp')],
      portable_name_substrings: [],
    },
    hash: { max_mb: 20, key_globs: [] },
    refs: {
      exts: ['.md', '.txt', '.mjs', '.py', '.json', '.yaml', '.yml'],
      max_mb: 2,
      max_tokens_per_file: 400,
      max_files: 20000,
      allowed_drives: drives,
      allow_prefixes: [CC_WORK],
      exclude_prefixes: [dailyHome, home],
    },
    dupes: { min_bytes: 1048576 },
    protected: [],
  };
}

/** 写盘前/扫描前的全部安全判定；返回错误数组，空数组表示放行。 */
export function checkSafety({
  home,
  config,
  cfg,
  allowedRoots = ALLOWED_ROOTS,
  neverScanned = NEVER_SCANNED,
  dailyHome = DAILY_HOME,
}) {
  const errors = [];
  if (atOrUnder(home, dailyHome)) {
    errors.push(fail('HOME_IS_DAILY', `home 落在每日索引数据里：${home}`, '手动索引只用 handover/wsindex-manual'));
  }
  if (atOrUnder(config, dailyHome)) {
    errors.push(fail('CONFIG_IN_DAILY_HOME', `config 指向每日索引数据：${config}`, 'config 必须在专用 home 的 config/ 下'));
  }
  if (atOrUnder(home, config)) {
    errors.push(fail('HOME_INSIDE_CONFIG', `home 在 config 路径底下：${home}`, 'config 应是文件，home 应是它的上级目录之外'));
  }
  const roots = Array.isArray(cfg && cfg.roots) ? cfg.roots : [];
  const excludes = (Array.isArray(cfg && cfg.exclude_dirs) ? cfg.exclude_dirs : [])
    .filter((e) => e && typeof e.path === 'string')
    .map((e) => e.path);
  if (!roots.length) {
    errors.push(fail('NO_ROOTS', 'config.roots 为空', '用 templateConfig() 生成，或补上白名单内的 roots'));
  }
  for (const r of roots) {
    const p = r && r.path;
    if (!p || typeof p !== 'string') {
      errors.push(fail('ROOT_BAD', `root 缺 path：${JSON.stringify(r)}`, 'roots 每项要 {label,path}'));
      continue;
    }
    if (!allowedRoots.some((a) => atOrUnder(p, a))) {
      errors.push(fail('ROOT_NOT_ALLOWED', `root 不在白名单内：${p}`,
        `只允许 ${allowedRoots.join(' | ')} 及其子目录`));
    }
    // 命中"绝不该被扫"的目录（每日 8 根产物 / 手动 home 自身）时必须已有整目录排除，
    // 否则一次 scan 就是几十 GB 的读取，还会把索引产物当业务文件索引进去。
    for (const ns of neverScanned) {
      if (!overlaps(p, ns)) continue;
      if (!excludes.some((e) => atOrUnder(e, ns) && atOrUnder(ns, e))) {
        errors.push(fail(ns === dailyHome ? 'LEAK_DAILY_DATA' : 'LEAK_SELF_INDEX',
          `root ${p} 覆盖 ${ns} 且未整目录排除`, 'exclude_dirs 要含该目录本身'));
      }
    }
  }
  return errors;
}

/** 只放行 read-only 的 scan 调用形态；防止以后有人把包装层改成 daily/purge。 */
export function scanArgs({ script = WSINDEX_SCRIPT, home, config, runId }) {
  const args = [script, '--home', home, '--config', config, 'scan', '--run-id', runId];
  const banned = ['daily', 'purge', 'quarantine', 'restore', 'repowiki-export'];
  if (runId.startsWith('auto-')) throw new Error('run-id 不许用 auto- 前缀：那是每日任务的保留策略域');
  if (banned.some((b) => args.includes(b))) throw new Error(`包装层只允许 scan，拒生成命令：${args.join(' ')}`);
  return args;
}

function defaultExec(args, { timeoutMs = DEFAULT_TIMEOUT_MS, python = DEFAULT_PYTHON } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, killed: false, spawnError: String((e && e.message) || e), stdout: '', stderr: '' });
      return;
    }
    let out = '';
    let err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; try { child.kill(); } catch { /* 已退出 */ } }, timeoutMs);
    child.stdout && child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr && child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, killed, spawnError: String((e && e.code) || (e && e.message) || e), stdout: out, stderr: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, killed, stdout: out, stderr: err });
    });
  });
}

function pickReceipt(j) {
  if (!j || typeof j !== 'object') return null;
  const keys = ['run_id', 'started_at', 'finished_at', 'duration_ms', 'files', 'bytes',
    'excluded_files', 'excluded_bytes', 'changed_files', 'dupe_groups', 'refs_rows',
    'incremental', 'prev_run', 'config_path', 'config_sha256', 'missing_roots'];
  const out = {};
  for (const k of keys) if (j[k] !== undefined) out[k] = j[k];
  if (Array.isArray(j.warnings)) {
    out.warning_count = j.warnings.length;
    out.warnings = j.warnings.slice(0, 10).map((w) => clip(w, 200));
  }
  return out;
}

/**
 * 触发一次手动 scan 并回读指针/回执。
 * 失败时旧 latest 必须原样保留——这条在包装层再验一遍字节，不依赖 Python 侧自觉。
 */
export async function runManualIndex({
  home = MANUAL_HOME,
  config = path.join(home, 'config', 'roots.json'),
  allowedRoots = ALLOWED_ROOTS,
  neverScanned = NEVER_SCANNED,
  dailyHome = DAILY_HOME,
  script = WSINDEX_SCRIPT,
  python = DEFAULT_PYTHON,
  runId = `manual-${localStamp()}`,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  plan = false,
  exec = defaultExec,
  fsImpl = fs,
} = {}) {
  const started = Date.now();
  const homeAbs = path.resolve(String(home));
  const configAbs = path.resolve(String(config));
  const latestPath = path.join(homeAbs, 'latest');
  const base = { home: homeAbs, config: configAbs, runId, script };

  if (!fsImpl.existsSync(script)) {
    return { ...base, ok: false, plan, error: fail('SCRIPT_MISSING', `索引器不在位：${script}`, '确认 CC_work/tools/wsindex/wsindex.py 存在') };
  }

  let cfg;
  let created = false;
  if (fsImpl.existsSync(configAbs)) {
    const r = readJsonSafe(configAbs);
    if (!r.ok) return { ...base, ok: false, plan, error: fail('CONFIG_UNREADABLE', `config 解析失败：${r.error}`, '删掉坏 config 让包装层重新生成，或手工修好') };
    cfg = r.json;
  } else {
    cfg = templateConfig({ home: homeAbs, roots: allowedRoots, dailyHome });
  }

  const errors = checkSafety({ home: homeAbs, config: configAbs, cfg, allowedRoots, neverScanned, dailyHome });
  const roots = (cfg.roots || []).map((r) => r.path);
  const missingRoots = roots.filter((r) => !fsImpl.existsSync(r));
  if (errors.length) {
    return { ...base, ok: false, plan, configCreated: false, roots, missingRoots, errors, error: errors[0] };
  }
  const args = scanArgs({ script, home: homeAbs, config: configAbs, runId });
  if (plan) {
    return { ...base, ok: true, plan: true, configCreated: false, roots, missingRoots, args, command: `${python} ${args.join(' ')}` };
  }
  // 判定全过才落 config：不合规的模板不该先污染 home。
  if (!fsImpl.existsSync(configAbs)) {
    try {
      fsImpl.mkdirSync(path.dirname(configAbs), { recursive: true });
      fsImpl.writeFileSync(configAbs, `${JSON.stringify(cfg, null, 1)}\n`, 'utf8');
      created = true;
    } catch (e) {
      return { ...base, ok: false, plan, error: fail('CONFIG_WRITE_FAILED', `写不出 config：${(e && e.message) || e}`, '检查目录权限') };
    }
  }

  const before = readRaw(latestPath);
  const r = await exec(args, { timeoutMs, python, cwd: REPO_ROOT });
  const after = readRaw(latestPath);
  const latest = (() => {
    if (!after) return null;
    try { return JSON.parse(after.toString('utf8')); } catch { return { unparsable: true, raw: clip(after.toString('utf8'), 200) }; }
  })();
  const receiptPath = path.join(homeAbs, 'runs', runId, 'receipt.json');
  const receiptRead = readJsonSafe(receiptPath);
  const receipt = receiptRead.ok ? pickReceipt(receiptRead.json) : null;
  const statusPath = path.join(homeAbs, 'last_status.json');
  const statusRead = readJsonSafe(statusPath);
  const preserved = before === null ? after === null : (after !== null && before.equals(after));
  const result = {
    ...base,
    plan: false,
    configCreated: created,
    roots,
    missingRoots,
    args,
    exitCode: r.code,
    killed: Boolean(r.killed),
    stdout: clip(r.stdout),
    stderr: clip(r.stderr),
    latestPath,
    latestBefore: before ? before.toString('utf8') : null,
    latest,
    receiptPath,
    receipt,
    // manual scan 不写 last_status.json（那是 daily 的产物）；这里只回读现状，供面板同口径展示。
    status: statusRead.ok ? { path: statusPath, ...statusRead.json } : { path: statusPath, present: false },
    latestPreserved: preserved,
    elapsedMs: Date.now() - started,
  };
  if (r.spawnError) return { ...result, ok: false, error: fail('SPAWN_FAILED', `起不了索引器：${r.spawnError}`, `确认 python 在 PATH 或传 python=<解释器路径>`) };
  if (r.killed) return { ...result, ok: false, error: fail('TIMEOUT', `scan 超过 ${timeoutMs}ms 被杀`, '看 run 目录里已落的产物；旧指针未被覆盖', { latestPreserved: preserved }) };
  if (r.code !== 0) return { ...result, ok: false, error: fail('SCAN_FAILED', `wsindex scan 退出码 ${r.code}`, clip(r.stderr || r.stdout, 400)) };
  if (!latest || latest.run_id !== runId) {
    return { ...result, ok: false, error: fail('POINTER_NOT_PUBLISHED', `latest 未指向本次 run：${JSON.stringify(latest)}`, 'scan 成功却没换指针，按失败处理（不猜）') };
  }
  if (!receipt) return { ...result, ok: false, error: fail('RECEIPT_MISSING', `读不到本次回执：${receiptPath}`, '指针已换但回执缺失，如实报失败') };
  return { ...result, ok: true, error: null };
}

export { defaultExec, atOrUnder, keyOf };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plan = process.argv.includes('--plan');
  const out = await runManualIndex({ plan });
  process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);
  process.exitCode = out.ok ? 0 : 1;
}
