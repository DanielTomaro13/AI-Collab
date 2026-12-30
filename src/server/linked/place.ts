import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import type { Place } from '../../shared/linked.js';
import { NOT_ALLOWED, OWN_PORTS, THE_APP_ITSELF, isThisMac, refuse } from '../connections/safe-fetch.js';
import {
  PRIVATE_NAME_ENDINGS,
  isHomeAddress,
  isNotPublic,
  isPrivateAddress,
  isTailscaleAddress,
} from '../security/private-address.js';
import type { Permit } from './types.js';

export interface ReadAddress {
  /** As it is stored: without a login, a question mark or a slash at its end. Read again, it stays the same. */
  address: string;
  place: Place;
  host: string;
}

const THIS_MAC = '127.0.0.1';
const MAX_CHARS = 2_000;
/** Ends that come along when somebody copies the address of a single request. */
const REQUEST = /(?:\/chat\/completions|\/models|\/api\/(?:chat|tags|generate))?\/*$/i;
/** Plans that are only for the programs of the company itself. */
const CLOSED_PLAN = /^(?:coding|token-plan)|\/api\/coding\//i;

const withoutBrackets = (host: string): string => host.replace(/^\[|\]$/g, '');
const isLoopback = (address: string): boolean => /^(?:127\.|::1$|::ffff:7f|::$|0\.0\.0\.0$|::ffff:0:0$)/.test(address);

/** What the owner typed or pasted, and where that is. Throws a `ServiceError` ('refused') with a sentence for the owner. */
export function readAddress(typed: string): ReadAddress {
  const url = urlOf(typed.trim());
  const place = placeOfHost(url.hostname);
  if (place === 'company' && [url.hostname, `${url.pathname}/`].some((part) => CLOSED_PLAN.test(part))) {
    refuse('This plan does not allow other programs. Use an ordinary key.');
  }
  if (place === 'company' && url.protocol !== 'https:') refuse('An address on the internet has to begin with https://.');
  if (place === 'this-mac') {
    if (url.protocol !== 'http:') refuse('An address on this Mac has to begin with http://.');
    if (OWN_PORTS.has(Number(url.port || 80))) refuse(THE_APP_ITSELF);
    url.hostname = THIS_MAC;
  }
  let path = url.pathname;
  for (let before = ''; path !== before; ) [before, path] = [path, path.replace(REQUEST, '')];
  return { address: url.origin + path, place, host: url.hostname };
}

function urlOf(text: string): URL {
  const [, scheme, rest = ''] = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(.*)$/is.exec(text)!;
  if (scheme && !/^https?$/i.test(scheme)) refuse('The address has to begin with http:// or https://.');
  if (/^[^/?#]*@/.test(rest)) refuse('The address has a login in it. Leave it out.');
  // Behind the first colon comes a port. Whoever typed something else there means no address of a server.
  const isOne = text.length <= MAX_CHARS && !/[\s\\\p{Cc}]/u.test(text) && !/^[^/?#[]*:(?!\d)/.test(rest);
  if (!isOne || !URL.canParse(`http://${rest}`)) refuse('This is not a complete address.');
  const { hostname } = new URL(`http://${rest}`);
  if (withoutBrackets(hostname).endsWith('.')) refuse('The address must not have a dot behind its name.');
  return new URL(`${scheme ?? (placeOfHost(hostname) === 'company' ? 'https' : 'http')}://${rest}`);
}

/** The place that an address is in by its number or name alone. */
function placeOfHost(hostname: string): Place {
  const host = withoutBrackets(hostname);
  if (host === 'localhost' || host.endsWith('.localhost') || (net.isIP(host) && isLoopback(host))) return 'this-mac';
  const mine = os.hostname().toLowerCase();
  if (host === mine || host === `${mine}.local` || (net.isIP(host) && isThisMac(host))) {
    refuse(`This is this Mac. Use ${THIS_MAC}.`);
  }
  if (net.isIP(host)) {
    if (isHomeAddress(host)) return 'own-network';
    return isPrivateAddress(host) ? refuse(NOT_ALLOWED) : 'company';
  }
  const isHome = !host.includes('.') || PRIVATE_NAME_ENDINGS.some((end) => host.endsWith(end));
  return isHome ? 'own-network' : 'company';
}

/**
 * Whether a new address is still the same place, so that nothing new is asked and the key may stay. On this Mac only
 * the port may change, elsewhere only the path.
 */
export const samePlace = (a: ReadAddress, b: ReadAddress): boolean =>
  a.place === b.place && (a.place === 'this-mac' || new URL(a.address).origin === new URL(b.address).origin);

/**
 * Whether every address behind this name is one at home, so that a name of the internet is a computer of the owner.
 * Asked when it is linked. Throws like `readAddress` when it is this Mac itself.
 */
export async function leadsHome(host: string): Promise<boolean> {
  const found = await dns.lookup(withoutBrackets(host), { all: true }).catch(() => []);
  if (found.some(({ address }) => isThisMac(address))) refuse(`This name leads to this Mac itself. Use ${THIS_MAC}.`);
  return found.length > 0 && found.every(({ address }) => isHomeAddress(address));
}

const isOfTailscale = (host: string): boolean => host.endsWith('.ts.net') || isTailscaleAddress(withoutBrackets(host));

/**
 * Whether this address means the same computer in every network: this Mac, a computer in the owner's Tailscale, or one
 * that proves its name with a certificate. Any other address can belong to somebody else in another network.
 */
export function isSureHome(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  return protocol === 'https:' || hostname === THIS_MAC || isOfTailscale(hostname);
}

/** Where the network rules put a permit: by its address, except for a name that led home when it was linked. */
function zoneOf({ address, place }: Permit): Place {
  const read = readAddress(address);
  return read.place === 'company' && place === 'own-network' && !net.isIP(withoutBrackets(read.host)) ? place : read.place;
}

/** Whether address and place of a permit go together. The owner can call a program at home a company, not the reverse. */
export function isWhole(permit: Permit): boolean {
  try {
    const zone = zoneOf(permit);
    return readAddress(permit.address).address === permit.address && (zone === permit.place || permit.place === 'company');
  } catch {
    return false;
  }
}

const isInTailscale = (): boolean =>
  Object.values(os.networkInterfaces()).some((cards) => cards?.some(({ address }) => isTailscaleAddress(address)));

/** What the connection must not lead to, whatever the name of the server says. Asked for each address before it is used. */
export function refusesFor(permit: Permit): (address: string) => boolean {
  const zone = zoneOf(permit);
  if (zone === 'this-mac') return (address) => address !== THIS_MAC;
  if (zone === 'company') return isNotPublic;
  const { protocol, hostname } = new URL(permit.address);
  // Without a certificate only Tailscale sees to it that nobody reads along, and that it is that computer.
  const needsTailscale = protocol === 'http:' && (permit.key !== undefined || isOfTailscale(hostname));
  return (address) =>
    !isHomeAddress(address) ||
    isThisMac(address) ||
    (needsTailscale && !(isTailscaleAddress(address) && isInTailscale()));
}
