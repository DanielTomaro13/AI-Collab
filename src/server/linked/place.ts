import net from 'node:net';
import type { Place } from '../../shared/linked.js';
import { ServiceError } from '../connections/types.js';
import { PRIVATE_NAME_ENDINGS, isPrivateAddress } from '../security/private-address.js';
import type { Permit } from './types.js';

export interface ReadAddress {
  /** As it is stored: without a login, a question mark or a slash at its end. */
  address: string;
  place: Place;
  host: string;
}

/**
 * What the owner typed or pasted, and where that is. Throws a `ServiceError` ('refused') with a sentence for the owner.
 * For now it knows the plain cases; the exact rules follow with everything that sends something.
 */
export function readAddress(typed: string): ReadAddress {
  const text = typed.trim();
  const hasScheme = /^https?:\/\//i.test(text);
  const guess = `http://${text}`;
  const isHome = URL.canParse(guess) && placeOfHost(new URL(guess).hostname) !== 'company';
  const written = hasScheme ? text : `${isHome ? 'http' : 'https'}://${text}`;
  if (!URL.canParse(written)) throw new ServiceError('refused', 'This is not a complete address.');
  const url = new URL(written);
  if (url.username || url.password) throw new ServiceError('refused', 'The address has a login in it. Leave it out.');
  const place = placeOfHost(url.hostname);
  if (place === 'company' && url.protocol !== 'https:') {
    throw new ServiceError('refused', 'An address on the internet has to begin with https://.');
  }
  if (place === 'this-mac') url.hostname = '127.0.0.1';
  return { address: `${url.origin}${url.pathname}`.replace(/\/+$/, ''), place, host: url.hostname };
}

function placeOfHost(hostname: string): Place {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host)) return 'this-mac';
  if (net.isIP(host)) return isPrivateAddress(host) ? 'own-network' : 'company';
  const isHome = !host.includes('.') || PRIVATE_NAME_ENDINGS.some((end) => host.endsWith(end));
  return isHome ? 'own-network' : 'company';
}

type Where = Pick<ReadAddress, 'place' | 'host'>;
/** Whether a new address is still the same place. On this Mac only the port changes, elsewhere only the path. */
export const samePlace = (a: Where, b: Where): boolean =>
  a.place === b.place && (a.place === 'this-mac' || a.host === b.host);

/** Whether every address behind this name is one at home. Asked when the name is linked. */
export async function leadsHome(_host: string): Promise<boolean> {
  return false;
}

/** Whether its answers are safe from other computers that have the same address in another network. */
export function isSureHome(_address: string): boolean {
  return false;
}

/** What the connection must not lead to, whatever the name of the server says. Until it is built: anything. */
export function refusesFor(_permit: Permit): (address: string) => boolean {
  return () => true;
}
