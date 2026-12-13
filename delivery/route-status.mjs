// 共享只读路由视图：CLI 的 list/health 与 MCP 的 link_list/link_health 用同一份口径，
// 同一实例在两个入口给出的 kind/候选/证据必须一致。只读 manifest 与探测缓存——绝不投递、绝不执行 CLI。
import { planTransport, adapterOf } from '#protocol/harness-router.mjs';
import { loadConfig } from '../adapters/qoder-bridge.mjs';
import { discoverGateway as discoverWorkbuddyGateway } from '../adapters/wb-gateway.mjs';
// 只读 CDP 探测（GET /json/version + /json + 严格页面匹配）：不启动 WorkBuddy、不驱动页面。
import { probeCdp } from '../adapters/wb-cdp.mjs';

function safeConfig() {
  try { return loadConfig(); } catch { return null; }
}

// 没显式给 instance 行时从 bridge-config 补一行：否则 port/url 取不到，probe 只能报 ENDPOINT_UNRESOLVED，
// 同一实例在 list（带行）与 health（不带行）会给出不同证据。
function instanceRow(name, { instance = null, config = null }) {
  if (instance) return instance;
  const entry = config && config.instances && config.instances[name];
  return entry ? { ...entry, instance: name } : null;
}

// 探测能证明"通道活着"的类型；CLI 的 command 探测只证明可执行文件在位，证明不了已登录。
const CHANNEL_PROBES = new Set(['http-inject', 'http-api', 'mcp']);

// WorkBuddy gateway 的入口只能从 sidecar 数据管道现取：端口与一次性口令随会话变化，静态 portEnv 探不到。
// 用内存中的口令做一次只读 GET；只有 /health 200 才算证实。没管道/探测失败一律 unresolved——
// 只说明当前没有可证实的活通道（需 WorkBuddy 有活动会话），不代表通道坏了。
const WB_GATEWAY_HEALTH_PATH = '/health';

function wbDiscoveryDisabled() {
  // 测试开关：强制按"未发现管道"处理，只会让判定更保守，绝不制造 verified。
  return String(process.env.AGENT_LINK_WB_DISCOVERY || '').toLowerCase() === 'off';
}

async function probeWorkbuddyGateway({ timeoutMs = 1500, discover = discoverWorkbuddyGateway, fetchImpl = fetch } = {}) {
  const sessionNote = '需 WorkBuddy 有活动会话（sidecar 数据管道随会话存在）';
  if (wbDiscoveryDisabled()) {
    return {
      status: 'unresolved', ok: false,
      error: { code: 'NO_CHANNEL', message: '管道发现未启用（AGENT_LINK_WB_DISCOVERY=off）' },
      message: `${sessionNote}：管道发现未启用，不能证实`,
    };
  }
  let gw;
  try {
    gw = await discover({ force: true, timeoutMs });
  } catch (e) {
    return {
      status: 'unresolved', ok: false,
      error: { code: (e && e.code) || 'NO_CHANNEL', message: String((e && e.message) || e).slice(0, 200) },
      message: `${sessionNote}：当前没发现数据管道，不能证实`,
    };
  }
  if (!gw || !gw.host || !gw.port || !gw.password) {
    return {
      status: 'unresolved', ok: false,
      error: { code: 'ENDPOINT_UNRESOLVED', message: '管道横幅缺少 host/port/口令' },
      message: `${sessionNote}：管道横幅不完整，不能证实`,
    };
  }
  const url = `http://${gw.host}:${Number(gw.port)}${WB_GATEWAY_HEALTH_PATH}`;
  const started = Date.now();
  try {
    const r = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json, text/plain, */*', authorization: `Bearer ${gw.password}` },
      signal: AbortSignal.timeout(Math.max(200, Number(timeoutMs) || 1500)),
    });
    const ms = Date.now() - started;
    if (r.status === 200) return { status: 'ok', ok: true, http: 200, ms, url, via: 'discoverGateway' };
    return {
      status: 'unresolved', ok: false, http: r.status, ms, url,
      error: { code: 'HTTP_STATUS', message: `health 返回 HTTP ${r.status}` },
      message: `${sessionNote}：已发现管道但 health 返回 HTTP ${r.status}，不能证实`,
    };
  } catch (e) {
    return {
      status: 'unresolved', ok: false, ms: Date.now() - started, url,
      error: { code: 'PROBE_FAILED', message: String((e && e.message) || e).slice(0, 200) },
      message: `${sessionNote}：已发现管道但 health 探测失败（口令/端口可能已过期），不能证实`,
    };
  }
}

// WorkBuddy CDP 状态探测：只调只读的 probeCdp（GET /json/version + /json，按标题/URL 严格匹配 WB 页面）；
// 绝不启动 WorkBuddy、绝不驱动页面、绝不调 sendViaCdp。9223 不通/页面不唯一一律 unresolved（可尝试、未证实）；
// 只有页面唯一匹配成功才 ok。测试开关只让判定更保守：关掉按"未探测"处理，绝不制造 verified。
function wbCdpProbeDisabled() {
  return String(process.env.AGENT_LINK_WB_CDP_PROBE || '').toLowerCase() === 'off';
}

async function probeWorkbuddyCdp({ timeoutMs = 1500, cdpProbe = probeCdp, fetchImpl = fetch } = {}) {
  if (wbCdpProbeDisabled()) {
    return {
      status: 'unresolved', ok: false, code: 'PROBE_DISABLED',
      error: { code: 'PROBE_DISABLED', message: 'CDP 状态探测未启用（AGENT_LINK_WB_CDP_PROBE=off）' },
      message: 'CDP 状态探测未启用（AGENT_LINK_WB_CDP_PROBE=off），不能证实',
    };
  }
  let r;
  try {
    r = await cdpProbe({ fetchImpl, timeoutMs: Math.max(200, Number(timeoutMs) || 1500) });
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    return {
      status: 'unresolved', ok: false, code: 'PROBE_FAILED',
      error: { code: 'PROBE_FAILED', message: msg },
      message: `CDP 探测异常：${msg.slice(0, 160)}`,
    };
  }
  if (r && r.ok === true) {
    return { status: 'ok', ok: true, http: r.httpStatus ?? null, ms: r.ms ?? null, port: r.port ?? null, code: 'OK', message: null };
  }
  const code = String((r && r.code) || 'CDP_UNAVAILABLE');
  // PORT_OCCUPIED＝9223 被非 CDP 服务占了，确定不能用；其余（连不上/无页/多页）只是未证实，通道仍可尝试。
  const occupied = code === 'PORT_OCCUPIED';
  const message = (r && r.message) || (occupied ? '9223 被非 CDP 服务占用' : 'CDP 9223 不可达');
  return {
    status: occupied ? 'blocked' : 'unresolved',
    ok: !occupied,
    http: r && (r.httpStatus ?? r.http) != null ? (r.httpStatus ?? r.http) : null,
    ms: r && r.ms != null ? r.ms : null,
    code,
    error: { code, message },
    message,
    ...(r && r.reason ? { reason: r.reason } : {}),
    ...(r && r.next ? { next: r.next } : {}),
  };
}

function evidenceOf(transport, probeResult) {
  const status = probeResult && probeResult.status || null;
  const verified = Boolean(status === 'ok' && CHANNEL_PROBES.has(transport && transport.type));
  let note = verified ? null : (probeResult && probeResult.message) || null;
  if (!verified && adapterOf(transport) === 'wb-cli' && status === 'ok') {
    note = 'CLI 探测只证明可执行文件在位，未验证登录态与活会话，不能当作可送达';
  }
  // 官方 Local Assistant 没有只读探针：缺 token 时发不出请求，投递前一律不算可达/已证实。
  if (!verified && adapterOf(transport) === 'wb-official'
    && transport && transport.metadata && transport.metadata.transport === 'localassistant') {
    note = '官方 Local Assistant 不做在线探测：只有进程环境有 WORKBUDDY_ACCESS_TOKEN 时才可能投递；未投递前不算可达或已证实';
  }
  // CDP 只连本机：9222 是 WB 产品口，9223 是 Agent Link 固化口；探测只读 /json/version + /json，不启动、不驱动页面。
  // 未证实就沿用探测给出的真实原因（端口不可达/页面不唯一/端口被占），不覆盖成笼统的"未探测"。
  if (adapterOf(transport) === 'wb-cdp') {
    // note 只写探测到的事实：拿到端口就写端口，拿不到才退化成候选表述。
    if (verified) {
      const cdpPort = probeResult && probeResult.port;
      note = cdpPort ? `CDP 已证实（127.0.0.1:${cdpPort}）` : 'CDP 已证实（127.0.0.1:9222 或 9223）';
    }
    else if (probeResult && probeResult.message) note = probeResult.message;
    else note = 'CDP 仅连本机 127.0.0.1:9222 或 9223；发送前会确保 WorkBuddy 在跑；未探测前不算已证实';
  }
  return {
    verified,
    needsAuth: status === 'reachable-auth',
    entrypoint: Boolean(status === 'ok' || status === 'reachable-auth' || status === 'manual'),
    note,
  };
}

export function routeSummary(candidate) {
  const p = candidate.probeResult || null;
  const ev = evidenceOf(candidate.transport, p);
  return {
    id: candidate.transport.id,
    type: candidate.transport.type,
    adapter: adapterOf(candidate.transport),
    status: candidate.status,
    attemptable: Boolean(candidate.ok),
    ready: ev.entrypoint,
    verified: ev.verified,
    needsAuth: ev.needsAuth,
    note: ev.note,
    blocked: Boolean(candidate.blocked),
    cached: Boolean(candidate.cachedProbe),
    probe: p ? { status: p.status, http: p.http || null, code: p.code || null, error: p.error || null, message: p.message || null } : null,
  };
}

export async function routeStatus(name, { config = null, instance = null, forceProbe = false, probe = true, probeTimeoutMs = 1500, fetchImpl = undefined, discoverGateway = null, cdpProbe = probeCdp } = {}) {
  const cfg = config || safeConfig();
  const inst = instanceRow(name, { instance, config: cfg });
  // fetchImpl 只在显式注入时传：probeHttp 用 `fetchImpl || fetch`，传 null 会把探测打成 PROBE_FAILED。
  const plan = await planTransport({ name, instance: inst, config: cfg, forceProbe, probe, probeTimeoutMs, ...(fetchImpl ? { fetchImpl } : {}) });
  // WorkBuddy gateway 走动态入口：静态端口探测证明不了投递面，改用 discoverGateway 现取 host/port/口令，
  // 再只读探一次 health；只有 200 才 verified。其他 harness 的判定不变。
  if (probe && plan.manifest && plan.manifest.id === 'workbuddy') {
    const gwCandidate = (plan.candidates || []).find((c) => c.transport && c.transport.id === 'gateway');
    if (gwCandidate) {
      const pr = await probeWorkbuddyGateway({
        timeoutMs: probeTimeoutMs,
        discover: discoverGateway || discoverWorkbuddyGateway,
        fetchImpl: fetchImpl || fetch,
      });
      gwCandidate.probeResult = pr;
      gwCandidate.status = pr.status;
      gwCandidate.blocked = false;
      gwCandidate.ok = true;
      gwCandidate.cachedProbe = false;
      if (plan.error && plan.error.transportId === 'gateway') delete plan.error;
    }
  }
  // WorkBuddy 第二条投递通道是 CDP（9223）：gateway sidecar 只随活动会话存在，CDP 可能已就绪。
  // 这里只做只读探测（probeCdp），不启动 WB、不驱动页面；结果只影响 cdp 候选与 verifiedVia，
  // 不改变 selected（主通道 gateway）与发送路由。
  if (probe && plan.manifest && plan.manifest.id === 'workbuddy') {
    const cdpCandidate = (plan.candidates || []).find((c) => c.transport && c.transport.id === 'cdp');
    if (cdpCandidate) {
      const pr = await probeWorkbuddyCdp({
        timeoutMs: probeTimeoutMs,
        cdpProbe: cdpProbe || probeCdp,
        fetchImpl: fetchImpl || fetch,
      });
      cdpCandidate.probeResult = pr;
      cdpCandidate.status = pr.status;
      cdpCandidate.blocked = Boolean(pr.status === 'blocked');
      cdpCandidate.ok = !cdpCandidate.blocked;
      cdpCandidate.cachedProbe = false;
      if (plan.error && plan.error.transportId === 'cdp') delete plan.error;
    }
  }
  const routes = (plan.candidates || []).map(routeSummary);
  const selected = routes.find((r) => r.id === (plan.transport && plan.transport.id)) || null;
  const harness = plan.manifest ? plan.manifest.id : null;
  const legacyKind = plan.hint ? plan.hint.kind : null;
  const verified = routes.some((r) => r.verified);
  const verifiedRoute = routes.find((r) => r.verified) || null;
  // 附加字段：点名"哪条通道被证实"（gateway/cdp），不改 selected 的路由语义。
  const verifiedVia = verifiedRoute
    ? { id: verifiedRoute.id, type: verifiedRoute.type, adapter: verifiedRoute.adapter || null }
    : null;
  const attemptable = routes.some((r) => r.attemptable);
  // 文案勘误（2026-11-22 live）：WB 的 sidecar 数据管道随活动会话存在；gateway unresolved
  // 只表示当前没有可证实的活通道，不等于通道坏了。只改说明，不动 verified/attemptable 判定。
  const wbSessionScoped = harness === 'workbuddy' && selected && selected.id === 'gateway' && selected.status === 'unresolved';
  const sessionScopedNote = wbSessionScoped
    ? (selected.note && /活动会话/.test(selected.note)
      ? selected.note
      : '需 WorkBuddy 有活动会话（sidecar 数据管道随会话存在）；当前探测未证实，不代表通道已坏')
    : null;
  return {
    ok: attemptable,
    ready: routes.some((r) => r.ready),
    pushable: verified,
    pushableNote: verified
      ? null
      : (sessionScopedNote || (selected && selected.note) || (attemptable ? '有可尝试通道，但探测未证实可送达' : '没有可尝试的推送通道')),
    instance: name,
    harness,
    kind: legacyKind === 'room-only' && harness && harness !== 'generic-pull' ? harness : legacyKind,
    selected,
    verifiedVia,
    routes,
    ...(plan.error ? { error: plan.error } : {}),
  };
}

// 把 routeStatus 的口径摊到实例行上：pushable 只在探测证实可送达时为真。
export async function decorateInstances(rows, { config = null, probeTimeoutMs = 800, probe = true, discoverGateway = null, cdpProbe = null, fetchImpl = undefined } = {}) {
  const out = [];
  for (const row of rows || []) {
    const st = await routeStatus(row.instance, {
      config, instance: row, probeTimeoutMs, probe,
      ...(discoverGateway ? { discoverGateway } : {}),
      ...(cdpProbe ? { cdpProbe } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    out.push({
      ...row,
      kind: st.kind || row.kind,
      harness: st.harness,
      attemptable: st.ok,
      pushable: st.pushable,
      ready: st.ready,
      pushableNote: st.pushableNote,
      selected: st.selected,
      verifiedVia: st.verifiedVia || null,
      routes: st.routes,
    });
  }
  return out;
}
