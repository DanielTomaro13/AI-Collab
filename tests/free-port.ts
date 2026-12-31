import { once } from 'node:events';
import net from 'node:net';

/**
 * A port of this computer that is free, for a program that is started later. It is below those that the system gives to
 * servers by itself (from 32768 on), so no other test can get it in between.
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const probe = net.createServer();
    const isFree = await new Promise<boolean>((resolve) => {
      probe.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!isFree) continue;
    probe.close();
    await once(probe, 'close');
    return port;
  }
}
