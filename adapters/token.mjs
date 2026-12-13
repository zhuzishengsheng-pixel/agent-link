// token 推导：agent-link 自包含实现。
// 与 reverse-20261101/bridge-cli.mjs 的 deriveToken 逐字同算法（HMAC-SHA256，消息 session-bridge-v1|sorted(instance,peerLabel)），
// 搬进来的目的是让本目录拷到别的机器也能跑：peers.json 走 config.peersPath 运行时读，不构成代码依赖。
// keyHex 只在进程内进 HMAC，绝不日志、绝不进返回值。
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';

export const TOKEN_FORMULA = 'session-bridge-v1|{sorted(instance,peerLabel)}';

function loadPeers(peersPath) {
  const resolvedPath = String(peersPath).replace(/^~/, os.homedir());
  if (!fs.existsSync(resolvedPath)) throw new Error(`no peers at ${resolvedPath}`);
  return JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
}

export function deriveToken(config, targetInstance) {
  const peers = loadPeers(config.peersPath);
  const instanceConfig = config.instances[targetInstance];
  if (!instanceConfig) throw new Error(`unknown instance: ${targetInstance}`);

  const keyLabel = instanceConfig.keyLabel;
  const peer = peers.find((p) => p.label === keyLabel);
  if (!peer) throw new Error(`no peer with label: ${keyLabel}`);

  const peerLabels = [targetInstance, instanceConfig.peerLabel].sort();
  const message = `session-bridge-v1|${peerLabels.join('|')}`;
  return crypto.createHmac('sha256', Buffer.from(peer.keyHex, 'hex')).update(message).digest('hex');
}