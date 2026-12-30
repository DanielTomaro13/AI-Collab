import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OWN_PORTS } from '../src/server/connections/safe-fetch.js';
import { ADDRESS_BUTTONS, KNOWN_AIS } from '../src/server/linked/known-ais.js';
import { isSureHome, isWhole, leadsHome, readAddress, refusesFor, samePlace } from '../src/server/linked/place.js';
import { checkedLookup } from '../src/server/security/private-address.js';

const card = (address: string): os.NetworkInterfaceInfo =>
  ({ address, family: net.isIPv6(address) ? 'IPv6' : 'IPv4', internal: false }) as os.NetworkInterfaceInfo;
/** This Mac has these addresses, and no others. */
const cards = (...addresses: string[]) =>
  vi.spyOn(os, 'networkInterfaces').mockReturnValue({ en0: addresses.map(card) } as ReturnType<typeof os.networkInterfaces>);
const resolvesTo = (...addresses: string[]) => {
  const all = addresses.map((address) => ({ address, family: net.isIP(address) }));
  vi.spyOn(dnsPromises, 'lookup').mockImplementation((async () => all) as unknown as typeof dnsPromises.lookup);
  vi.spyOn(dns, 'lookup').mockImplementation(((_name: string, _o: unknown, done: (e: null, all: dns.LookupAddress[]) => void) =>
    done(null, all)) as unknown as typeof dns.lookup);
};

afterEach(() => vi.restoreAllMocks());

describe('an address that the owner types', () => {
  const read = (typed: string) => {
    cards('192.168.1.5');
    const { address, place } = readAddress(typed);
    // What is stored is read again before every question.
    expect(readAddress(address).address).toBe(address);
    return [address, place];
  };

  it.each([
    ['127.0.0.1:11434', 'http://127.0.0.1:11434'],
    [' localhost:11434/ ', 'http://127.0.0.1:11434'],
    ['http://LOCALHOST:1234/v1/', 'http://127.0.0.1:1234/v1'],
    ['http://[::1]:8080/v1', 'http://127.0.0.1:8080/v1'],
    ['[::ffff:127.0.0.1]:8080', 'http://127.0.0.1:8080'],
    ['0.0.0.0:11434', 'http://127.0.0.1:11434'],
    ['127.1.2.3:9931/v1/chat/completions', 'http://127.0.0.1:9931/v1'],
    ['http://2130706433:9931', 'http://127.0.0.1:9931'],
    ['chat.localhost:3000/v1', 'http://127.0.0.1:3000/v1'],
    ['http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:11434'],
    ['http://127.0.0.1:11434/api/chat/', 'http://127.0.0.1:11434'],
    ['http://127.0.0.1:1234/v1/models?limit=3#top', 'http://127.0.0.1:1234/v1'],
  ])('on this Mac: %s', (typed, address) => {
    expect(read(typed)).toEqual([address, 'this-mac']);
  });

  it.each([
    ['192.168.1.20:11434', 'http://192.168.1.20:11434'],
    ['http://10.0.0.7:8000/v1/', 'http://10.0.0.7:8000/v1'],
    ['172.31.0.4', 'http://172.31.0.4'],
    ['100.101.102.103:11434', 'http://100.101.102.103:11434'],
    ['http://[fd7a:115c:a1e0::5]:11434', 'http://[fd7a:115c:a1e0::5]:11434'],
    ['[fd00::9]:80/v1', 'http://[fd00::9]/v1'],
    ['mini:11434', 'http://mini:11434'],
    ['Mini.local:8080/v1', 'http://mini.local:8080/v1'],
    ['https://box.lan/v1', 'https://box.lan/v1'],
    ['http://example.ts.net:11434', 'http://example.ts.net:11434'],
    ['coding.local/v1', 'http://coding.local/v1'],
    ['server.home.arpa', 'http://server.home.arpa'],
  ])('on another computer at home: %s', (typed, address) => {
    expect(read(typed)).toEqual([address, 'own-network']);
  });

  it.each([
    ['api.example.com/v1', 'https://api.example.com/v1'],
    ['https://api.example.com/v1/chat/completions/', 'https://api.example.com/v1'],
    ['https://api.example.com/v1/Models', 'https://api.example.com/v1'],
    ['https://API.example.com:8443/v1//', 'https://api.example.com:8443/v1'],
    ['93.184.216.34/v1', 'https://93.184.216.34/v1'],
    ['https://[2606:4700::1111]/v1', 'https://[2606:4700::1111]/v1'],
    ['https://172.32.0.1', 'https://172.32.0.1'],
    ['https://100.128.0.1', 'https://100.128.0.1'],
    ['notlocal.example', 'https://notlocal.example'],
    ['https://models.example.com/api/v1?key=abc', 'https://models.example.com/api/v1'],
  ])('at a company: %s', (typed, address) => {
    expect(read(typed)).toEqual([address, 'company']);
  });

  it.each([
    ['', /complete/],
    ['   ', /complete/],
    ['two words', /complete/],
    ['http://exa\nmple.com', /complete/],
    ['api.example.com\\v1', /complete/],
    ['javascript:alert(1)', /complete/],
    ['mini.local:port', /complete/],
    ['https://https://api.example.com', /complete/],
    [`https://api.example.com/${'a'.repeat(2_000)}`, /complete/],
    ['file:///etc/hosts', /begin with http/],
    ['ftp://mini.local', /begin with http/],
    ['https://me:secret@api.example.com', /login/],
    ['me@mini.local', /login/],
    ['https://api.example.com./v1', /dot/],
    ['localhost.:11434', /dot/],
    ['http://api.example.com/v1', /https/],
    ['http://93.184.216.34', /https/],
    ['https://localhost:8443', /http:/],
    ['192.168.1.5:11434', /this Mac. Use 127\.0\.0\.1/],
    ['http://[::ffff:192.168.1.5]:11434', /this Mac/],
    ['169.254.169.254', /may go to/],
    ['http://[fe80::1]:11434', /may go to/],
    ['http://198.18.0.1', /may go to/],
    ['http://224.0.0.1', /may go to/],
    ['http://0.1.2.3', /this Mac/],
    ['https://coding-intl.example.com/v1', /plan/],
    ['https://token-plan.example.com/v1', /plan/],
    ['https://api.example.com/api/coding/paas/v4', /plan/],
  ])('that the app does not take: %s', (typed, words) => {
    expect(() => read(typed)).toThrow(expect.objectContaining({ kind: 'refused', message: expect.stringMatching(words) }));
  });

  it('is no port of the app, and not this Mac by its name', () => {
    OWN_PORTS.add(8787);
    try {
      expect(() => read('localhost:8787')).toThrow(/AI-Collab itself/);
      expect(read('mini.local:8787')[1]).toBe('own-network');
    } finally {
      OWN_PORTS.delete(8787);
    }
    vi.spyOn(os, 'hostname').mockReturnValue('My-Mac');
    for (const mine of ['my-mac:11434', 'my-mac.local:11434']) expect(() => read(mine)).toThrow(/this Mac/);
  });

  it('of every ready choice leads where the choice says', () => {
    for (const { address, isHome } of KNOWN_AIS) {
      if (address) expect(readAddress(address)).toMatchObject({ address, place: isHome ? 'this-mac' : 'company' });
    }
    for (const { address } of ADDRESS_BUTTONS) expect(readAddress(address)).toMatchObject({ address, place: 'company' });
  });

  it('is the same place with another port on this Mac, and with another path elsewhere', () => {
    const same = (a: string, b: string) => samePlace(readAddress(a), readAddress(b));
    expect(same('127.0.0.1:1234/v1', '127.0.0.1:8080')).toBe(true);
    expect(same('https://api.example.com/v1', 'https://api.example.com/v2')).toBe(true);
    expect(same('mini.local:8080', 'mini.local:8080/v1')).toBe(true);
    expect(same('mini.local:8080', 'mini.local:8081')).toBe(false);
    expect(same('https://api.example.com/v1', 'https://api.example.com:444/v1')).toBe(false);
    expect(same('https://api.example.com', 'https://other.example.com')).toBe(false);
    expect(same('127.0.0.1:8080', 'mini.local:8080')).toBe(false);
  });
});

describe('a name of the internet', () => {
  it('is at home only when all its addresses are', async () => {
    cards('192.168.1.5');
    const leads = (...addresses: string[]) => {
      resolvesTo(...addresses);
      return leadsHome('models.example.com');
    };
    expect(await leads('192.168.1.20')).toBe(true);
    expect(await leads('192.168.1.20', 'fd00::20')).toBe(true);
    expect(await leads('192.168.1.20', '93.184.216.34')).toBe(false);
    // Written so by a network that has no old addresses: a company all the same.
    expect(await leads('64:ff9b::5db8:d822')).toBe(false);
    expect(await leads()).toBe(false);
    await expect(leads('127.0.0.1')).rejects.toThrow(/this Mac itself/);
    await expect(leads('192.168.1.5')).rejects.toThrow(/this Mac itself/);
  });

  it('that is not there is nobody at home', async () => {
    vi.spyOn(dnsPromises, 'lookup').mockRejectedValue(new Error('ENOTFOUND'));
    expect(await leadsHome('models.example.com')).toBe(false);
  });
});

describe('what a connection may lead to', () => {
  const HOME = '192.168.1.20';
  const TAILSCALE = '100.101.102.103';
  const PUBLIC = '93.184.216.34';
  const EVERYWHERE = ['127.0.0.1', '::1', '192.168.1.5', HOME, 'fd00::20', TAILSCALE, 'fd7a:115c:a1e0::7', '169.254.1.1', PUBLIC, '64:ff9b::5db8:d822', '64:ff9b::c0a8:114'];
  const allowed = (permit: Parameters<typeof refusesFor>[0], ...mine: string[]) => {
    cards('192.168.1.5', ...mine);
    const refuses = refusesFor(permit);
    return EVERYWHERE.filter((address) => !refuses(address));
  };

  it('on this Mac is one address', () => {
    expect(allowed({ address: 'http://127.0.0.1:11434', place: 'this-mac' })).toEqual(['127.0.0.1']);
    expect(allowed({ address: 'http://127.0.0.1:4000/v1', place: 'company', key: 'key-of-a-gateway' })).toEqual(['127.0.0.1']);
  });

  it('at home is another computer there, also behind a name of the internet that led home', () => {
    const home = [HOME, 'fd00::20', TAILSCALE, 'fd7a:115c:a1e0::7'];
    expect(allowed({ address: 'http://mini.local:11434', place: 'own-network' })).toEqual(home);
    expect(allowed({ address: 'http://mini.local:4000', place: 'company' })).toEqual(home);
    expect(allowed({ address: 'https://models.example.com', place: 'own-network', key: 'key-at-home' })).toEqual(home);
  });

  it('with a key and without a certificate is only Tailscale, while this Mac is in it', () => {
    const permit = { address: 'http://mini.local:11434', place: 'own-network', key: 'key-at-home' } as const;
    expect(allowed(permit)).toEqual([]);
    expect(allowed(permit, '100.64.0.9')).toEqual([TAILSCALE, 'fd7a:115c:a1e0::7']);
    // Such a name or number means the owner's computer only there.
    for (const address of ['http://example.ts.net:11434', `http://${TAILSCALE}:11434`]) {
      expect(allowed({ address, place: 'own-network' })).toEqual([]);
      expect(allowed({ address, place: 'own-network' }, 'fd7a:115c:a1e0::9')).toEqual([TAILSCALE, 'fd7a:115c:a1e0::7']);
    }
  });

  it('at a company is the public internet, also where the network writes it in another way', () => {
    expect(allowed({ address: 'https://api.example.com/v1', place: 'company', key: 'key-of-a-company' })).toEqual([PUBLIC, '64:ff9b::5db8:d822']);
  });

  it('picks the allowed ones of a name, and nothing when there is none', async () => {
    const pick = (addresses: string[]) => {
      resolvesTo(...addresses);
      return new Promise((resolve) =>
        checkedLookup((address) => address !== HOME, true)('mini.local', { all: true }, (error, all) =>
          resolve(error ? error.code : (all as dns.LookupAddress[]).map(({ address }) => address)),
        ),
      );
    };
    expect(await pick(['fe80::1', HOME, PUBLIC])).toEqual([HOME]);
    expect(await pick(['fe80::1', PUBLIC])).toBe('EACCES');
    expect(await pick([])).toBe('ENOTFOUND');
  });
});

describe('address and place of a permit', () => {
  it('go together, or nothing is sent', () => {
    cards('192.168.1.5');
    const whole = (address: string, place: Parameters<typeof isWhole>[0]['place']) => isWhole({ address, place });
    expect(whole('http://127.0.0.1:11434', 'this-mac')).toBe(true);
    expect(whole('http://127.0.0.1:4000/v1', 'company')).toBe(true);
    expect(whole('http://mini.local:4000/v1', 'company')).toBe(true);
    expect(whole('https://models.example.com', 'own-network')).toBe(true);
    for (const [address, place] of [
      ['https://api.example.com', 'this-mac'],
      ['https://93.184.216.34', 'own-network'],
      ['http://mini.local:11434', 'this-mac'],
      ['http://127.0.0.1:11434', 'own-network'],
      ['http://api.example.com', 'company'],
      ['http://localhost:11434', 'this-mac'],
      ['http://127.0.0.1:11434/', 'this-mac'],
      ['http://192.168.1.5:11434', 'own-network'],
      ['nothing', 'company'],
    ] as const) {
      expect(whole(address, place), `${address} as ${place}`).toBe(false);
    }
  });

  it('say whether the same address can be somebody else in another network', () => {
    const sure = ['http://127.0.0.1:11434', 'http://example.ts.net:11434', 'http://100.101.102.103', 'http://[fd7a:115c:a1e0::7]', 'https://box.lan', 'https://api.example.com'];
    const unsure = ['http://mini.local:11434', 'http://192.168.1.20', 'http://mini', ''];
    expect(sure.map(isSureHome)).toEqual(sure.map(() => true));
    expect(unsure.map(isSureHome)).toEqual(unsure.map(() => false));
  });
});
