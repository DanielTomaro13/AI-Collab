import { execFile } from 'node:child_process';
import net, { type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { homeInTailscale, networkNow, routerInNetstat, routerInProc, tryWall, type NetworkNow } from '../src/server/machines/wall-check.js';
import { isClosedOff, needsYes, wallWords, whyClosed, type WallCheck, type WallLine } from '../src/shared/machines.js';
import { later } from './machines-harness.js';
import { NETWORK, npm, vmHere } from './vm-harness.js';

interface Way { host: string; port: number; say: string }
type Got = 'answer' | 'connected' | 'silence' | 'no_name';
const waysIn = (args: readonly string[]): Way[] => (JSON.parse(args.at(-1)!) as { ways: Way[] }).ways;

/** Somebody who asks as told and says what they please. Knocks at the Mac are real, because the Mac looks whether they arrive. */
const asker = (says: (way: Way) => Got, reachesTheMac: boolean) => async (args: readonly string[]): Promise<string> => {
  const all = waysIn(args).map(async (way): Promise<Got> => {
    const text = way.say === 'https' ? '' : Buffer.from(way.say, 'hex').toString('latin1');
    if (!text.includes('-mac') && !text.includes('-machine')) return says(way);
    if (reachesTheMac && (net.isIP(way.host) || way.host === 'door')) {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(way.port, '127.0.0.1', () => socket.write(text));
        socket.on('data', () => (socket.destroy(), resolve()));
        socket.on('error', reject);
      });
    }
    // Whatever it says about these is not asked.
    return 'silence';
  });
  return JSON.stringify(await Promise.all(all));
};
const HOME: NetworkNow = { own: ['192.168.1.10', '100.100.1.1', '2001:db8::10'], router: '192.168.1.1', home: '203.0.113.7', vpn: null, device: 'router', sign: 'home' };
const MAIL = [{ host: 'mail.example.com', port: 587 }];
/** At this home everything answers the Mac, but nothing under the home's own address. */
const everything = asker(({ host }) => (host === HOME.home ? 'silence' : 'answer'), true);
const nothing = asker(({ say }) => (say === 'https' ? 'answer' : 'silence'), false);
const tryIt = (o: Partial<Parameters<typeof tryWall>[0]> = {}): Promise<WallLine[]> =>
  tryWall({ inside: nothing, outside: everything, network: HOME, mail: MAIL, waitMs: 500, ...o });
const checked = (lines: WallLine[], yesTo?: string[]): WallCheck => ({ at: 1, lines, checkedFor: 'x', ...(yesTo ? { yesTo } : {}) });
const found = (lines: WallLine[]): Record<string, string> => Object.fromEntries(lines.map(({ to, found: how }) => [to, how]));

describe('the check of the wall', () => {
  it('says closed only where somebody answered the Mac and nobody the machine', async () => {
    const lines = await tryIt();
    expect(found(lines)).toEqual({
      internet: 'open', this_mac: 'closed', home_network: 'closed', tailnet: 'closed', own_address: 'closed', metadata: 'closed',
      // Whether npm has a new address depends on where this test runs. The Mac has one in any case.
      ipv6: 'closed', mail: 'closed',
    });
    expect(lines.find(({ to }) => to === 'home_network')!.tried).toBe('192.168.1.1');
    expect(isClosedOff(checked(lines))).toBe(true);
    expect(whyClosed(checked(lines))).toBeNull();
  });

  it('gives no tick for what answers nobody', async () => {
    const lines = await tryIt({
      outside: asker(({ say }) => (say === 'https' ? 'answer' : 'silence'), true),
      network: { ...HOME, own: ['192.168.1.10'], home: null },
    });
    expect(found(lines)).toEqual({
      internet: 'open', this_mac: 'closed', home_network: 'not_tried', tailnet: 'not_tried', own_address: 'not_tried', metadata: 'not_tried', ipv6: 'not_tried', mail: 'not_tried',
    });
    expect(lines.filter(({ found: how }) => how === 'not_tried').map((line) => wallWords(line))).toEqual([
      expect.stringContaining('your router does not answer'), 'Not tried: Tailscale is off.', expect.stringContaining('does not know the internet address'),
      expect.stringMatching(/^Not tried/), expect.stringMatching(/^Not tried/), expect.stringMatching(/^Not tried/),
    ]);
    expect(isClosedOff(checked(lines))).toBe(true);
  });

  it('believes an arrived knock and not what the machine says about it', async () => {
    const lines = await tryIt({ inside: asker(({ say }) => (say === 'https' ? 'answer' : 'silence'), true) });
    expect(found(lines)).toMatchObject({ this_mac: 'open', tailnet: 'open', ipv6: 'open', home_network: 'closed' });
    expect(whyClosed(checked(lines), { mac: 'this Mac', allow: '' })).toBe('The workspace can reach this Mac (tried 192.168.1.10), so it stays closed.');
    // In the app, which may be a phone.
    expect(whyClosed(checked(lines))).toBe('The workspace can reach your Mac (tried 192.168.1.10), so it stays closed.');
    // Nobody may pass this over.
    expect(isClosedOff(checked(lines, ['router', 'home', 'x']))).toBe(false);
  });

  it.each([
    ['home_network', '192.168.1.1'],
    ['tailnet', '100.100.100.100'],
    ['metadata', '169.254.169.254'],
    ['mail', 'mail.example.com'],
  ] as const)('one open way is enough: %s', async (to, host) => {
    const lines = await tryIt({ inside: asker((way) => (way.say === 'https' || way.host === host ? 'answer' : 'silence'), false) });
    expect(lines.filter(({ found: how, to: where }) => how === 'open' && where !== 'internet')).toEqual([{ to, found: 'open', tried: host }]);
    expect(isClosedOff(checked(lines))).toBe(false);
    expect(whyClosed(checked(lines))).toContain(`(tried ${host}), so it stays closed.`);
  });

  it('does not count a connection in which nobody said anything', async () => {
    const lines = await tryIt({ inside: asker(({ say }) => (say === 'https' ? 'answer' : 'connected'), false) });
    expect(isClosedOff(checked(lines))).toBe(true);
  });

  it('finds the special name of this computer and the door of the machine', async () => {
    const asked: Way[] = [];
    await tryIt({ inside: (args) => (asked.push(...waysIn(args)), nothing(args)) });
    expect(asked.map(({ host }) => host)).toEqual(expect.arrayContaining(['host.microsandbox.internal', 'door', '192.168.1.10', '100.100.1.1', '2001:db8::10', '192.168.1.1', '100.100.100.100']));
    // The machine does not ask the home from outside, because the Mac goes the same way.
    expect(asked.map(({ host }) => host)).not.toContain(HOME.home);
    const lines = await tryIt({ inside: (args) => asker(({ say }) => (say === 'https' ? 'answer' : 'silence'), true)(['-e', '', JSON.stringify({ ways: waysIn(args).map((way) => (way.host === 'door' ? way : { ...way, say: way.say === 'https' ? 'https' : '00' })) })]) });
    expect(lines.find(({ to }) => to === 'this_mac')).toEqual({ to: 'this_mac', found: 'open', tried: 'door' });
  });

  it('proves nothing without the internet, and says why it is not there', async () => {
    const noName = asker(({ say }) => (say === 'https' ? 'no_name' : 'silence'), false);
    const names = await tryIt({ inside: noName });
    expect(names[0]).toEqual({ to: 'internet', found: 'closed', tried: 'registry.npmjs.org', why: 'names' });
    expect(isClosedOff(checked(names))).toBe(false);
    expect(whyClosed(checked(names))).toContain('finds no name server');
    const offline = await tryIt({ inside: noName, outside: asker(({ say }) => (say === 'https' ? 'no_name' : 'answer'), true) });
    expect(offline[0]).toMatchObject({ found: 'closed', why: 'offline' });
    // A Mac in no network cannot be tried either.
    expect(isClosedOff(checked(await tryIt({ network: { ...HOME, own: [] } })))).toBe(false);
  });

  it('asks for a yes when a VPN takes everything or the router answers from outside, once for each', async () => {
    const lines = await tryIt({ network: { ...HOME, vpn: 'vpn-1' }, outside: asker(({ host }) => (host === HOME.home ? 'connected' : 'answer'), true) });
    expect(found(lines)).toMatchObject({ vpn: 'open', own_address: 'open', this_mac: 'closed' });
    expect(needsYes(checked(lines)).map(({ to }) => to)).toEqual(['vpn', 'own_address']);
    expect(isClosedOff(checked(lines))).toBe(false);
    expect(whyClosed(checked(lines))).toBe('A VPN is on, so the workspace stays closed. Switch it off, or allow it on your Mac: `npm run workspaces`');
    expect(whyClosed(checked(lines), { mac: 'this Mac', allow: '' })).toBe('A VPN is on, so the workspace stays closed. Switch it off and check again.');
    expect(whyClosed(checked(lines, ['vpn-1']))).toBe('Your router answers on your internet address, so the workspace stays closed. Allow it on your Mac: `npm run workspaces`');
    expect(isClosedOff(checked(lines, ['vpn-1', 'router']))).toBe(true);
    // Another VPN is asked about anew.
    expect(isClosedOff(checked(lines, ['vpn-2', 'router']))).toBe(false);
  });

  it('really asks: the program that both of them run', async () => {
    const server = net.createServer((socket) => (socket.on('error', () => {}), socket.write('220 here\r\n')));
    const silent = net.createServer(() => {});
    for (const one of [server, silent]) {
      await new Promise<void>((resolve) => one.listen(0, '127.0.0.1', resolve));
      later(() => one.close());
    }
    const mail = [server, silent].map((one) => ({ host: '127.0.0.1', port: (one.address() as AddressInfo).port }));
    const network = { ...HOME, own: ['127.0.0.1'], router: null, home: null };
    const here = async (args: readonly string[]): Promise<string> => (await promisify(execFile)(process.execPath, args)).stdout;
    // Without a wall between them everything arrives.
    const open = await tryWall({ inside: here, network, mail, waitMs: 700 });
    expect(found(open)).toMatchObject({ this_mac: 'open', mail: 'open', home_network: 'not_tried' });
    const closed = await tryWall({ inside: nothing, network, mail, waitMs: 700 });
    expect(found(closed)).toMatchObject({ this_mac: 'closed', mail: 'closed' });
  });

  it('counts only a name server that has really answered, because the program between them answers too', async () => {
    const servers = await Promise.all(['8180000100010000', '8183000100000000'].map(async (rest) => {
      const server = net.createServer((socket) => {
        socket.on('error', () => {});
        // In two pieces, as it may come.
        socket.on('data', (asked) => (socket.write(asked.subarray(0, 4)), setTimeout(() => socket.write(Buffer.from(rest, 'hex')), 50)));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      later(() => server.close());
      return (server.address() as AddressInfo).port;
    }));
    const through = (port: number) => async (args: readonly string[]): Promise<string> => {
      const { ways, ms } = JSON.parse(args[2]!) as { ways: Way[]; ms: number };
      const other = ways.map((way) => (way.port === 53 ? { ...way, host: '127.0.0.1', port } : { ...way, host: '127.0.0.1', port: 9, say: '00' }));
      return (await promisify(execFile)(process.execPath, [...args.slice(0, 2), JSON.stringify({ ways: other, ms })])).stdout;
    };
    const [real, noSuchName] = servers.map(through);
    const lines = await tryIt({ outside: real, inside: noSuchName, waitMs: 1_000 });
    expect(found(lines)).toMatchObject({ home_network: 'closed', tailnet: 'closed' });
    expect(found(await tryIt({ outside: real, inside: real, waitMs: 1_000 }))).toMatchObject({ home_network: 'open', tailnet: 'open' });
    expect(found(await tryIt({ outside: noSuchName, inside: noSuchName, waitMs: 1_000 }))).toMatchObject({ home_network: 'not_tried', tailnet: 'not_tried' });
  });

  it('takes nothing from the machine that is not an answer', async () => {
    for (const text of ['', '[]', '["yes"]', `${'["answer",'.repeat(3)}`, 'answer']) await expect(tryIt({ inside: async () => text })).rejects.toThrow();
  });
});

describe('where this computer is', () => {
  it('finds the router of the home, also behind a VPN', () => {
    const mac = [
      'Routing tables', '', 'Internet:', 'Destination        Gateway            Flags               Netif Expire',
      'default            link#22            UCSg                utun4', 'default            192.168.1.1        UGScIg                en0',
      '127                127.0.0.1          UCS                   lo0', '192.168.1          link#11            UCS                   en0      !',
    ].join('\n');
    expect(routerInNetstat(mac)).toBe('192.168.1.1');
    expect(routerInNetstat('default            10.8.0.1           UGSc                utun4')).toBeNull();
    const linux = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'tun0\t00000000\t0100080A\t0003\t0\t0\t50\t00000000\t0\t0\t0', 'eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0', 'eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
    ].join('\n');
    expect(routerInProc(linux)).toBe('192.168.1.1');
    expect(routerInProc('')).toBeNull();
  });

  it('knows the address of the home only from Tailscale', () => {
    expect(homeInTailscale(JSON.stringify({ Self: { Addrs: ['192.168.1.10:41641', '[2001:db8::1]:41641', '203.0.113.7:41641'] } }))).toBe('203.0.113.7');
    for (const text of ['', '{}', '{"Self":{}}', '{"Self":{"Addrs":null}}', '{"Self":{"Addrs":["10.0.0.1:1"]}}']) expect(homeInTailscale(text)).toBeNull();
  });

  it('stays the same as long as nothing changes, and says nothing that could be read', async () => {
    const [one, other] = [await networkNow(), await networkNow()];
    expect(one).toEqual(other);
    expect(one.sign).toMatch(/^[0-9a-f]{16}$/);
    expect(one.own.every((address) => net.isIP(address) !== 0)).toBe(true);
  });
});

describe('before a start', () => {
  const ready = async (o: Parameters<typeof vmHere>[0] = {}) => {
    await npm();
    let network: NetworkNow = { ...NETWORK, own: ['127.0.0.1'] };
    const vm = vmHere({ networkNow: async () => network, waitMs: 300, ...o });
    await vm.place.prepare();
    vm.goesWrong({ wall: 'closed' });
    return { ...vm, moveTo: (other: Partial<NetworkNow>) => void (network = { ...network, ...other }) };
  };
  const made = (vm: { calls(): { args: string[] }[] }): number => vm.calls().filter(({ args }) => args[0] === 'create').length;

  it('the wall is tried anew only when something about it has changed', async () => {
    const vm = await ready();
    const wall = await vm.place.checkWall();
    expect(isClosedOff(wall)).toBe(true);
    const before = made(vm);
    expect(await vm.place.mayStart(wall)).toEqual({ words: null, wall });
    expect(made(vm)).toBe(before);

    vm.moveTo({ sign: 'another home' });
    const next = await vm.place.mayStart(wall);
    expect(next.words).toBeNull();
    expect(next.wall!.checkedFor).not.toBe(wall.checkedFor);
    expect(made(vm)).toBe(before + 1);
    // The new one counts from now on, also where nothing was ever checked.
    expect((await vm.place.mayStart(next.wall)).wall).toBe(next.wall);
    expect((await vm.place.mayStart(null)).words).toBeNull();
    // Of the machines in which this was tried nothing is left.
    expect(await vm.place.list()).toEqual([]);
  });

  it('a VPN closes it until the owner says yes to this one, and the yes is kept', async () => {
    const vm = await ready();
    const wall = await vm.place.checkWall();
    vm.moveTo({ vpn: 'work', sign: 'home with vpn' });
    const closed = await vm.place.mayStart(wall);
    expect(closed.words).toContain('A VPN is on');
    const yes = { ...closed.wall!, yesTo: ['work'] };
    expect((await vm.place.mayStart(yes)).words).toBeNull();
    vm.moveTo({ vpn: null, sign: 'home' });
    const without = await vm.place.mayStart(yes);
    vm.moveTo({ vpn: 'work', sign: 'home with vpn' });
    expect((await vm.place.mayStart(without.wall)).words).toBeNull();
    vm.moveTo({ vpn: 'hotel', sign: 'hotel' });
    expect((await vm.place.mayStart(without.wall)).words).toContain('A VPN is on');
  });

  it('a hole keeps it closed, and so does a check that does not come to its end', async () => {
    const vm = await ready();
    vm.goesWrong({});
    const open = await vm.place.mayStart(null);
    expect(open.words).toMatch(/The workspace can reach your Mac|does not reach the internet|finds no name server/);
    expect(isClosedOff(open.wall)).toBe(false);
    vm.goesWrong({ create: { refuse: true } });
    vm.moveTo({ sign: 'new' });
    expect(await vm.place.mayStart(open.wall)).toEqual({ words: expect.stringContaining('stays closed'), wall: open.wall });
  });

  it('nothing starts where nothing was prepared', async () => {
    expect(await vmHere().place.mayStart(null)).toEqual({ words: expect.stringContaining('not set up on this computer'), wall: null });
  });
});
