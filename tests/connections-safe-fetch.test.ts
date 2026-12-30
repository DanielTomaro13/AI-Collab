import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAddress, isUnproven, MAC_PAGE_PORT, OWN_PORTS, readText, safeFetch } from '../src/server/connections/safe-fetch.js';
import { checkedLookup, isPrivateAddress } from '../src/server/security/private-address.js';

const signal = new AbortController().signal;

let server: http.Server;
let origin: string;
let seen: http.IncomingMessage[];
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeEach(async () => {
  seen = [];
  answer = (_req, res) => void res.end('hello');
  server = http.createServer((req, res) => {
    seen.push(req);
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
});

const resolvesTo = (...addresses: string[]) =>
  vi.spyOn(dns, 'lookup').mockImplementation(((_name: string, _o: unknown, done: (e: null, all: dns.LookupAddress[]) => void) =>
    done(null, addresses.map((address) => ({ address, family: net.isIP(address) })))) as unknown as typeof dns.lookup);

describe('addresses that the app does not go to', () => {
  it.each([
    'http://example.com/mcp',
    'https://user:pass@example.com/mcp',
    'https://127.0.0.1/mcp',
    'https://2130706433/mcp',
    'https://0x7f.1/mcp',
    'https://[::1]/mcp',
    'https://[::ffff:127.0.0.1]/mcp',
    'https://[fd00::1]/mcp',
    'https://10.0.0.7/mcp',
    'https://100.100.1.1/mcp',
    'https://169.254.169.254/latest',
    'https://localhost/mcp',
    'https://localhost./mcp',
    'https://example.com./mcp',
    'https://notes.local/mcp',
    'https://router/mcp',
    'file:///etc/hosts',
    'javascript:alert(1)',
    'notes',
  ])('%s', (address) => {
    expect(() => checkAddress(address)).toThrow(expect.objectContaining({ kind: 'refused' }));
  });

  it('takes public ones, and at home only the one that the owner allowed', () => {
    expect(checkAddress('https://mcp.example.com/mcp').href).toBe('https://mcp.example.com/mcp');
    const home = 'http://192.168.1.20:8123';
    expect(checkAddress(`${home}/api/mcp`, home).port).toBe('8123');
    for (const other of ['http://192.168.1.20:8124/', 'http://192.168.1.21:8123/', 'https://192.168.1.20:8123/', 'http://example.com/']) {
      expect(() => checkAddress(other, home)).toThrow();
    }
  });

  it('refuses a public name that leads to a private address, also when only one of its addresses is private', async () => {
    const lookup = resolvesTo('93.184.216.34', '127.0.0.1');
    await expect(safeFetch('https://service.example/mcp', { signal })).rejects.toMatchObject({ kind: 'refused' });
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe('the lookup of a name', () => {
  it('happens once, and the socket goes to the address that was checked', async () => {
    const lookup = resolvesTo('127.0.0.1');
    const home = origin.replace('127.0.0.1', 'notes.home.arpa');
    expect(await readText(await safeFetch(`${home}/a`, { signal, home }))).toBe('hello');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(seen[0]!.headers.host).toBe(new URL(home).host);
  });

  it('hands over all addresses or the first, as asked, and nothing when one is refused', async () => {
    resolvesTo('93.184.216.34', '1.1.1.1');
    const ask = (refused: (address: string) => boolean, o: dns.LookupOptions) =>
      new Promise((resolve) => checkedLookup(refused)('a.example', o, (error, address) => resolve(error ? error.code : address)));
    expect(await ask(isPrivateAddress, {})).toBe('93.184.216.34');
    expect(await ask(isPrivateAddress, { all: true })).toEqual([{ address: '93.184.216.34', family: 4 }, { address: '1.1.1.1', family: 4 }]);
    expect(await ask((address) => address === '1.1.1.1', { all: true })).toBe('EACCES');
    vi.restoreAllMocks();
    resolvesTo();
    expect(await ask(isPrivateAddress, {})).toBe('ENOTFOUND');
  });
});

describe('the ports of the app itself', () => {
  it('stay closed at home, by every name of this Mac', async () => {
    const port = Number(new URL(origin).port);
    OWN_PORTS.add(port);
    try {
      const lanAddress = Object.values(os.networkInterfaces()).flat().find((card) => card?.family === 'IPv4' && !card.internal)?.address;
      for (const host of ['127.0.0.1', '127.1.2.3', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', ...(lanAddress ? [lanAddress] : [])]) {
        const home = `http://${host}:${port}`;
        expect(() => checkAddress(`${home}/mcp`, home), host).toThrow(expect.objectContaining({ kind: 'refused' }));
      }
      resolvesTo('127.0.0.1');
      const home = `http://notes.lan:${port}`;
      await expect(safeFetch(`${home}/mcp`, { signal, home })).rejects.toMatchObject({ kind: 'refused' });
      expect(checkAddress(`http://192.0.2.7:${port}/`, `http://192.0.2.7:${port}`).port).toBe(String(port));
      expect(seen).toHaveLength(0);
    } finally {
      OWN_PORTS.delete(port);
    }
    expect(OWN_PORTS.has(MAC_PAGE_PORT)).toBe(true);
  });
});

describe('being sent on', () => {
  const sendOn = (status: number, location: string) => {
    answer = (req, res) => {
      if (req.url === '/new') return void res.end('new');
      res.writeHead(status, { location });
      res.end();
    };
  };

  it('is followed within the same service, and takes the request along', async () => {
    sendOn(307, '/new');
    const response = await safeFetch(`${origin}/old`, { signal, home: origin, method: 'POST', body: 'x', headers: { authorization: 'Bearer k' } });
    expect(await readText(response)).toBe('new');
    expect(seen.map((req) => [req.method, req.url, req.headers.authorization])).toEqual([['POST', '/old', 'Bearer k'], ['POST', '/new', 'Bearer k']]);
    sendOn(302, '/new');
    expect(await readText(await safeFetch(`${origin}/old`, { signal, home: origin }))).toBe('new');
  });

  it('is not followed to another address, nor for ever, nor when the request would be another one', async () => {
    for (const elsewhere of ['http://127.0.0.1:1/', 'https://example.com/', 'http://localhost/', 'file:///etc/hosts', 'http://[bad']) {
      sendOn(307, elsewhere);
      await expect(safeFetch(`${origin}/old`, { signal, home: origin }), elsewhere).rejects.toMatchObject({ kind: 'refused' });
    }
    sendOn(303, '/new');
    await expect(safeFetch(`${origin}/old`, { signal, home: origin, method: 'POST', body: 'x' })).rejects.toMatchObject({ kind: 'lost' });
    sendOn(302, '/old');
    seen = [];
    await expect(safeFetch(`${origin}/old`, { signal, home: origin })).rejects.toMatchObject({ kind: 'refused' });
    expect(seen).toHaveLength(4);
  });
});

describe('whoever brings rules of his own', () => {
  const refuses = (address: string) => address !== '127.0.0.1';

  it('goes over http, and only where they allow it, also when no name is looked up', async () => {
    expect(await readText(await safeFetch(origin, { signal, refuses }))).toBe('hello');
    const port = new URL(origin).port;
    for (const other of [`http://127.0.0.2:${port}`, `http://[::1]:${port}`, `https://192.0.2.7:${port}`]) {
      await expect(safeFetch(other, { signal, refuses }), other).rejects.toMatchObject({ kind: 'refused' });
    }
    OWN_PORTS.add(Number(port));
    await expect(safeFetch(origin, { signal, refuses })).rejects.toMatchObject({ kind: 'refused' });
    OWN_PORTS.delete(Number(port));
    expect(seen).toHaveLength(1);
  });

  it('can pick among the addresses of a name', async () => {
    resolvesTo('192.0.2.7', '127.0.0.1');
    const named = origin.replace('127.0.0.1', 'mini.local');
    await expect(safeFetch(named, { signal, refuses })).rejects.toMatchObject({ kind: 'refused' });
    expect(await readText(await safeFetch(named, { signal, refuses, picks: true }))).toBe('hello');
  });

  it('can forbid being sent on at all', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      answer = (_req, res) => void res.writeHead(status, { location: '/new' }).end();
      const sent = safeFetch(`${origin}/old`, { signal, refuses, redirects: 0, method: 'POST', body: 'x' });
      await expect(sent, String(status)).rejects.toMatchObject({ kind: 'refused' });
    }
    expect(seen.map(({ url }) => url)).toEqual(Array(5).fill('/old'));
  });

  it('can wait less for the connection, and learns when a server did not prove its name', async () => {
    const quiet = net.createServer(() => {});
    await new Promise<void>((resolve) => quiet.listen(0, '127.0.0.1', resolve));
    const address = `https://127.0.0.1:${(quiet.address() as AddressInfo).port}`;
    const late = await safeFetch(address, { signal, refuses, connectMs: 50 }).catch((error: unknown) => error);
    expect(late).toMatchObject({ kind: 'away' });
    expect(isUnproven(late)).toBe(false);
    quiet.close();
    vi.spyOn(https, 'request').mockImplementation((() => {
      const request = Object.assign(new EventEmitter(), { end: () => {}, destroy: () => {} });
      const error = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
      setImmediate(() => request.emit('error', error));
      return request;
    }) as unknown as typeof https.request);
    const wrong = await safeFetch('https://127.0.0.1:1/', { signal, refuses }).catch((error: unknown) => error);
    expect(isUnproven(wrong)).toBe(true);
    expect(wrong).toMatchObject({ message: 'The service could not prove that the address is its own.' });
    expect(late).toMatchObject({ message: 'The service could not be reached.' });
  });
});

describe('reading an answer', () => {
  it('stops at the limit and when the connection ends in the middle', async () => {
    answer = (_req, res) => void res.end('x'.repeat(2_000));
    await expect(readText(await safeFetch(origin, { signal, home: origin }), 1_000)).rejects.toMatchObject({ kind: 'lost' });
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('half', () => res.destroy());
    };
    await expect(readText(await safeFetch(origin, { signal, home: origin }))).rejects.toMatchObject({ kind: 'lost' });
  });

  it('gives up after half a minute when the connection does not come about', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation((() => {}) as unknown as typeof dns.lookup);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(safeFetch('https://service.example/mcp', { signal })).rejects.toMatchObject({ kind: 'away' });
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
  });

  it('ends when the other side wants to speak something else than http', async () => {
    const other = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: other\r\nConnection: Upgrade\r\n\r\n'));
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const home = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    await expect(safeFetch(home, { signal, home })).rejects.toMatchObject({ kind: 'away' });
    other.close();
  });

  it('sends nothing when nobody could take note of it, for example with a full disk', async () => {
    const onSent = (): never => {
      throw new Error('ENOSPC');
    };
    await expect(safeFetch(origin, { signal, home: origin, method: 'POST', body: 'x', onSent })).rejects.toMatchObject({ kind: 'refused' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen).toEqual([]);
  });

  it('tells when the request may have been read, and stops with its signal', async () => {
    const onSent = vi.fn();
    await safeFetch(origin, { signal, home: origin, onSent });
    expect(onSent).toHaveBeenCalledTimes(1);
    answer = () => {};
    await expect(safeFetch(origin, { signal: AbortSignal.timeout(30), home: origin })).rejects.toMatchObject({ kind: 'away' });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    onSent.mockClear();
    await expect(safeFetch(origin, { signal, home: origin, onSent })).rejects.toMatchObject({ kind: 'away' });
    expect(onSent).not.toHaveBeenCalled();
  });
});
