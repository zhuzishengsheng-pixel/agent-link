#!/usr/bin/env node
// harness-status.mjs —— 只看 manifest 声明层：不探测、不启动、不发请求。
import { harnessStatus } from '#protocol/harness-registry.mjs';
import { matchHarness, selectTransport } from '#protocol/harness-contract.mjs';
import { probeHarness, probeAll } from '#protocol/harness-probe.mjs';

const A = process.argv.slice(2);
const json = A.includes('--json');
const doProbe = A.includes('--probe');
function arg(name) { const i = A.indexOf(name); return i >= 0 ? A[i + 1] : null; }
const instanceName = arg('--name');
const instanceKind = arg('--kind');
const status = harnessStatus();

let match = null;
if (instanceName || instanceKind) {
  match = matchHarness(status.manifests, { name: instanceName || '', kind: instanceKind || '' });
  if (match.ok) match.selected = selectTransport(match.manifest, { require: ['deliver'] });
}

const probeOptions = {
  allowRemote: A.includes('--allow-remote'),
  portOverride: arg('--port') ? Number(arg('--port')) : null,
  urlOverride: arg('--url'),
  timeoutMs: arg('--timeout') ? Number(arg('--timeout')) : undefined,
  transportIds: arg('--transport') ? [arg('--transport')] : null,
};
let probe = null;
if (doProbe) {
  probe = match && match.ok
    ? await probeHarness(match.manifest, probeOptions)
    : await probeAll(status.manifests, probeOptions);
}

if (json) {
  process.stdout.write(JSON.stringify({ ...status, match, probe }, null, 2) + '\n');
} else {
  process.stdout.write(`harness manifests  ${status.ok ? 'OK' : 'ATTENTION'}  ${status.count} 个  ${status.dir}\n`);
  const pad = (s, n) => String(s).padEnd(n);
  process.stdout.write(`${pad('id', 18)}${pad('verification', 13)}${pad('transports', 11)}capabilities\n`);
  for (const row of status.matrix) {
    process.stdout.write(`${pad(row.id, 18)}${pad(row.verification, 13)}${pad(row.transportCount, 11)}${row.capabilitySet.join(',') || '(none)'}\n`);
    for (const t of row.transports) {
      process.stdout.write(`  - ${pad(t.id, 16)}${pad(t.type, 14)}${t.capabilities.join(',') || '(none)'}\n`);
    }
  }
  if (status.errors.length) {
    process.stdout.write('errors:\n');
    for (const e of status.errors) process.stdout.write(`  ${e.path}: ${e.code} ${e.message || ''}\n`);
  }
  if (match) {
    process.stdout.write(match.ok
      ? `match: ${match.manifest.id} (${match.matchedBy.join(',')})${match.fallback ? ' fallback' : ''}\n`
      : `match: NO_MATCH name=${instanceName || ''} kind=${instanceKind || ''}\n`);
    if (match && match.ok) {
      const s = match.selected;
      process.stdout.write(s.ok
        ? `deliver transport: ${s.transport.id} (${s.transport.type})\n`
        : `deliver transport: NO_TRANSPORT missing=${(s.error.missing || []).join(',') || '(unknown)'}\n`);
    }
  }
  if (probe) {
    const rows = probe.rows || [probe];
    process.stdout.write('probe:\n');
    for (const p of rows) {
      process.stdout.write(`  ${p.manifestId}  ${p.status}  available=${p.available}  hardFail=${p.summary ? p.summary.hardFail : '?'}\n`);
      for (const r of p.results || []) {
        process.stdout.write(`    - ${pad(r.transportId, 16)}${pad(r.type, 14)}${pad(r.status, 15)}${r.http != null ? `HTTP ${r.http}` : ''}${r.message ? `  ${r.message}` : ''}${r.url ? `  ${r.url}` : ''}${r.target ? `  ${r.target}` : ''}${r.bin ? `  ${r.bin}` : ''}\n`);
      }
    }
  }
}
process.exit(status.ok && (!probe || probe.ok) ? 0 : 1);