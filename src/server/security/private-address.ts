import dns from 'node:dns';
import net from 'node:net';

/** Ends of names that only mean something in a home, on this computer or in a private network. */
export const PRIVATE_NAME_ENDINGS = [
  '.local',
  '.internal',
  '.localhost',
  '.home.arpa',
  '.ts.net',
  '.localdomain',
  '.lan',
] as const;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }

  const a = nums[0]!;
  const b = nums[1]!;

  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (RFC 2544 network benchmark / private interconnect)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / broadcast
  if (a >= 224) return true;

  return false;
}

function expandIpv6ToHextets(ip: string): number[] | null {
  let normalized = ip.toLowerCase();
  const zoneIdx = normalized.indexOf('%');
  if (zoneIdx !== -1) {
    normalized = normalized.slice(0, zoneIdx);
  }

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = normalized.split('::');
  if (sides.length > 2) return null;

  const leftParts = sides[0] ? sides[0].split(':').filter((p) => p.length > 0) : [];
  const rightParts = sides.length === 2 && sides[1] ? sides[1].split(':').filter((p) => p.length > 0) : [];

  const totalExplicit = leftParts.length + rightParts.length;
  if (sides.length === 1 && totalExplicit !== 8) return null;
  if (sides.length === 2 && totalExplicit > 7) return null;

  const zeroFill = sides.length === 2 ? 8 - totalExplicit : 0;
  const fullParts = [...leftParts, ...Array<string>(zeroFill).fill('0'), ...rightParts];
  if (fullParts.length !== 8) return null;

  const hextets: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isPrivateIpv6(ip: string): boolean {
  const hextets = expandIpv6ToHextets(ip);
  if (!hextets) return true;

  const h0 = hextets[0]!;
  const h1 = hextets[1]!;
  const h2 = hextets[2]!;
  const h3 = hextets[3]!;
  const h4 = hextets[4]!;
  const h5 = hextets[5]!;
  const h6 = hextets[6]!;
  const h7 = hextets[7]!;

  // :: (unspecified) or ::1 (loopback)
  const firstSevenZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0;
  if (firstSevenZero && (h7 === 0 || h7 === 1)) {
    return true;
  }

  const embeddedFromHextets = (hi: number, lo: number): string =>
    `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 -> validate embedded IPv4
  const isIpv4Mapped =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0);
  if (isIpv4Mapped) {
    return isPrivateIpv4(embeddedFromHextets(h6, h7));
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765 SIIT), e.g. ::ffff:0:127.0.0.1
  const isIpv4Translated =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0;
  if (isIpv4Translated) {
    return isPrivateIpv4(embeddedFromHextets(h6, h7));
  }

  // 6to4 2002::/16 embeds the IPv4 address in bits 16-47
  if (h0 === 0x2002) {
    return isPrivateIpv4(embeddedFromHextets(h1, h2));
  }

  // Teredo 2001:0000::/32: client IPv4 is the last 32 bits XOR 0xffffffff.
  // Reject the whole prefix because Teredo can tunnel to the decoded client.
  if (h0 === 0x2001 && h1 === 0x0000) {
    const decoded = embeddedFromHextets(h6 ^ 0xffff, h7 ^ 0xffff);
    isPrivateIpv4(decoded);
    return true;
  }

  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)
  ) {
    return true;
  }

  // Unique Local Addresses fc00::/7 (fc00..fdff)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-Local fe80::/10 (fe80..febf)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // Site-Local (deprecated) fec0::/10
  if ((h0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/** True for every address that is not one of the public internet. What cannot be read counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true;
}

const failure = (message: string, code: string): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

const subnets = (...all: ReadonlyArray<readonly [address: string, bits: number]>): net.BlockList => {
  const list = new net.BlockList();
  for (const [address, bits] of all) list.addSubnet(address, bits, net.isIPv6(address) ? 'ipv6' : 'ipv4');
  return list;
};
const TAILSCALE = subnets(['100.64.0.0', 10], ['fd7a:115c:a1e0::', 48]);
/** What routers and private networks give to the computers in them. */
const HOME = subnets(['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['fc00::', 7]);
/** Networks without old addresses write a public one behind this. */
const TRANSLATED = subnets(['64:ff9b::', 96]);

const isIn = (list: net.BlockList, address: string): boolean =>
  net.isIP(address) !== 0 && list.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');

export const isTailscaleAddress = (address: string): boolean => isIn(TAILSCALE, address);
/** An address of a computer in a private network. Not those of this computer, of a cable alone or of many at once. */
export const isHomeAddress = (address: string): boolean => isIn(HOME, address);

/** Like `isPrivateAddress`, but a public address stays one where the network translates it. */
export function isNotPublic(address: string): boolean {
  if (!isIn(TRANSLATED, address)) return isPrivateAddress(address);
  const [high, low] = expandIpv6ToHextets(address)!.slice(6) as [number, number];
  return isPrivateIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff].join('.'));
}

/**
 * Looks a name up for a socket and refuses it when one of its addresses is refused, or, with `picks`, when all are.
 * The socket then goes to an address that was checked, so a name cannot mean something else between the check and the
 * connection.
 */
export function checkedLookup(refused: (address: string) => boolean, picks = false): net.LookupFunction {
  return (hostname, options, callback) => {
    const wanted = typeof options === 'number' ? { family: options } : options;
    dns.lookup(hostname, { ...wanted, all: true }, (err, all) => {
      const allowed = Array.isArray(all) && picks ? all.filter((entry) => !refused(entry.address)) : all;
      const addresses = allowed?.length ? allowed : all;
      if (err) {
        callback(err, '', 4);
      } else if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(failure(`SSRF_DNS_EMPTY: No addresses resolved for ${hostname}`, 'ENOTFOUND'), '', 4);
      } else if (addresses.some((entry) => refused(entry.address))) {
        callback(failure(`SSRF_BLOCKED: Refused connection to disallowed IP for ${hostname}`, 'EACCES'), '', 4);
      } else if (wanted.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0]!.address, addresses[0]!.family);
      }
    });
  };
}
