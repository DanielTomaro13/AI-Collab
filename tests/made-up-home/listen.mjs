import fs from 'node:fs';
import net from 'node:net';

/** Somebody at every door of the made-up home. Answers whatever is said, and writes down the words that come. */
const [knocks] = process.argv.slice(2);
const PORTS = [25, 53, 80, 443, 465, 587, 8787];
let open = 0;
for (const port of PORTS) {
  net
    .createServer((socket) => {
      socket.on('error', () => {});
      socket.setTimeout(30_000, () => socket.destroy());
      socket.on('data', (data) => {
        const [word] = /knock-[\w-]+/.exec(data.toString('latin1')) ?? [];
        if (word) fs.appendFileSync(knocks, `${word}\n`);
        socket.write('HERE\r\n');
      });
    })
    .listen({ port, host: '::' }, () => {
      open += 1;
      if (open === PORTS.length) fs.appendFileSync(knocks, 'ready\n');
    });
}
