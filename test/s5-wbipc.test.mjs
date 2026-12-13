import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { connectWorkBuddy, makeProof, ticketId } from '../adapters/wb-pipe.mjs';

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function makeStubServer(ticket, { badProof = false } = {}) {
  const server = net.createServer((sock) => {
    let buf = '';
    let clientNonce = null;
    let nonceS = null;
    const send = (o) => sock.write(JSON.stringify(o) + '\n');
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.type === 'session_hello') {
          if (m.ticket_id !== ticketId(ticket)) return send({ type: 'session_hello_error', code: 'ticket_invalid' });
          clientNonce = m.client_nonce; nonceS = b64url(crypto.randomBytes(16));
          const sp = makeProof(ticket, 'server', 1, sock.serverEndpoint, clientNonce, nonceS);
          return send({ type: 'session_challenge', protocol: 1, server_nonce: nonceS, server_proof: badProof ? b64url(crypto.randomBytes(32)) : sp });
        }
        if (m.type === 'session_prove') {
          const expect = makeProof(ticket, 'client', 1, sock.serverEndpoint, clientNonce, nonceS);
          if (m.client_proof !== expect) return send({ type: 'session_hello_error', code: 'proof_invalid' });
          return send({ type: 'session_hello_ack', pipes: ['wb.request', 'wb.entitlement'], connection_epoch: 'ep-test' });
        }
        if (m.jsonrpc === '2.0') {
          if (m.method === 'broker/ListPipes') return send({ jsonrpc: '2.0', id: m.id, result: { pipes: ['wb.request', 'wb.entitlement'] } });
          if (m.method === 'broker/GetPipe') return send({ jsonrpc: '2.0', id: m.id, result: { channel: 'c:wb.request', methods: ['http.fetch'] } });
          return send({ jsonrpc: '2.0', id: m.id, error: { code: 'METHOD_UNKNOWN', message: 'no' } });
        }
      }
    });
  });
  return server;
}

function listenPipe(server, name) {
  return new Promise((res) => {
    server.on('connection', (s) => { s.serverEndpoint = name; });
    server.listen(name, () => res());
  });
}

test('S5 WorkBuddy 握手：双向证明 + 列管道 + 调方法', async (t) => {
  const ticket = 'test-ticket-' + crypto.randomBytes(8).toString('hex');
  const name = `\\\\.\\pipe\\agent-link-test-${process.pid}-${Date.now()}`;
  const server = makeStubServer(ticket);
  await listenPipe(server, name);
  t.after(() => new Promise((r) => server.close(r)));

  await t.test('正常握手并拿到管道与方法', async () => {
    const wb = await connectWorkBuddy({ endpoint: name, ticket });
    assert.equal(wb.ok, true, JSON.stringify(wb));
    assert.deepEqual(wb.pipes, ['wb.request', 'wb.entitlement']);
    const list = await wb.call('broker/ListPipes');
    assert.equal(list.ok, true);
    const get = await wb.call('broker/GetPipe', { pipe: 'wb.request' });
    assert.deepEqual(get.result.methods, ['http.fetch']);
    wb.close();
  });

  await t.test('ticket 不对：对端回 hello_error', async () => {
    const wb = await connectWorkBuddy({ endpoint: name, ticket: 'wrong-ticket' });
    assert.equal(wb.ok, false);
    assert.equal(wb.code, 'TICKET_INVALID');
  });

  await t.test('对端证明不了自己 → ENDPOINT_UNTRUSTED（硬失败，不降级）', async () => {
    const bad = makeStubServer(ticket, { badProof: true });
    const name2 = `\\\\.\\pipe\\agent-link-test-bad-${process.pid}-${Date.now()}`;
    await listenPipe(bad, name2);
    try {
      const wb = await connectWorkBuddy({ endpoint: name2, ticket });
      assert.equal(wb.ok, false);
      assert.equal(wb.code, 'ENDPOINT_UNTRUSTED');
    } finally {
      await new Promise((r) => bad.close(r));
    }
  });
});
