import net from 'node:net';
import crypto from 'node:crypto';

const PROTOCOL = 1;
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function encodeTranscript(role, protocol, endpoint, clientNonce, serverNonce) {
  const parts = [role === 'server' ? 'wbipc-s' : 'wbipc-c', String(protocol), endpoint, clientNonce, serverNonce]
    .map((x) => Buffer.from(String(x), 'utf8'));
  const out = Buffer.alloc(parts.reduce((n, b) => n + 4 + b.length, 0));
  let off = 0;
  for (const b of parts) { out.writeUInt32BE(b.length, off); off += 4; b.copy(out, off); off += b.length; }
  return out;
}

export function makeProof(ticket, role, protocol, endpoint, clientNonce, serverNonce) {
  const mac = crypto.createHmac('sha256', Buffer.from(ticket, 'utf8'))
    .update(encodeTranscript(role, protocol, endpoint, clientNonce, serverNonce)).digest();
  return b64url(mac);
}

export function ticketId(ticket) {
  return crypto.createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);
}

class LineSocket {
  constructor(sock) {
    this.sock = sock;
    this.buf = '';
    this.waiters = [];
    sock.on('data', (d) => {
      this.buf += d.toString('utf8');
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg = null;
        try { msg = JSON.parse(line); } catch { continue; }
        const w = this.waiters.shift();
        if (w) w.resolve(msg); else this.queue = (this.queue || []).concat(msg);
      }
    });
  }
  send(obj) { this.sock.write(JSON.stringify(obj) + '\n'); }

  next(timeoutMs = 5000) {
    if (this.queue && this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
      this.waiters.push({ resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  }
}

/**
 * 与 WorkBuddy 本机通道握手（双向 ticket 证明：服务端先自证，再证明我们自己）。
 * 返回 { ok, pipes, epoch, call, close }；失败返回 { ok:false, code, message }。
 */
export async function connectWorkBuddy({ endpoint, ticket, timeoutMs = 5000, connect = (p) => net.connect(p) } = {}) {
  if (!endpoint || !ticket) return { ok: false, code: 'NO_CHANNEL', message: 'endpoint/ticket missing' };
  const sock = connect(endpoint);
  const ls = new LineSocket(sock);
  const clientNonce = b64url(crypto.randomBytes(16));
  try {
    await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); setTimeout(() => rej(new Error('CONNECT_TIMEOUT')), timeoutMs); });
    ls.send({ type: 'session_hello', protocol_min: PROTOCOL, protocol_max: PROTOCOL, client_nonce: clientNonce, ticket_id: ticketId(ticket), client: { kind: 'tool', id: 'agent-link', version: '0.1' } });

    const bail = (code, message) => { try { sock.destroy(); } catch { /* 已关 */ } return { ok: false, code, message }; };

    const challenge = await ls.next(timeoutMs);
    if (challenge.type === 'session_hello_error') {
      return bail(challenge.code === 'protocol_mismatch' ? 'PROTOCOL_MISMATCH' : 'TICKET_INVALID', String(challenge.code));
    }
    if (challenge.type !== 'session_challenge') return bail('ENDPOINT_UNTRUSTED', `unexpected: ${challenge.type}`);
    const expected = makeProof(ticket, 'server', PROTOCOL, endpoint, clientNonce, challenge.server_nonce);
    if (expected !== challenge.server_proof) return bail('ENDPOINT_UNTRUSTED', 'server proof mismatch');

    ls.send({ type: 'session_prove', client_proof: makeProof(ticket, 'client', PROTOCOL, endpoint, clientNonce, challenge.server_nonce) });
    const ack = await ls.next(timeoutMs);
    if (ack.type !== 'session_hello_ack') return bail('TICKET_INVALID', `handshake rejected: ${ack.code || ack.type}`);

    let seq = 0;
    return {
      ok: true,
      pipes: ack.pipes || [],
      epoch: ack.connection_epoch || null,
      async call(method, params = {}, { callTimeoutMs = timeoutMs } = {}) {
        const id = ++seq;
        ls.send({ jsonrpc: '2.0', id, method, params });
        const res = await ls.next(callTimeoutMs);
        if (res.error) return { ok: false, error: res.error };
        return { ok: true, result: res.result };
      },
      close() { try { sock.destroy(); } catch { /* 已关 */ } },
    };
  } catch (e) {
    try { sock.destroy(); } catch { /* 已关 */ }
    return { ok: false, code: /TIMEOUT/.test(String(e.message)) ? 'TIMEOUT' : 'NO_CHANNEL', message: String(e.message || e) };
  }
}
