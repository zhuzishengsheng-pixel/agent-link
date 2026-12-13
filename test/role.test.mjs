// R 线（N2a）：SuperAgent role 落地。
// 覆盖：注册写 role / 非法值拒绝且不写盘 / 缺省与 null 语义 / updateRegistryEntry 保留 /
//       优先级（registry > manifest > member）/ manifest 契约 / MCP list·peers·health 输出 /
//       面板 /api/index 的 role 与「Super Agent」标签。全程临时 home，不碰真实 ~/.agent-link。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ROLES, isRole, resolveRole, registerAgent, listPeers, updateRegistryEntry, registryPath,
} from '#core/registry.mjs';
import {
  MANIFEST_SCHEMA_ID, MANIFEST_ROLES, validateManifest, normalizeManifest,
} from '#protocol/harness-contract.mjs';
import { manifestRoleForInstance } from '#protocol/harness-registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.resolve(HERE, '..', 'mcp-server.mjs');
const PANEL_SERVER = path.resolve(HERE, '..', 'panel', 'server.mjs');

function tempHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withHome(home) {
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  return () => {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄未释放 */ }
  };
}

// 极简 stdio MCP 客户端（与 s11 同形）：按 id 匹配响应。
class Mcp {
  constructor(home) {
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.child = spawn(process.execPath, [MCP_SERVER], {
      env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_INSTANCE_NAME: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.err = '';
    this.child.stderr.on('data', (d) => { this.err += String(d); });
    this.child.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.id !== undefined && this.pending.has(j.id)) {
          const { resolve, reject } = this.pending.get(j.id);
          this.pending.delete(j.id);
          if (j.error) reject(new Error(JSON.stringify(j.error))); else resolve(j.result);
        }
      }
    });
  }
  rpc(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return { obj: JSON.parse(r.content[0].text), isError: !!r.isError };
  }
  close() { try { this.child.kill(); } catch { /* 已退 */ } }
}

function startPanel(home) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [PANEL_SERVER], {
      env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 8000);
    proc.stdout.on('data', (d) => {
      out += String(d);
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, base: `http://127.0.0.1:${port}` }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

function manifestBase(overrides = {}) {
  return {
    schema: MANIFEST_SCHEMA_ID,
    id: 'role-demo',
    displayName: 'Role demo harness',
    transports: [{ id: 'pull', type: 'file-pull', capabilities: ['deliver', 'observe', 'ack'] }],
    ...overrides,
  };
}

test('R：role 枚举与 manifest.role 契约（纯函数）', async (t) => {
  await t.test('registry 与 manifest 的角色枚举一致，解析顺序固定', () => {
    assert.deepEqual([...ROLES], ['super_agent', 'member']);
    assert.deepEqual([...MANIFEST_ROLES], [...ROLES], '两处枚举不得漂移');
    assert.equal(isRole('super_agent'), true);
    assert.equal(isRole('member'), true);
    assert.equal(isRole('admin'), false);
    assert.equal(isRole(null), false);
    assert.deepEqual(resolveRole('super_agent', 'member'), { role: 'super_agent', roleSource: 'registry' });
    assert.deepEqual(resolveRole(null, 'super_agent'), { role: 'super_agent', roleSource: 'manifest' });
    assert.deepEqual(resolveRole(undefined, undefined), { role: 'member', roleSource: 'default' });
  });

  await t.test('manifest.role 可选且校验严格；未知字段仍按 schema 拒绝', () => {
    const okManifest = manifestBase({ role: 'super_agent' });
    const v = validateManifest(okManifest);
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    const n = normalizeManifest(okManifest);
    assert.equal(n.ok, true);
    assert.equal(n.manifest.role, 'super_agent', '规范化不得丢 role');

    const noRole = validateManifest(manifestBase());
    assert.equal(noRole.ok, true);

    for (const bad of ['admin', 'SuperAgent', '', 1, true]) {
      const badV = validateManifest(manifestBase({ role: bad }));
      assert.equal(badV.ok, false, `role=${String(bad)} 应被拒绝`);
      assert.ok(badV.errors.some((e) => e.code === 'BAD_ROLE' && e.path === '$.role'), JSON.stringify(badV.errors));
    }
    const unknown = validateManifest(manifestBase({ roles: ['member'] }));
    assert.equal(unknown.ok, false);
    assert.ok(unknown.errors.some((e) => e.code === 'UNKNOWN_FIELD'));
  });

  await t.test('manifestRoleForInstance：按名字/kind 选 manifest 的 role 默认值', () => {
    const manifests = [
      normalizeManifest(manifestBase({ id: 'sa-harness', role: 'super_agent', match: { names: ['lane-a'] } })).manifest,
      normalizeManifest(manifestBase({ id: 'mem-harness', role: 'member', match: { kinds: ['mem-kind'] } })).manifest,
      normalizeManifest(manifestBase({ id: 'generic-pull' })).manifest,
    ];
    assert.equal(manifestRoleForInstance({ name: 'lane-a' }, { manifests }), 'super_agent');
    assert.equal(manifestRoleForInstance({ name: 'zzz', kind: 'mem-kind' }, { manifests }), 'member');
    assert.equal(manifestRoleForInstance({ name: 'zzz', kind: 'other' }, { manifests }), null, '无匹配且无 role → null');
  });
});

test('R：registry 写入/拒绝/保留与角色优先级（临时 home）', async (t) => {
  const home = tempHome('agent-link-role-unit-');
  const restore = withHome(home);
  t.after(restore);

  const raw = () => fs.readFileSync(registryPath(), 'utf8');
  const storedRole = (name) => JSON.parse(raw()).instances[name]?.role;
  const hasStoredRole = (name) => Object.prototype.hasOwnProperty.call(JSON.parse(raw()).instances[name] || {}, 'role');

  await t.test('注册 super_agent / member 写进 instances.<name>.role', () => {
    assert.equal(registerAgent({ name: 'sa', kind: 'role-test', role: 'super_agent' }).ok, true);
    assert.equal(registerAgent({ name: 'mem', kind: 'role-test', role: 'member' }).ok, true);
    assert.equal(storedRole('sa'), 'super_agent');
    assert.equal(storedRole('mem'), 'member');
    const peers = listPeers().peers;
    const sa = peers.find((p) => p.name === 'sa');
    assert.equal(sa.role, 'super_agent');
    assert.equal(sa.roleSource, 'registry');
    assert.equal(sa.registryRole, 'super_agent');
    assert.equal(peers.find((p) => p.name === 'mem').role, 'member');
  });

  await t.test('非法 role 结构化拒绝，registry 不写（连实例都不建）', () => {
    const before = raw();
    const r = registerAgent({ name: 'bad-role', role: 'boss' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BAD_ROLE');
    assert.ok(r.error.next);
    assert.equal(raw(), before, '拒绝的注册不得产生任何写盘');
    assert.equal(JSON.parse(raw()).instances['bad-role'], undefined);
  });

  await t.test('缺省 = 不写字段、有效 member；null = 显式清空；再次缺省保留旧值', () => {
    assert.equal(registerAgent({ name: 'plain' }).ok, true);
    assert.equal(hasStoredRole('plain'), false, '缺省不伪造 role 字段');
    let p = listPeers().peers.find((x) => x.name === 'plain');
    assert.equal(p.role, 'member');
    assert.equal(p.roleSource, 'default');
    assert.equal(p.registryRole, null);

    assert.equal(registerAgent({ name: 'plain', role: null }).ok, true);
    assert.equal(hasStoredRole('plain'), true, '显式 null 应落盘为 null（区别于缺省）');
    assert.equal(storedRole('plain'), null);

    assert.equal(registerAgent({ name: 'plain', kind: 'again' }).ok, true);
    assert.equal(storedRole('plain'), null, '缺省注册保留已登记的 null');

    assert.equal(registerAgent({ name: 'sa', kind: 'again' }).ok, true);
    assert.equal(storedRole('sa'), 'super_agent', '缺省注册保留已登记的角色');
  });

  await t.test('updateRegistryEntry：未显式改 role 一律保留', () => {
    assert.equal(registerAgent({ name: 'keeper', role: 'super_agent' }).ok, true);
    assert.equal(updateRegistryEntry('keeper', (prev) => ({ ...prev, note: 'report' })).entry.role, 'super_agent');
    // patch 整对象重建、不 spread prev 时也不许把角色顺走
    assert.equal(updateRegistryEntry('keeper', () => ({ displayName: 'K' })).entry.role, 'super_agent');
    // 显式改才改
    assert.equal(updateRegistryEntry('keeper', (prev) => ({ ...prev, role: 'member' })).entry.role, 'member');
    assert.equal(storedRole('keeper'), 'member');
  });

  await t.test('优先级：registry 有效值 > manifest 默认 > member', () => {
    const by = (name) => listPeers({ manifestRoleOf: () => null }).peers.find((p) => p.name === name);
    assert.equal(registerAgent({ name: 'c1', role: 'super_agent' }).ok, true);
    assert.equal(registerAgent({ name: 'c2', role: 'member' }).ok, true);
    const peers = listPeers({ manifestRoleOf: (name) => ({
      c1: 'member',      // registry super_agent 应压过 manifest member
      c2: 'super_agent', // registry member 应压过 manifest super_agent
      c3: 'super_agent',
      c4: 'member',
      c5: 'bogus',       // 非法 manifest 值忽略
    })[name] || null }).peers;
    const get = (n) => peers.find((p) => p.name === n);

    assert.deepEqual([get('c1').role, get('c1').roleSource], ['super_agent', 'registry']);
    assert.deepEqual([get('c2').role, get('c2').roleSource], ['member', 'registry']);

    assert.equal(registerAgent({ name: 'c3' }).ok, true);
    assert.equal(registerAgent({ name: 'c4' }).ok, true);
    assert.equal(registerAgent({ name: 'c5' }).ok, true);
    const peers2 = listPeers({ manifestRoleOf: (name) => ({
      c3: 'super_agent', c4: 'member', c5: 'bogus',
    })[name] || null }).peers;
    const g2 = (n) => peers2.find((p) => p.name === n);
    assert.deepEqual([g2('c3').role, g2('c3').roleSource, g2('c3').manifestRole], ['super_agent', 'manifest', 'super_agent']);
    assert.deepEqual([g2('c4').role, g2('c4').roleSource], ['member', 'manifest']);
    assert.deepEqual([g2('c5').role, g2('c5').roleSource, g2('c5').manifestRole], ['member', 'default', null]);
    assert.equal(by('sa').registryRole, 'super_agent');
  });
});

test('R：MCP link_register/peers/list/health 暴露 role（隔离子进程）', async (t) => {
  const home = tempHome('agent-link-role-mcp-');
  const restore = withHome(home);
  // bridge-config 决定 link_list 的实例行；kind 用 role-test，匹配不到网络型 harness（generic-pull 只读文件）。
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify({
    instances: {
      'role-lane': { kind: 'role-test' },
      'other-lane': { kind: 'role-test' },
    },
  }));
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); restore(); });

  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'role-selftest', version: '0' } });

  await t.test('link_register schema 接受 role，tools/list 可见 enum', async () => {
    const tl = await mcp.rpc('tools/list', {});
    const reg = tl.tools.find((x) => x.name === 'link_register');
    assert.ok(reg.inputSchema.properties.role, 'link_register 必须暴露 role（additionalProperties:false 下否则会被挡）');
    assert.deepEqual(reg.inputSchema.properties.role.enum, ['super_agent', 'member']);
  });

  await t.test('注册 super_agent/member/缺省；非法值拒绝且不落盘', async () => {
    const a = await mcp.call('link_register', { name: 'role-lane', kind: 'role-test', role: 'super_agent' });
    assert.equal(a.obj.ok, true);
    assert.equal(a.obj.entry.role, 'super_agent');
    const b = await mcp.call('link_register', { name: 'plain-lane', kind: 'role-test' });
    assert.equal(b.obj.ok, true);
    assert.equal(b.obj.entry.role, undefined, '缺省不写 role 字段');

    const bad = await mcp.call('link_register', { name: 'bad-lane', kind: 'role-test', role: 'boss' });
    assert.equal(bad.obj.ok, false);
    assert.equal(bad.obj.error.code, 'BAD_ROLE');
    assert.equal(bad.isError, true);
    const disk = JSON.parse(fs.readFileSync(path.join(home, 'registry.json'), 'utf8'));
    assert.equal(disk.instances['bad-lane'], undefined, '非法 role 不得写 registry');
  });

  await t.test('link_peers：role/roleSource/registryRole 三件套', async () => {
    const p = await mcp.call('link_peers');
    assert.equal(p.obj.ok, true);
    const sa = p.obj.peers.find((x) => x.name === 'role-lane');
    const plain = p.obj.peers.find((x) => x.name === 'plain-lane');
    assert.deepEqual([sa.role, sa.roleSource, sa.registryRole], ['super_agent', 'registry', 'super_agent']);
    assert.deepEqual([plain.role, plain.roleSource, plain.registryRole], ['member', 'default', null]);
  });

  await t.test('link_list：已注册按 registry，未注册按 manifest/缺省', async () => {
    const l = await mcp.call('link_list');
    assert.equal(l.obj.ok, true);
    const row = l.obj.instances.find((x) => x.instance === 'role-lane');
    const other = l.obj.instances.find((x) => x.instance === 'other-lane');
    assert.deepEqual([row.role, row.roleSource, row.registryRole], ['super_agent', 'registry', 'super_agent']);
    assert.deepEqual([other.role, other.roleSource, other.registryRole], ['member', 'default', null]);
    assert.equal(row.kind, 'role-test', '既有字段不动');
  });

  await t.test('link_health：失败也带 role（native 通道状态与角色分开报）', async () => {
    const h = await mcp.call('link_health', { instance: 'role-lane' });
    assert.deepEqual([h.obj.role, h.obj.roleSource, h.obj.registryRole], ['super_agent', 'registry', 'super_agent']);
    assert.equal(h.obj.instance, 'role-lane');
    assert.equal(h.obj.bridge.ok, false, '临时 root 没有 bridge 行：如实报 NO_CHANNEL，不伪造');
    assert.ok(h.obj.bridge.error && h.obj.bridge.error.code === 'NO_CHANNEL');
    const h2 = await mcp.call('link_health', { instance: 'other-lane' });
    assert.deepEqual([h2.obj.role, h2.obj.roleSource, h2.obj.registryRole], ['member', 'default', null]);
  });
});

test('R：面板 /api/index 暴露 role 并给出 Super Agent 标签（隔离面板进程）', async (t) => {
  const home = tempHome('agent-link-role-panel-');
  const restore = withHome(home);
  registerAgent({ name: 'sup', kind: 'role-test', displayName: 'SUP', role: 'super_agent' });
  registerAgent({ name: 'mem', kind: 'role-test', displayName: 'MEM', role: 'member' });
  registerAgent({ name: 'dflt', kind: 'role-test', displayName: 'DFLT' });

  const { proc, base } = await startPanel(home);
  t.after(() => { proc.kill(); restore(); });

  const r = await fetch(`${base}/api/index`).then((x) => x.json());
  assert.equal(r.ok, true);
  assert.equal(r.peerCount, 3);
  const byName = Object.fromEntries(r.peers.map((p) => [p.name, p]));
  assert.deepEqual([byName.sup.role, byName.sup.roleSource, byName.sup.registryRole], ['super_agent', 'registry', 'super_agent']);
  assert.equal(byName.sup.roleLabel, 'Super Agent');
  assert.equal(byName.mem.roleLabel, null, 'member 不挂 Super Agent 标签');
  assert.equal(byName.dflt.role, 'member');
  assert.equal(byName.dflt.roleSource, 'default');
  assert.equal(byName.dflt.roleLabel, null);
  // 既有字段保持
  assert.equal(byName.sup.displayName, 'SUP');
  assert.equal(byName.sup.kind, 'role-test');
  assert.equal(byName.sup.online, true);
});