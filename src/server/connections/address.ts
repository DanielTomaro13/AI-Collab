import type { ConnectionKeys } from './types.js';

/** A part of a path that cannot be a key, such as `mcp`, `sse` or `v1`. */
const isWord = (part: string): boolean => /^(?:[@a-z._-]{1,15}|v\d{1,2})$/.test(part);

/**
 * What of an address may stand in the database and on a screen, and what belongs into the file with the keys. Many
 * services put a key into the path or behind a question mark. Then the target has only the origin.
 */
export function splitAddress(address: string): { target: { url: string; restInKeys?: true }; keys: Pick<ConnectionKeys, 'url'> } {
  const { origin, username, password, pathname, search, hash } = new URL(address);
  const isWhole = !username && !password && !search && !hash && pathname.split('/').filter(Boolean).every(isWord);
  return isWhole ? { target: { url: address }, keys: {} } : { target: { url: origin, restInKeys: true }, keys: { url: address } };
}
