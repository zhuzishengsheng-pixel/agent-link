// 模拟 ssh 的本地转发：读 argv 里的 `127.0.0.1:<local>:127.0.0.1:<remote>`，在 local 起 TCP 服务转发到 remote。
// 只用于测试 client.mjs 的通道管理（真实环境当然是 OpenSSH）。被 SIGTERM/进程终止时结束。
import net from 'node:net';

const specs = process.argv.slice(2).filter((a) => /^127\.0\.0\.1:\d+:127\.0\.0\.1:\d+$/.test(a));
if (!specs.length) {
  process.stderr.write(`fake-ssh: 没有 -L 规格：${process.argv.slice(2).join(' ')}\n`);
  process.exit(2);
}

const servers = [];
for (const spec of specs) {
  const m = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(spec);
  const lp = Number(m[1]);
  const rp = Number(m[2]);
  const srv = net.createServer((sock) => {
    const up = net.connect({ host: '127.0.0.1', port: rp });
    const close = () => { try { sock.destroy(); } catch { /* 已关 */ } try { up.destroy(); } catch { /* 已关 */ } };
    sock.on('error', close);
    up.on('error', close);
    sock.on('close', close);
    up.on('close', close);
    sock.pipe(up);
    up.pipe(sock);
  });
  srv.on('error', (e) => {
    process.stderr.write(`fake-ssh: listen ${lp} 失败 ${e.code}\n`);
    process.exit(1);
  });
  srv.listen(lp, '127.0.0.1', () => {
    process.stdout.write(`fake-ssh forward ${lp} -> ${rp}\n`);
  });
  servers.push(srv);
}

function bye() {
  for (const s of servers) { try { s.close(); } catch { /* 已关 */ } }
  process.exit(0);
}
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
process.on('SIGHUP', bye);