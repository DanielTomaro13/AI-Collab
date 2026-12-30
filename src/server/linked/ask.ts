import { NOT_ALLOWED, refuse, safeFetch, type SafeResponse } from '../connections/safe-fetch.js';
import { agrees } from './link.js';
import { refusesFor } from './place.js';
import type { OpenLink } from './types.js';

export interface AskOptions {
  method?: 'GET' | 'POST';
  body?: string;
  /** The path counts from the top of that server and not from the address. */
  fromTop?: true;
  signal: AbortSignal;
  /** The connection stands: from now on the other side may have read the question. */
  onSent?(): void;
}

/** A sleeping computer wakes up for a connection within a few seconds. */
const CONNECT_MS = { 'this-mac': 5_000, 'own-network': 10_000, company: 10_000 } as const;

/**
 * The only function that sends something to a linked AI, and the only one that uses its key. `path` begins with a slash.
 * It goes to the address of the permit and nowhere else: no redirect is followed, and a name that leads to another kind
 * of place than when it was linked is refused. Fails with a `ServiceError`: `refused`, or `away` when nobody answered.
 */
export async function askServer(link: OpenLink, path: string, o: AskOptions): Promise<SafeResponse> {
  const { address, place, key } = link.permit;
  if (!agrees(link)) refuse(NOT_ALLOWED);
  const { origin } = new URL(address);
  const url = `${o.fromTop ? origin : address}${path}`;
  if (new URL(url).origin !== origin) refuse(NOT_ALLOWED);
  return safeFetch(url, {
    method: o.method ?? 'GET',
    headers: {
      accept: 'application/json, text/event-stream',
      ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(o.body === undefined ? {} : { body: o.body }),
    signal: o.signal,
    refuses: refusesFor(link.permit),
    picks: true,
    redirects: 0,
    connectMs: CONNECT_MS[place],
    ...(o.onSent ? { onSent: o.onSent } : {}),
  });
}
