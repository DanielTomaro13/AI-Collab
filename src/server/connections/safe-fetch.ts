import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { checkedLookup, isPrivateAddress, PRIVATE_NAME_ENDINGS } from '../security/private-address.js';
import { APP_NAME, MAX_ANSWER_BYTES } from './json-rpc.js';
import { ServiceError } from './types.js';

/** Where `npm run connections` shows its page. */
export const MAC_PAGE_PORT = 8786;
/**
 * Ports of the app itself on this Mac. No service may lie there, whatever the owner allowed for the home network.
 * Whoever opens such a port adds it, and takes it out when it is closed.
 */
export const OWN_PORTS = new Set<number>([MAC_PAGE_PORT]);

const MAX_REDIRECTS = 3;
const CONNECT_MS = 30_000;

export interface SafeRequest {
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** The one origin in the home network that the owner allowed. Only there http and private addresses are fine. */
  home?: string;
  /** The connection stands: from now on the other side may have read the request. */
  onSent?(): void;
  /** What the address must not lead to, in place of the rules for services. Then http and a home are fine as well. */
  refuses?(address: string): boolean;
  /** Of several addresses behind a name go to those that are allowed, and do not refuse the name because of one. */
  picks?: true;
  /** Goes nowhere else, whatever the answer says. */
  redirects?: 0;
  /** How long the connection may take. */
  connectMs?: number;
}

export interface SafeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: http.IncomingMessage;
}

const withoutBrackets = (host: string): string => host.replace(/^\[|\]$/g, '');

/** One of the addresses of this Mac. The app itself is reached by any of them. */
export function isThisMac(address: string): boolean {
  const mine = new net.BlockList();
  mine.addSubnet('127.0.0.0', 8);
  mine.addSubnet('0.0.0.0', 8);
  mine.addAddress('::1', 'ipv6');
  mine.addAddress('::', 'ipv6');
  for (const card of Object.values(os.networkInterfaces()).flatMap((cards) => cards ?? [])) {
    mine.addAddress(card.address, card.family === 'IPv6' ? 'ipv6' : 'ipv4');
  }
  return mine.check(address, net.isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/** Whether this address names this Mac itself. Any other name in the home network can lead to another device later. */
export function leadsHere(url: string): boolean {
  const host = withoutBrackets(new URL(url).hostname);
  return net.isIP(host) ? isThisMac(host) : host === 'localhost' || host.endsWith('.localhost');
}

export const NOT_ALLOWED = 'This address is not one that the app may go to.';
export const THE_APP_ITSELF = 'This is an address of AI-Collab itself.';

export const refuse = (why: string): never => {
  throw new ServiceError('refused', why);
};

/**
 * What this address must not lead to. Outside the home every private address is closed; inside it the app's own ports.
 * Throws when the address alone already says so.
 */
function closedAddresses(url: URL, { home, refuses }: Pick<SafeRequest, 'home' | 'refuses'>): (address: string) => boolean {
  const host = withoutBrackets(url.hostname);
  // With a dot at its end the same name would look like another one wherever names are compared.
  if (host.endsWith('.')) refuse('The address must not have a dot behind its name.');
  if (url.username || url.password) refuse('The address has a login in it. Leave it out.');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const isTheApp = (address: string): boolean => OWN_PORTS.has(port) && isThisMac(address);
  const isAllowed = refuses !== undefined || (home !== undefined && url.origin === new URL(home).origin);
  if (isAllowed && /^https?:$/.test(url.protocol)) {
    const closed = (address: string): boolean => isTheApp(address) || refuses?.(address) === true;
    if (net.isIP(host) && isTheApp(host)) refuse(THE_APP_ITSELF);
    // Node looks nothing up for a number, so it is checked here.
    if (net.isIP(host) && closed(host)) refuse(NOT_ALLOWED);
    return closed;
  }
  if (url.protocol !== 'https:') refuse('The address has to begin with https://.');
  const privateName = !net.isIP(host) && (!host.includes('.') || PRIVATE_NAME_ENDINGS.some((end) => host.endsWith(end)));
  if (privateName || (net.isIP(host) && isPrivateAddress(host))) refuse('This address is not on the public internet.');
  return isPrivateAddress;
}

/** Throws a `ServiceError` with a sentence for the owner when the app does not go to this address. */
export const checkAddress = (address: string, home?: string): URL => checkedUrl(address, { home });

function checkedUrl(address: string, o: Pick<SafeRequest, 'home' | 'refuses'>): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return refuse('This is not a complete address.');
  }
  closedAddresses(url, o);
  return url;
}

/** Whether a server did not prove that the address is its own. */
export const isUnproven = (error: unknown): boolean =>
  error instanceof ServiceError && /CERT|SIGNATURE|TLS|SSL/.test(String(error.cause ?? ''));

function unreachable(code = ''): ServiceError {
  if (code === 'EACCES') return new ServiceError('refused', NOT_ALLOWED);
  const error = new ServiceError('away', 'The service could not be reached.');
  error.cause = code;
  if (isUnproven(error)) error.message = 'The service could not prove that the address is its own.';
  return error;
}

/** One request on a connection of its own, so that nothing is lost on one that the other side has just closed. */
function once(url: URL, o: SafeRequest): Promise<SafeResponse> {
  const lookup = checkedLookup(closedAddresses(url, o), o.picks);
  const secure = url.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? null : Buffer.from(o.body);
    const request = (secure ? https : http).request(url, {
      method: o.method ?? 'GET',
      agent: false,
      lookup,
      signal: o.signal,
      headers: {
        'user-agent': APP_NAME,
        'accept-encoding': 'identity',
        ...o.headers,
        ...(body ? { 'content-length': String(body.length) } : {}),
      },
    });
    const late = setTimeout(() => request.destroy(), o.connectMs ?? CONNECT_MS);
    request.on('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(late);
      try {
        o.onSent?.();
      } catch (error) {
        // Whoever cannot take note of the request does not want it to go out.
        reject(error);
        request.destroy();
      }
    }));
    request.on('error', (error: NodeJS.ErrnoException) => reject(unreachable(error.code)));
    // There is neither an answer nor an error when the other side wants to speak something else than http.
    request.on('close', () => {
      clearTimeout(late);
      reject(unreachable());
    });
    request.on('response', (response) => {
      // Whoever reads the answer hears of its errors. Nobody may be reading any more when the connection ends.
      response.on('error', () => {});
      resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response });
    });
    request.end(body ?? undefined);
  });
}

/** Where an answer sends the app on. Only the same service may do that, and only without changing the request. */
function nextAddress(url: URL, response: SafeResponse, { method = 'GET', redirects }: SafeRequest): URL | null {
  const { location } = response.headers;
  if (response.status < 300 || response.status > 399 || !location) return null;
  response.body.destroy();
  const next = URL.canParse(location, url.href) ? new URL(location, url) : null;
  const same = method === 'GET' || response.status === 307 || response.status === 308;
  if (redirects !== 0 && same && next?.origin === url.origin) return next;
  // Only 307 and 308 say that nothing was done with the request yet.
  throw new ServiceError(redirects === 0 || same ? 'refused' : 'lost', 'The service sent the app on to another address. The app does not follow that.');
}

/** Like `fetch`, for addresses that come from outside. Fails with a `ServiceError`; `away` means that nothing was read. */
export async function safeFetch(address: string, o: SafeRequest): Promise<SafeResponse> {
  let url = checkedUrl(address, o);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response: SafeResponse;
    try {
      response = await once(url, o);
    } catch (error) {
      // Such as a key with a sign in it that no header can hold.
      throw error instanceof ServiceError ? error : new ServiceError('refused', 'This request cannot be sent.');
    }
    const next = nextAddress(url, response, o);
    if (!next) return response;
    url = next;
  }
  return refuse('The service keeps sending the app from one address to the next.');
}

/** The pieces of an answer, up to a limit. */
export async function* piecesOf(response: SafeResponse, maxBytes = MAX_ANSWER_BYTES): AsyncGenerator<Buffer> {
  let size = 0;
  try {
    for await (const piece of response.body as AsyncIterable<Buffer>) {
      size += piece.length;
      if (size > maxBytes) throw new ServiceError('lost', 'The answer of the service was too long.');
      yield piece;
    }
  } catch (error) {
    throw error instanceof ServiceError ? error : new ServiceError('lost', 'The connection ended in the middle of the answer.');
  } finally {
    response.body.destroy();
  }
}

export async function readText(response: SafeResponse, maxBytes = MAX_ANSWER_BYTES): Promise<string> {
  const pieces: Buffer[] = [];
  for await (const piece of piecesOf(response, maxBytes)) pieces.push(piece);
  return Buffer.concat(pieces).toString('utf8');
}
