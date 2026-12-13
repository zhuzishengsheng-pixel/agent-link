// Read-only P1 closure report. No scan, repair, polling, model call, audit append, or directory creation.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildStatus } from '#protocol/build-info.mjs';
import { loadAgentRoots, readBatches, readEvents, eventsPath, batchesPath, MAX_QUERY_LIMIT } from '#tree/file-events.mjs';
import { loadTree, entriesPath, treeHome as resolveTreeHome } from '#core/tree.mjs';
import { gitAvailable } from '#core/git-tool.mjs';
import { MANUAL_HOME } from '#tree/index-local.mjs';
import { baselineFilePath, baselineConfigPath, resolveBaselineRoots, validateBaselineConfig } from '#tree/index-baseline.mjs';
import { listPeers, agentSessionEntries } from '#core/registry.mjs';
import { listInstances } from '../adapters/qoder-bridge.mjs';
import { routeStatus } from '#delivery/route-status.mjs';
import { readEvents as readDeliveryEvents } from '#core/delivery-ledger.mjs';

const CAP = 200;

export async function communicationSelfCheck({ identity = null, peers = listPeers, instances = listInstances, probe = routeStatus, events = readDeliveryEvents } = {}) {
  const unknowns = [];
  // notes：不影响整体 ok 的提示。未注册的实例（比如没开机的机器）只是暂时联系不上，
  // 不等于本机通讯故障，不能把整体自检拖成 false。
  const notes = [];
  const known = peers().peers || [];
  const configured = instances();
  const byName = new Map(configured.map((r) => [r.instance, r]));
  for (const peer of known) if (!byName.has(peer.name)) byName.set(peer.name, { instance: peer.name, kind: peer.kind });
  const rows = [...byName.keys()].sort();
  const reachableInstances = [];
  for (const instance of rows) {
    let route;
    try { route = await probe(instance, { probeTimeoutMs: 800 }); }
    catch (e) {
      route = { ok: false, pushable: false, attemptable: false, routes: [], error: { code: 'PROBE_FAILED', message: String((e && e.message) || e).slice(0, 200) } };
      unknowns.push(`${instance}: 路由探测失败`);
    }
    const peer = known.find((p) => p.name === instance);
    const sessions = agentSessionEntries(instance);
    const status = route.pushable ? 'reachable' : (route.attemptable ? 'unverified' : (route.routes && route.routes.length ? 'unreachable' : 'unknown'));
    const registered = Boolean(peer && peer.reportedAt);
    if (status !== 'reachable') {
      // 已注册却不可达 = 真故障，拉低 ok；未注册（没开机/没接入）= 提示，不算故障。
      if (registered) unknowns.push(`${instance}: ${status}`);
      else notes.push(`${instance}: ${status}（未注册，可能是没开机/未接入，不影响本机通讯）`);
    }
    if (peer && !sessions.length) unknowns.push(`${instance}: 已注册但未登记会话，无法确认会话级联系人`);
    reachableInstances.push({
      instance, registered: Boolean(peer && peer.reportedAt), source: peer ? peer.source : null,
      reachability: status, pushable: Boolean(route.pushable), attemptable: Boolean(route.attemptable),
      routes: route.routes || [], routeError: route.error || null,
      sessions: sessions.map((s) => ({ sessionId: s.sessionId, wakeTarget: s.wakeTarget || s.sessionId, registeredAt: s.registeredAt, updatedAt: s.updatedAt })),
      recommendedContact: {
        transport: peer ? 'mailbox' : null,
        toSessionRequired: sessions.length > 1,
        toSession: sessions.length === 1 ? sessions[0].sessionId : null,
        push: route.pushable ? { transport: route.verifiedVia || route.selected, sessionId: sessions.length === 1 ? (sessions[0].wakeTarget || sessions[0].sessionId) : null } : null,
        next: !peer ? '目标实例未注册，不能确认联系人' : (sessions.length > 1 ? 'link_peers 选会话后 link_send 带 toSession' : 'link_send 带 to 投信箱；需要唤醒再 push=true'),
      },
    });
  }
  const own = identity && identity.name ? known.find((p) => p.name === identity.name) : null;
  const ownSessions = own ? agentSessionEntries(own.name).map((s) => s.sessionId) : [];
  if (!own) unknowns.push('当前会话身份未登记，不能确认自己能联系谁');
  if (identity && identity.sessionId && !ownSessions.includes(identity.sessionId)) unknowns.push('当前 sessionId 未出现在登记会话中');
  // 只凭实例名上线 ≠ 会话身份。缺 sessionId 时写操作会被拒，必须让调用方看见这一步。
  if (own && !(identity && identity.sessionId)) unknowns.push(`已按实例名 ${identity.name} 上线但未声明会话（该实例已登记 ${ownSessions.length} 个会话）：P0 文件批次/树写入/投递会被拒，先 link_register 并带 sessionId`);
  const recent = events().slice(-20).reverse().map((e) => ({
    at: e.at, evt: e.evt, state: e.evt === 'acked' ? 'observed' : e.evt,
    from: e.from || null, to: e.to, fromSession: e.fromSession || null, sessionId: e.sessionId || null,
    msgId: e.msgId || e.requestId || null, seq: e.upTo ?? e.throughSeq ?? null,
    ok: e.ok ?? e.accepted ?? null, error: e.error || null,
  }));
  return {
    ok: unknowns.length === 0, readOnly: true, generatedAt: new Date().toISOString(),
    me: { name: identity && identity.name || null, sessionId: identity && identity.sessionId || null, registered: Boolean(own), registeredSessions: ownSessions },
    instances: reachableInstances, recentDelivery: recent,
    stateDefinitions: { queued: '已写入信箱，未证明对方读取', observed: '正文已交给接收调用方', ack: '接收方显式确认，不等于任务完成', delivered: '保留为历史兼容字段，不单独作为已读证据' },
    unknowns,
    notes,
  };
}

function hashFile(file) {
  try {
    const buf = fs.readFileSync(file);
    return { path: file, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  } catch (e) { return { path: file, missing: e && e.code === 'ENOENT', error: String((e && e.message) || e).slice(0, 160) }; }
}

function bounded(items, cap = CAP) {
  const rows = Array.isArray(items) ? items : [];
  return { count: rows.length, items: rows.slice(0, cap), truncated: rows.length > cap, cap };
}

function pathState(file) {
  try {
    const st = fs.statSync(file);
    return { state: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other', measurable: true, path: file };
  } catch (e) {
    return { state: e && e.code === 'ENOENT' ? 'missing' : 'unmeasurable', measurable: false, path: file, error: String((e && e.message) || e).slice(0, 160) };
  }
}

function baselineState(home, { env = process.env, rootsConfig, indexConfig } = {}) {
  const file = baselineFilePath(home);
  const config = baselineConfigPath(home);
  const latest = path.join(home, 'latest');
  const out = { state: 'unknown', measurable: false, home, baseline: hashFile(file), config: hashFile(config), latest: hashFile(latest), roots: null, errors: [] };
  if (out.baseline.missing) { out.state = 'missing'; return out; }
  if (out.baseline.error || out.config.error || out.latest.error) { out.state = 'unreadable'; return out; }
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cfg = JSON.parse(fs.readFileSync(config, 'utf8'));
    const pointer = JSON.parse(fs.readFileSync(latest, 'utf8'));
    const resolved = resolveBaselineRoots({ rootsConfig, indexConfig, env });
    out.measurable = true;
    out.record = {
      baselineId: record.baselineId || null, runId: record.runId || null,
      startedAt: record.startedAt || null, finishedAt: record.finishedAt || null,
      watermark: record.watermark || null, pending: record.watermark && record.watermark.pending,
      incremental: record.receiptRef ? record.receiptRef.incremental : null,
      receiptRef: record.receiptRef || null, latestRef: record.latestRef || null,
    };
    if (!resolved.ok) out.errors.push({ code: resolved.code || 'ROOTS_UNRESOLVED', message: resolved.message || 'eligible roots unresolved' });
    else {
      const wanted = resolved.roots.map((r) => r.id).sort();
      const recorded = (record.roots || []).map((r) => r.id).sort();
      out.roots = { declared: resolved.roots.map((r) => ({ id: r.id, path: r.path, pathState: pathState(r.path) })), skipped: resolved.skipped, matches: JSON.stringify(wanted) === JSON.stringify(recorded) };
      if (!out.roots.matches) out.errors.push({ code: 'BASELINE_ROOTS_DRIFT', message: 'baseline roots differ from current eligible declaration' });
      for (const error of validateBaselineConfig({ cfg, resolved, home })) out.errors.push(error);
    }
    const receipt = record.receiptRef && record.receiptRef.path ? hashFile(record.receiptRef.path) : null;
    if (!receipt || receipt.error) out.errors.push({ code: 'RECEIPT_UNREADABLE', message: 'baseline receipt cannot be verified' });
    else if (record.receiptRef.sha256 && receipt.sha256 !== record.receiptRef.sha256) out.errors.push({ code: 'RECEIPT_HASH_MISMATCH', message: 'receipt hash differs from baseline record' });
    if (out.config.sha256 && record.configRef && record.configRef.sha256 !== out.config.sha256) out.errors.push({ code: 'CONFIG_HASH_MISMATCH', message: 'config hash differs from baseline record' });
    if (!pointer || pointer.run_id !== record.runId || (record.latestRef && record.latestRef.run_id !== pointer.run_id)) out.errors.push({ code: 'LATEST_MISMATCH', message: 'latest does not point to baseline runId' });
    out.state = out.errors.length ? 'mismatch' : 'ready';
  } catch (e) { out.state = 'unreadable'; out.errors.push({ code: 'BASELINE_PARSE_FAILED', message: String((e && e.message) || e).slice(0, 160) }); }
  return out;
}

// 只读判据：代码仓 HEAD 前进了、entries 却一行没增 → 有劳动没记账。
// 不用时间猜（B4）：HEAD 是硬事实，行数是硬事实；读不到就 unmeasurable，不判红。
// 导出给契约测试与诊断使用；本函数不写盘。
export function recordingState(tree, target) {
  if (!tree || !tree.repo || !tree.repo.path) return { state: 'unknown', reason: 'tree-has-no-repo' };
  const repo = tree.repo.path;
  const recordedHead = tree.repo.git && tree.repo.git.head ? String(tree.repo.git.head) : null;
  const recordedLines = tree.entries && Number.isInteger(tree.entries.lines) ? tree.entries.lines : null;
  if (!recordedHead || recordedLines === null) return { state: 'unknown', reason: 'tree-missing-head-or-entries', repo };
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: 1500, windowsHide: true });
  let currentLines = null;
  try {
    const raw = fs.readFileSync(entriesPath(target), 'utf8');
    currentLines = raw.trim() ? raw.trim().split(/\r?\n/).length : 0;
  } catch { currentLines = null; }
  if (head.status !== 0 || !String(head.stdout || '').trim() || currentLines === null) {
    return { state: 'unknown', reason: 'head-or-entries-unreadable', repo };
  }
  const currentHead = String(head.stdout).trim();
  const unrecorded = currentHead !== recordedHead && currentLines === recordedLines;
  return {
    state: 'known', repo, recordedHead, currentHead, recordedLines, currentLines,
    entriesGrew: currentLines > recordedLines,
    unrecorded,
    note: unrecorded ? '代码仓 HEAD 已前进但 entries 没有新增：有劳动未记账（必须走 task add/update 才算完成）' : null,
  };
}

// 只看事实：status=running 且 updatedAt 超过阈值的任务。不改状态、不猜结论——
// 到底是做完了忘标、还是真卡住，只有人/原 agent 能定（B3/B4）。
// 72h 起提醒；720h（30 天）起判红：挂一个月没人动，一定是没人负责。
export function runningState(tree, { now = Date.now(), staleHours, criticalHours } = {}) {
  if (!tree || !Array.isArray(tree.nodes)) return { state: 'unknown' };
  const staleH = Number.isFinite(staleHours) ? staleHours : Number(process.env.AGENT_LINK_RUNNING_STALE_HOURS || 72);
  const critH = Number.isFinite(criticalHours) ? criticalHours : Number(process.env.AGENT_LINK_RUNNING_CRITICAL_HOURS || 720);
  const running = tree.nodes.filter((n) => n.type === 'task' && n.status === 'running');
  const age = (n) => {
    const t = n.updatedAt ? Date.parse(n.updatedAt) : NaN;
    return Number.isFinite(t) ? (now - t) / 3600000 : null;
  };
  const withAge = running.map((n) => ({ id: n.id, title: n.title, updatedAt: n.updatedAt || null, hours: Math.round(age(n) ?? -1) }));
  const stale = withAge.filter((n) => n.hours >= staleH);
  const critical = withAge.filter((n) => n.hours >= critH);
  return {
    state: 'known',
    count: running.length,
    staleCount: stale.length,
    criticalCount: critical.length,
    staleHours: staleH,
    criticalHours: critH,
    items: (critical.length ? critical : stale).slice(0, 20),
    note: critical.length
      ? `有 ${critical.length} 个任务挂着超过 ${Math.round(critH / 24)} 天没收口：开工登记了，结束没登记`
      : (stale.length ? `有 ${stale.length} 个 running 超过 ${staleH} 小时，确认是没标结束还是真在跑` : null),
  };
}

export async function readOnlySelfCheck({
  home,
  treeHome: treeHomeDir,
  baselineHome,
  env = process.env,
  rootsConfig,
  indexConfig,
} = {}) {
  const target = path.resolve(String(treeHomeDir || home || resolveTreeHome(env)));
  const baselineTarget = path.resolve(String(baselineHome || home || env.AGENT_LINK_BASELINE_HOME || MANUAL_HOME));
  const roots = loadAgentRoots({ rootsConfig, env });
  const batches = readBatches({ home: target });
  const events = readEvents({ home: target, limit: MAX_QUERY_LIMIT });
  let tree = null;
  let treeError = null;
  try {
    const loaded = await loadTree({ withGit: false, treeHomeDir: target, env });
    tree = loaded.tree || null;
  } catch (e) { treeError = { code: 'TREE_UNREADABLE', message: String((e && e.message) || e).slice(0, 200) }; }
  const allBatches = Array.isArray(batches.batches) ? batches.batches : [];
  const sorted = [...allBatches].sort((a, b) => (b.open && b.open.seq || 0) - (a.open && a.open.seq || 0));
  const projection = tree && tree.fileEvents ? tree.fileEvents : null;
  const report = {
    ok: true,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    mode: 'report-only',
    home: target,
    treeHome: target,
    baselineHome: baselineTarget,
    declaredRoots: roots.ok ? {
      state: roots.roots.every((r) => pathState(r.path).state === 'directory') ? 'covered' : 'incomplete',
      configPath: roots.configPath,
      count: roots.roots.length,
      items: roots.roots.map((r) => ({ id: r.id, policy: r.policy, path: r.path, pathDrift: Boolean(r.pathDrift), ...pathState(r.path) })),
    } : { state: 'unmeasurable', error: roots.error || roots },
    baseline: baselineState(baselineTarget, { env, rootsConfig, indexConfig }),
    batches: {
      state: batches.ok === false ? 'unmeasurable' : 'known',
      total: allBatches.length,
      last: sorted[0] ? { batchId: sorted[0].batchId, status: sorted[0].status, startedAt: sorted[0].startedAt, endedAt: sorted[0].endedAt } : null,
      open: bounded(allBatches.filter((b) => b.status === 'open')),
      interrupted: bounded(allBatches.filter((b) => b.status === 'interrupted')),
      corrupt: bounded(batches.corrupt), tailTruncated: Boolean(batches.tailTruncated),
    },
    events: {
      state: events.ok === false ? 'unmeasurable' : 'known',
      rows: events.stats ? events.stats.rows : 0,
      maxSeq: events.stats ? events.stats.maxSeq : null,
      corrupt: bounded(events.corrupt), corruptTruncated: Boolean(events.corruptTruncated), tailTruncated: Boolean(events.tailTruncated),
      paths: { batches: batchesPath(target), events: eventsPath(target) },
    },
    projection: treeError ? { state: 'unmeasurable', error: treeError } : {
      state: projection ? (projection.error ? 'unmeasurable' : 'known') : 'unknown',
      batchesRead: projection ? projection.batchesRead : null,
      projected: projection ? projection.projected : null,
      skipped: projection ? bounded(projection.skipped) : null,
      // 新旧树都读得出来：重建前是 unmountedTask，重建后是 unmounted + unmountedCount。
      unmounted: projection ? bounded(projection.unmounted || projection.unmountedTask) : null,
      unmountedCount: projection && Number.isInteger(projection.unmountedCount)
        ? projection.unmountedCount
        : (projection && Array.isArray(projection.unmountedTask) ? projection.unmountedTask.length : null),
      error: projection ? projection.error : null,
    },
    quarantine: tree ? {
      state: 'known', count: tree.quarantine ? tree.quarantine.count : 0,
      items: tree.quarantine ? tree.quarantine.items : [],
      truncated: Boolean(tree.quarantine && tree.quarantine.truncated),
      note: '派生视图隔离；原始 entries 与 parentId 不改写，父恢复后重建即解除。',
    } : { state: 'unknown', count: null, items: [] },
    git: gitAvailable(env),
    // 构建自证：正在跑的是哪一版代码。改了不重启 → stale，必须红（否则所有人拿旧行为当新行为）。
    build: buildStatus(),
    recording: treeError ? { state: 'unmeasurable', error: treeError } : recordingState(tree, target),
    // 开工/收工配对：running 长期不收口 → 提醒；超 30 天 → 判红。
    running: treeError ? { state: 'unmeasurable', error: treeError } : runningState(tree),
    warnings: [],
    unknowns: [],
  };
  if (report.running && report.running.state === 'known' && report.running.staleCount > 0) {
    report.warnings.push(report.running.note);
  }
  if (report.build && report.build.stale) report.warnings.push(report.build.note);
  if (!roots.ok) report.unknowns.push('declared-root coverage is unmeasurable');
  if (batches.ok === false || events.ok === false) report.unknowns.push('ledger state is unmeasurable');
  if (!tree) report.unknowns.push('tree projection/quarantine is unmeasurable');
  if (!report.git.available) report.unknowns.push('Git availability is unmeasurable or unavailable');
  report.ok = !report.unknowns.length && report.declaredRoots.state === 'covered'
    && !report.batches.corrupt.count && !report.events.corrupt.count
    && report.baseline.state === 'ready'
    // 有劳动未记账 = 管理已失效，必须红（不是提示项）。
    && !(report.recording && report.recording.unrecorded)
    // 跑的是旧代码 = 所有人看到的行为都不是仓库里那一版，必须红。
    && !(report.build && report.build.stale)
    // 任务挂满 30 天还在 running = 开工登记了、结束没登记，同样判红。
    && !(report.running && report.running.criticalCount > 0);
  return report;
}
