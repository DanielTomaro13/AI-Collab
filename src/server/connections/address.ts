/** A part of a path that cannot be a key, such as `mcp`, `sse` or `v1`. */
const isWord = (part: string): boolean => /^(?:[@a-z._-]{1,15}|v\d{1,2})$/.test(part);

/**
 * What of an address may stand in the database and on a screen. Many services put a key into the path or behind a
 * question mark. Then `isWhole` is false, `url` is only the origin, and the full address belongs into `ConnectionKeys.url`.
 */
export function addressToShow(address: string): { url: string; isWhole: boolean } {
  const { origin, username, password, pathname, search, hash } = new URL(address);
  const isWhole = !username && !password && !search && !hash && pathname.split('/').filter(Boolean).every(isWord);
  return { url: isWhole ? address : origin, isWhole };
}
