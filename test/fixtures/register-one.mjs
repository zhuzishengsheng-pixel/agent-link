import { registerAgent } from '#core/registry.mjs';

const name = process.argv[2];
const r = registerAgent({ name, kind: 'test', displayName: `T-${name}` });
if (!r.ok) {
  process.stderr.write(JSON.stringify(r) + '\n');
  process.exit(1);
}
process.stdout.write(`${process.pid}\n`);