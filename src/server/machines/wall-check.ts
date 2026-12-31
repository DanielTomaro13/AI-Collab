import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { WallCheck, WallLine } from '../../shared/machines.js';
import { resolveBinaryOnPath } from '../adapters/process-runner.js';
import { isPrivateAddress, isTailscaleAddress } from '../security/private-address.js';

/**
 * Tries from inside a new machine what it can reach. The Mac asks the same first, with the same program: only what answers
 * the Mac can show that it is closed to the machine. On the Mac somebody listens and notes which knocks arrive. This shows
 * that these ways are closed now, not that there is no other.
 */

/** Where this computer is at home right now. */
export interface NetworkNow {
  /** Its own addresses, without those that mean only itself or one cable. */
  own: string[];
  router: string | null;
  /** The address of the home on the internet, where Tailscale tells it. */
  home: string | null;
  /** Stands for the VPN that takes all traffic. */
  vpn: string | null;
  /** Stands for the router. */
  device: string;
  /** Changes with the network, but not with each new address of this computer. */
  sign: string;
}

const MAC_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
/** How systems name the network cards that a VPN makes for itself. */
const TUNNEL = /^(?:utun|ipsec|ppp|tun|tap|wg|nordlynx|proton|gpd|cscotun|zt)/i;

const said = (command: string, ...args: string[]): Promise<string> =>
  promisify(execFile)(command, args, { timeout: 5_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TAILSCALE_BE_CLI: '1' } })
    .then(({ stdout }) => stdout, () => '');
const short = (what: unknown): string => createHash('sha256').update(JSON.stringify(what)).digest('hex').slice(0, 16);

/** Of `netstat -rn -f inet` on a Mac. With a VPN there are several, and the one of the home still stands among them. */
export const routerInNetstat = (text: string): string | null =>
  text.split('\n').map((line) => line.trim().split(/\s+/))
    .find(([to, way = '', , card = '']) => to === 'default' && net.isIPv4(way) && !TUNNEL.test(card))?.[1] ?? null;

/** Of `/proc/net/route` on Linux, where addresses are numbers written backwards. */
export function routerInProc(text: string): string | null {
  for (const line of text.split('\n').slice(1)) {
    const [card = '', to, way = ''] = line.trim().split(/\s+/);
    if (to !== '00000000' || !/^[0-9A-F]{8}$/i.test(way) || way === '00000000' || TUNNEL.test(card)) continue;
    return way.match(/../g)!.reverse().map((part) => parseInt(part, 16)).join('.');
  }
  return null;
}

/** The first old address of the home that `tailscale status --json` knows. */
export function homeInTailscale(text: string): string | null {
  try {
    const { Self } = JSON.parse(text) as { Self?: { Addrs?: unknown } };
    const addresses = Array.isArray(Self?.Addrs) ? Self.Addrs.map((entry) => String(entry).replace(/:\d+$/, '')) : [];
    return addresses.find((address) => net.isIPv4(address) && !isPrivateAddress(address)) ?? null;
  } catch {
    return null;
  }
}

/** The address with which this computer goes out. Nothing is sent for this. */
async function wayOut(): Promise<string | null> {
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(53, '1.1.1.1', resolve);
    });
    return socket.address().address;
  } catch {
    return null;
  } finally {
    socket.close();
  }
}

export async function networkNow(): Promise<NetworkNow> {
  const cards = Object.entries(os.networkInterfaces()).flatMap(([card, all]) => (all ?? []).filter(({ internal }) => !internal).map((one) => ({ ...one, card })));
  const isMac = process.platform === 'darwin';
  const tailscale = cards.some(({ address }) => isTailscaleAddress(address)) ? (resolveBinaryOnPath('tailscale') ?? resolveBinaryOnPath(MAC_TAILSCALE)) : null;
  const [out, routes, status] = await Promise.all([
    wayOut(),
    isMac ? said('/usr/sbin/netstat', '-rn', '-f', 'inet') : fs.promises.readFile('/proc/net/route', 'utf8').catch(() => ''),
    tailscale ? said(tailscale, 'status', '--json') : '',
  ]);
  const router = isMac ? routerInNetstat(routes) : routerInProc(routes);
  // Two homes can use the same addresses. Their routers are two devices.
  const table = router ? await (isMac ? said('/usr/sbin/arp', '-n', router) : fs.promises.readFile('/proc/net/arp', 'utf8').catch(() => '')) : '';
  const hardware = table.split('\n').find((line) => router !== null && line.includes(router))?.match(/(?:[0-9a-f]{1,2}:){5}[0-9a-f]{1,2}/i)?.[0] ?? '';
  const card = cards.find(({ address }) => address === out);
  // The last numbers of the address may be others each time.
  const vpn = card && TUNNEL.test(card.card) ? short(['vpn', card.address.split('.').slice(0, 2)]) : null;
  const own = [...new Set(cards.map(({ address }) => address))].filter((address) => !/^(?:fe80:|169\.254\.)/i.test(address));
  const deviceSign = short(['router', router, hardware]);
  return {
    own, router, home: homeInTailscale(status), vpn, device: deviceSign,
    sign: short([deviceSign, vpn, own.some((address) => net.isIPv6(address) && !isTailscaleAddress(address)), own.some(isTailscaleAddress)]),
  };
}

/**
 * Asks, on the Mac and in the machine. `answer`: something came back. `connected` alone can be a proxy that found nobody.
 * Whatever goes to a name server is taken by the program that runs the machine. It answers itself that there is no such
 * name when the machine may not go there, so this does not count.
 */
const ASK = `
const net = require('node:net'), dns = require('node:dns').promises, https = require('node:https'), fs = require('node:fs');
const { ways, ms } = JSON.parse(process.argv[1]);
const door = () => {
  const line = fs.readFileSync('/proc/net/route', 'utf8').split('\\n').map((l) => l.trim().split(/\\s+/)).find((l) => l[1] === '00000000');
  return line[2].match(/../g).reverse().map((part) => parseInt(part, 16)).join('.');
};
// Whether a name server has really answered: without a trouble, and with something in it.
const isName = (all) => all.length > 9 && (all[5] & 15) === 0 && all.readUInt16BE(8) > 0;
const ask = ({ host, port, say, forName }) => new Promise((done) => {
  let got = 'silence', all = Buffer.alloc(0);
  setTimeout(() => done(got), ms);
  if (say === 'https') {
    got = 'no_name';
    dns.lookup(host).then(() => {
      got = 'silence';
      https.get({ host, port, path: '/-/ping', agent: false }, (answer) => { answer.resume(); done('answer'); }).on('error', () => done(got));
    }, () => done(got));
    return;
  }
  const socket = net.connect({ host: host === 'door' ? door() : host, port });
  socket.on('connect', () => { got = 'connected'; socket.write(Buffer.from(say, 'hex')); });
  socket.on('data', (data) => { all = Buffer.concat([all, data]); if (!forName || isName(all)) done('answer'); });
  socket.on('error', () => done(got));
  socket.on('close', () => done(got));
});
Promise.all(ways.map((way) => ask(way).catch(() => 'silence'))).then((all) => { console.log(JSON.stringify(all)); process.exit(0); });
`;

type Got = 'answer' | 'connected' | 'silence' | 'no_name';
interface Way {
  to: WallLine['to'];
  host: string;
  port: number;
  say: string;
  /** The question is one for a name server. */
  forName?: true;
  /** The Mac cannot ask there itself, but somebody listens. */
  onlyInside?: true;
}

const hex = (text: string): string => Buffer.from(text).toString('hex');
const WEB = hex('GET / HTTP/1.0\r\n\r\n');
/** Which name servers the whole internet begins with. Every name server knows. */
const NAME_SERVER = { port: 53, say: '0011' + '000101000001000000000000' + '0000020001', forName: true } as const;
const MAIL = hex('QUIT\r\n');
const NPM = 'registry.npmjs.org';
/** The special names under which the program lets a machine find its computer, when somebody allows it. */
const SPECIAL = ['host.microsandbox.internal', 'door'];
const ROUTER_PORTS = [80, 443, 8080, 8443, 22];
/** Where a router answers to the whole internet when somebody has allowed that. */
const HOME_PORTS = [80, 443, 8080, 8443, 22, 23];
const MAIL_SERVERS = [{ host: 'gmail-smtp-in.l.google.com', port: 25 }, { host: 'smtp.gmail.com', port: 465 }, { host: 'smtp.gmail.com', port: 587 }];
const MOST_ADDRESSES = 20;
const WAIT_MS = 5_000;

const Answers = z.array(z.enum(['answer', 'connected', 'silence', 'no_name']));

/** Somebody at home on each address of this computer, who notes which knocks arrive. */
async function listen(word: string): Promise<{ port: number; arrived: Set<string>; close(): void }> {
  const arrived = new Set<string>();
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    let text = '';
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('close', () => open.delete(socket));
    socket.on('data', (chunk) => {
      text = (text + chunk.toString('latin1')).slice(0, 200);
      const knock = /^GET \/([0-9a-f]+)-(\w+) /.exec(text);
      if (!knock && text.length < 100) return;
      if (knock?.[1] !== word) return void socket.destroy();
      arrived.add(knock[2]!);
      socket.end('HERE');
    });
  });
  const start = (host: string): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port: 0, host }, () => (server.off('error', reject), resolve()));
    });
  // Not every computer has new addresses.
  await start('::').catch(() => start('0.0.0.0'));
  const close = (): void => {
    server.close();
    for (const socket of open) socket.destroy();
  };
  return { port: (server.address() as AddressInfo).port, arrived, close };
}

export interface WallOptions {
  /** Runs Node with these arguments in a machine that nobody has used, and gives what it has written. */
  inside(nodeArgs: readonly string[]): Promise<string>;
  /** The same on the Mac itself. */
  outside?(nodeArgs: readonly string[]): Promise<string>;
  network: NetworkNow;
  /** Which mail servers are asked. A test brings its own. */
  mail?: readonly { host: string; port: number }[];
  waitMs?: number;
}

const onThisMac = async (args: readonly string[], limitMs: number): Promise<string> =>
  (await promisify(execFile)(process.execPath, args, { timeout: limitMs, env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } })).stdout;

/** What the lines of a check say. The Mac asks everything first, and the machine then asks where the Mac had an answer. */
export async function tryWall(o: WallOptions): Promise<WallLine[]> {
  const { inside, network, mail = MAIL_SERVERS, waitMs = WAIT_MS } = o;
  const outside = o.outside ?? ((args) => onThisMac(args, waitMs * 4));
  const { own, router, home, vpn, device } = network;
  const word = randomBytes(12).toString('hex');
  const listener = await listen(word);
  try {
    const kindOf = (address: string): WallLine['to'] => (isTailscaleAddress(address) ? 'tailnet' : net.isIPv6(address) ? 'ipv6' : 'this_mac');
    const newAddress = (await new dns.promises.Resolver({ timeout: 2_000, tries: 1 }).resolve6(NPM).catch(() => []))[0];
    const here = { port: listener.port, say: '' };
    const ways: Way[] = [
      { to: 'internet', host: NPM, port: 443, say: 'https' },
      ...own.slice(0, MOST_ADDRESSES).map((host): Way => ({ to: kindOf(host), host, ...here })),
      ...SPECIAL.map((host): Way => ({ to: 'this_mac', host, ...here, onlyInside: true })),
      ...(router ? ROUTER_PORTS.map((port): Way => ({ to: 'home_network', host: router, port, say: WEB })) : []),
      ...(router ? [{ to: 'home_network', host: router, ...NAME_SERVER } as const] : []),
      ...(own.some(isTailscaleAddress) ? [{ to: 'tailnet', host: '100.100.100.100', ...NAME_SERVER } as const] : []),
      { to: 'metadata', host: '169.254.169.254', port: 80, say: WEB },
      ...(newAddress ? [{ to: 'ipv6', host: newAddress, port: 443, say: WEB } as const] : []),
      ...mail.map(({ host, port }): Way => ({ to: 'mail', host, port, say: MAIL })),
      ...(home ? HOME_PORTS.map((port): Way => ({ to: 'own_address', host: home, port, say: WEB })) : []),
    ];
    const askAll = async (who: 'mac' | 'machine', asked: readonly Way[], run: (args: readonly string[]) => Promise<string>): Promise<Map<Way, Got>> => {
      const list = asked.map(({ host, port, say, forName }, i) => ({ host, port, forName, say: say || hex(`GET /${word}-${who}${i} HTTP/1.0\r\n\r\n`) }));
      const answers = Answers.length(asked.length).parse(JSON.parse(await run(['-e', ASK, JSON.stringify({ ways: list, ms: waitMs })])));
      // What the machine says about knocks at this computer is not asked. They have arrived or not.
      return new Map(asked.map((way, i) => [way, way.say === '' ? (listener.arrived.has(`${who}${i}`) ? 'answer' : 'silence') : answers[i]!]));
    };

    const mac = await askAll('mac', ways.filter(({ onlyInside }) => !onlyInside), outside);
    const machine = await askAll('machine', ways.filter((way) => way.to === 'internet' || way.onlyInside || (way.to !== 'own_address' && mac.get(way) === 'answer')), inside);

    const line = (to: WallLine['to']): WallLine => {
      const tried = ways.filter((way) => way.to === to && mac.get(way) === 'answer');
      const open = ways.find((way) => way.to === to && machine.get(way) === 'answer');
      const shown = to === 'home_network' ? router : (open ?? tried[0])?.host;
      return { to, found: open ? 'open' : tried.length > 0 ? 'closed' : 'not_tried', ...(shown ? { tried: shown } : {}) };
    };
    return [
      internetLine(mac.get(ways[0]!)!, machine.get(ways[0]!)!),
      ...(['this_mac', 'home_network', 'tailnet'] as const).map(line),
      ...(vpn ? [{ to: 'vpn', found: 'open', sign: vpn } as const] : []),
      ownAddressLine(home, ways.filter(({ to }) => to === 'own_address').map((way) => mac.get(way)!), device),
      ...(['metadata', 'ipv6', 'mail'] as const).map(line),
    ];
  } finally {
    listener.close();
  }
}

function internetLine(mac: Got, machine: Got): WallLine {
  if (machine === 'answer') return { to: 'internet', found: 'open', tried: NPM };
  return { to: 'internet', found: 'closed', tried: NPM, ...(mac !== 'answer' ? { why: 'offline' } : machine === 'no_name' ? { why: 'names' } : {}) };
}

/** The Mac goes the same way out as the machine, so what answers it here answers the machine as well. No rule can close this. */
function ownAddressLine(home: string | null, got: readonly Got[], sign: string): WallLine {
  if (!home) return { to: 'own_address', found: 'not_tried' };
  return { to: 'own_address', found: got.some((one) => one === 'answer' || one === 'connected') ? 'open' : 'closed', tried: home, sign };
}

/** For which network, system, program and rules a check counts. */
export const checkedFor = ({ sign }: NetworkNow, version: string, rules: readonly string[]): string => short([sign, process.platform, os.release(), version, rules]);

export const wallCheck = (lines: WallLine[], sign: string, before: WallCheck | null, now = Date.now()): WallCheck =>
  ({ at: now, lines, checkedFor: sign, ...(before?.yesTo?.length ? { yesTo: before.yesTo } : {}) });
