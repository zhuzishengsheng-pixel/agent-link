// harness-router.mjs —— 把“实例 → manifest → probe → 主推送 transport”串起来。
// 只做选择；实际调用仍由 router 里的 adapter 处理。不按产品名分支，按 manifest/transport 驱动。
import { loadHarnessManifests, manifestForInstance } from '#protocol/harness-registry.mjs';
import { probeHarness, PROBE_HARD_FAIL } from '#protocol/harness-probe.mjs';

export const PUSH_TRANSPORT_TYPES = Object.freeze(['http-inject', 'http-api', 'mcp', 'cli', 'room-pull']);
const ROUTER_BLOCK = new Set([...PROBE_HARD_FAIL].filter((s) => s !== 'unresolved'));
const MANIFEST_TTL_MS = 5000;
const PROBE_TTL_MS = 10000;

let manifestCache = { at: 0, loaded: null };
const probeCache = new Map();

export function clearHarnessRouterCache() {
  manifestCache = { at: 0, loaded: null };
  probeCache.clear();
}

function manifestsNow({ force = false } = {}) {
  const now = Date.now();
  if (!force && manifestCache.loaded && now - manifestCache.at < MANIFEST_TTL_MS) return manifestCache.loaded;
  const loaded = loadHarnessManifests();
  manifestCache = { at: now, loaded };
  return loaded;
}

export function instanceHint(name, { instance = null, config = null } = {}) {
  const fromConfig = config && config.instances && config.instances[name] ? config.instances[name] : null;
  const src = instance || fromConfig || {};
  return {
    ...src,
    name,
    kind: src.kind ?? null,
    port: src.port != null ? Number(src.port) : null,
    url: src.url || null,
  };
}

function probeKey(manifestId, instance, transportId) {
  return `${manifestId}|${instance.name}|${instance.kind || ''}|${instance.port || ''}|${instance.url || ''}|${transportId}`;
}

function candidateOf(transport, probeResult, cachedProbe = false) {
  const blocked = Boolean(probeResult && ROUTER_BLOCK.has(probeResult.status));
  return {
    transport,
    adapter: adapterOf(transport),
    probeResult,
    status: probeResult ? probeResult.status : 'skipped',
    blocked,
    ok: !blocked,
    cachedProbe: Boolean(cachedProbe),
  };
}

async function probeCandidate(manifest, hint, transport, {
  forceProbe, probeTtlMs, probeTimeoutMs, env, fetchImpl,
}) {
  const key = probeKey(manifest.id, hint, transport.id);
  const now = Date.now();
  const cached = !forceProbe && probeCache.get(key) && now - probeCache.get(key).at < probeTtlMs
    ? probeCache.get(key).probe
    : null;
  const report = cached || await probeHarness(manifest, {
    instance: hint,
    portOverride: hint.port,
    timeoutMs: probeTimeoutMs,
    transportIds: [transport.id],
    env,
    fetchImpl,
  });
  if (!cached) probeCache.set(key, { at: now, probe: report });
  const result = (report.results || []).find((r) => r.transportId === transport.id) || null;
  return { candidate: candidateOf(transport, result, Boolean(cached)), report };
}

/**
 * 选择主推送 transport，并给出按 priority 排好的完整候选链。
 * - 只考虑声明了 deliver 的 push 类型；file-pull/manual 不参与主推送。
 * - 主选择保持最高优先级；每个候选都做只读 probe，供 router 在失败后按顺序尝试。
 * - unresolved/unknown 允许尝试，因为 adapter 可能自己发现端口（如 WorkBuddy gateway）。
 */
export async function planTransport({
  name, instance = null, config = null,
  onlyTransport = null,
  forceProbe = false, probe = true, probeTtlMs = PROBE_TTL_MS,
  probeTimeoutMs = 1500, env = process.env, fetchImpl = fetch,
} = {}) {
  if (!name) return { ok: false, error: { code: 'BAD_INPUT', message: 'missing name' } };
  const hint = instanceHint(name, { instance, config });
  const loaded = manifestsNow();
  if (!loaded.ok) {
    return { ok: false, hint, error: { code: 'MANIFEST_INVALID', message: 'harness manifests 有错误', errors: loaded.errors } };
  }
  const match = manifestForInstance({ manifests: loaded.manifests, instance: hint });
  if (!match.ok) return { ok: false, hint, error: { code: 'NO_MANIFEST', message: `没有可用的 harness manifest：${name}` } };
  const manifest = match.manifest;
  const push = manifest.transports.filter((t) => t.capabilities.includes('deliver') && PUSH_TRANSPORT_TYPES.includes(t.type));
  if (!push.length) {
    return {
      ok: false, hint, manifest, match, candidates: [],
      error: { code: 'NO_PUSH_TRANSPORT', message: `${manifest.id} 没有声明可推送 transport`, next: '只写信箱或走房间兜底；不要假装已经唤醒' },
    };
  }

  // onlyTransport：定向投递时把候选钉死在指定 transport 上（先过滤再 probe，别的通道连探测都不做）。
  // 接受单个 id 或按优先级排列的 id 数组；id 未声明/不可推送一律结构化报错，绝不静默换成别的通道。
  const filterIds = typeof onlyTransport === 'string'
    ? [onlyTransport.trim()].filter(Boolean)
    : (Array.isArray(onlyTransport) ? onlyTransport.map((s) => String(s).trim()).filter(Boolean) : null);
  if (onlyTransport != null && (!filterIds || !filterIds.length)) {
    return { ok: false, hint, manifest, match, candidates: [], error: { code: 'BAD_INPUT', message: 'onlyTransport 必须是 transport id 或非空 id 数组', next: '省略该参数按优先级路由，或给 availablePushIds 里的 id' } };
  }
  let selectedPush = push;
  if (filterIds) {
    // 按调用方给的顺序排优先级（如 ['cdp','bridge'] → 先 cdp，不通才 bridge）。
    selectedPush = filterIds.flatMap((id) => push.filter((t) => t.id === id));
    if (!selectedPush.length) {
      return {
        ok: false, hint, manifest, match, candidates: [],
        error: {
          code: 'TRANSPORT_NOT_FOUND',
          transportId: filterIds.join(','),
          message: `${manifest.id} 没有可推送 transport：${filterIds.join(',')}`,
          availablePushIds: push.map((t) => t.id),
          next: 'onlyTransport 只能取 availablePushIds 里的 id；不静默回退到其它通道',
        },
      };
    }
  }

  const candidates = [];
  let selectedReport = null;
  for (const transport of selectedPush) {
    if (!probe) {
      candidates.push(candidateOf(transport, null));
      continue;
    }
    const { candidate, report } = await probeCandidate(manifest, hint, transport, {
      forceProbe, probeTtlMs, probeTimeoutMs, env, fetchImpl,
    });
    candidates.push(candidate);
    if (candidate.transport.id === selectedPush[0].id) selectedReport = report;
  }

  const selected = candidates[0];
  const blocked = selected.blocked;
  return {
    ok: !blocked,
    hint,
    manifest,
    match,
    transport: selected.transport,
    candidates,
    probe: selectedReport,
    probeResult: selected.probeResult,
    probeSkipped: !probe,
    cachedProbe: selected.cachedProbe,
    ...(blocked ? {
      error: {
        code: 'TRANSPORT_UNHEALTHY',
        transportId: selected.transport.id,
        status: selected.probeResult.status,
        message: `主推送 transport 探测失败：${selected.transport.id}/${selected.probeResult.status}`,
        next: '看 probe 详情；修好入口或走房间兜底',
      },
    } : {}),
  };
}

export function adapterOf(transport) {
  return transport && transport.metadata && typeof transport.metadata.adapter === 'string'
    ? transport.metadata.adapter
    : null;
}

export default { planTransport, instanceHint, adapterOf, clearHarnessRouterCache, PUSH_TRANSPORT_TYPES };