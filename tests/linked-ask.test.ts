import dns from 'node:dns';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readText } from '../src/server/connections/safe-fetch.js';
import { askServer } from '../src/server/linked/ask.js';
import { readAddress } from '../src/server/linked/place.js';
import type { OpenLink } from '../src/server/linked/types.js';
import type { Place } from '../src/shared/linked.js';
import { linkedAi } from './linked-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

const KEY = 'example-key-123';
const { signal } = new AbortController();

let server: StandInChat;
beforeEach(async () => {
  server = await startStandInChat();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
});

/** What the page on the Mac writes for this address: a row and a file that agree. */
function linkTo(address: string, o: { key?: string; place?: Place } = {}): OpenLink {
  const read = readAddress(address);
  const place = o.place ?? read.place;
  return { ai: linkedAi({ address: read.address, place }), permit: { address: read.address, place, ...(o.key ? { key: o.key } : {}) } };
}
const resolvesTo = (...addresses: string[]) =>
  vi.spyOn(dns, 'lookup').mockImplementation(((_name: string, _o: unknown, done: (e: null, all: dns.LookupAddress[]) => void) =>
    done(null, addresses.map((address) => ({ address, family: net.isIP(address) })))) as unknown as typeof dns.lookup);

describe('a request to a linked AI', () => {
  it('goes behind its address or to the top of its server, with nothing in it that was not asked for', async () => {
    const link = linkTo(`${server.url}/v1`, { key: KEY });
    const onSent = vi.fn();
    const list = await askServer(link, '/models', { signal, onSent });
    expect([list.status, JSON.parse(await readText(list))]).toMatchObject([200, { object: 'list' }]);
    await readText(await askServer(link, '/api/version', { signal, fromTop: true }));
    const body = JSON.stringify({ model: 'small:8b', messages: [] });
    await readText(await askServer(linkTo(server.url), '/api/chat', { signal, method: 'POST', body }));
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(server.asked.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /v1/models', 'GET /api/version', 'POST /api/chat']);
    expect(server.asked.map(({ headers }) => headers.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`, undefined]);
    expect(Object.keys(server.asked[2]!.headers).sort()).toEqual(
      ['accept', 'accept-encoding', 'connection', 'content-length', 'content-type', 'host', 'user-agent'],
    );
    expect(server.asked[2]!.body).toEqual(JSON.parse(body));
  });

  it('never goes on to another address, and the key least of all', async () => {
    const other = await startStandInChat();
    server.habit = 'redirects';
    for (const sendsTo of [other.url, server.url]) {
      server.sendsTo = sendsTo;
      for (const method of ['GET', 'POST'] as const) {
        const sent = askServer(linkTo(server.url, { key: KEY }), '/api/chat', { signal, method, ...(method === 'POST' ? { body: '{}' } : {}) });
        await expect(sent).rejects.toMatchObject({ kind: 'refused' });
      }
    }
    expect(server.asked).toHaveLength(4);
    expect(other.asked).toEqual([]);
    await other.close();
  });

  it('does not leave when row and file differ, or when a path would lead elsewhere', async () => {
    const link = linkTo(server.url, { key: KEY });
    const other = linkTo('http://127.0.0.1:9/v1');
    for (const wrong of [
      { ...link, ai: other.ai },
      { ...link, permit: { ...link.permit, place: 'company' as const } },
      { ai: { ...link.ai, address: null }, permit: link.permit },
    ]) {
      await expect(askServer(wrong, '/api/version', { signal })).rejects.toMatchObject({ kind: 'refused' });
    }
    await expect(askServer(link, '@mini.local/', { signal })).rejects.toMatchObject({ kind: 'refused' });
    // Without a slash the rest of a path would belong to the name of the server.
    const company = linkTo('https://api.example.invalid', { key: KEY });
    for (const o of [{ signal }, { signal, fromTop: true as const }]) {
      await expect(askServer(company, '.other.invalid/v1', o)).rejects.toMatchObject({ kind: 'refused' });
    }
    expect(server.asked).toEqual([]);
  });

  it('does not follow a name that suddenly leads to another kind of place', async () => {
    const { port } = server;
    resolvesTo('127.0.0.1');
    const home = linkTo(`http://mini.local:${port}`);
    await expect(askServer(home, '/api/version', { signal })).rejects.toMatchObject({ kind: 'refused' });
    const company = linkTo(`https://api.example.com:${port}`, { key: KEY });
    await expect(askServer(company, '/models', { signal })).rejects.toMatchObject({ kind: 'refused' });
    resolvesTo('93.184.216.34');
    await expect(askServer(home, '/api/version', { signal })).rejects.toMatchObject({ kind: 'refused' });
    resolvesTo('192.168.77.20');
    const withKey = linkTo(`http://mini.local:${port}`, { key: KEY });
    await expect(askServer(withKey, '/api/version', { signal })).rejects.toMatchObject({ kind: 'refused' });
    expect(server.asked).toEqual([]);
  });

  it('says that nobody answered, and stops when it is told to', async () => {
    const onSent = vi.fn();
    server.pieceMs = 50;
    const stop = new AbortController();
    const body = JSON.stringify({ model: 'small:8b', messages: [{ role: 'user', content: 'Hello' }] });
    const answer = await askServer(linkTo(server.url), '/api/chat', { signal: stop.signal, method: 'POST', body, onSent });
    expect(onSent).toHaveBeenCalledTimes(1);
    stop.abort();
    await expect(readText(answer)).rejects.toMatchObject({ kind: 'lost' });
    await expect.poll(() => server.asked[0]!.wasStopped).toBe(true);
    const link = linkTo(server.url);
    await server.close();
    onSent.mockClear();
    await expect(askServer(link, '/api/version', { signal, onSent })).rejects.toMatchObject({ kind: 'away' });
    expect(onSent).not.toHaveBeenCalled();
  });
});
