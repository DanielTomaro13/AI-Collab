import fs from 'node:fs';
import net from 'node:net';

/** Somebody at every door of the made-up home. Answers whatever is said, and writes down the words that come. */
const [knocks] = process.argv.slice(2);
const PORTS = [25, 53, 80, 443, 465, 587, 8787];
let open = 0;

/** The answer of a name server to whatever it was asked: somebody called HERE knows. */
function named(asked) {
  const answer = Buffer.concat([asked.subarray(2), Buffer.from('c00c0002000100000e10000604', 'hex'), Buffer.from('HERE\0')]);
  answer.writeUInt16BE(0x8180, 2);
  answer.writeUInt16BE(1, 6);
  return Buffer.concat([Buffer.from([answer.length >> 8, answer.length & 255]), answer]);
}
for (const port of PORTS) {
  net
    .createServer((socket) => {
      socket.on('error', () => {});
      socket.setTimeout(30_000, () => socket.destroy());
      socket.on('data', (data) => {
        const [word] = /knock-[\w-]+/.exec(data.toString('latin1')) ?? [];
        if (word) fs.appendFileSync(knocks, `${word}\n`);
        socket.write(port === 53 ? named(data) : 'HERE\r\n');
      });
    })
    .listen({ port, host: '::' }, () => {
      open += 1;
      if (open === PORTS.length) fs.appendFileSync(knocks, 'ready\n');
    });
}
