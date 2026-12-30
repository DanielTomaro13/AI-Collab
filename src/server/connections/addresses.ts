import { isSameSite } from './sign-in.js';
import type { ConnectionRecord } from './types.js';

/** Endings of file names under which nobody can have an address, so that `report.pdf` is only a file. */
const FILE_ENDINGS = new Set([
  'txt', 'text', 'rtf', 'pdf', 'doc', 'docx', 'odt', 'pages', 'xls', 'xlsx', 'ods', 'csv', 'tsv', 'ppt', 'pptx', 'odp', 'key', 'epub',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic', 'bmp', 'tif', 'tiff', 'wav', 'flac', 'mpg', 'avi',
  'json', 'jsonl', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'log', 'lock', 'sql', 'db', 'sqlite', 'bak', 'tmp', 'gz', 'tar', 'dmg',
  'html', 'htm', 'css', 'scss', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'java', 'kt', 'swift', 'cpp', 'hpp', 'php', 'rb', 'lua', 'ipynb',
]);

const SCHEMES = new Set(['http', 'https', 'ws', 'wss', 'ftp', 'mailto']);
const LONGEST_SCHEME = 30;
/** What ends an address in a sentence, and what may stand around it. */
const BETWEEN = /[\s"'<>()[\]{},;|`]+/;
const AROUND = new Set('\'"<>()[]{}*_`.,;:!?');

/** The text as services and the web read it: wide letters are plain ones, and what nobody sees is gone. */
const asRead = (text: string): string =>
  text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\u3002\uff61]/g, '.');

const decoded = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });

function withoutAround(text: string): string {
  let [start, end] = [0, text.length];
  while (start < end && AROUND.has(text[start]!)) start += 1;
  while (end > start && AROUND.has(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

/** `evil.example` and `10.0.0.1`, but not `report.pdf` or `v1.2`. */
function isName(word: string): boolean {
  const labels = word.split('.').filter(Boolean);
  const last = labels.at(-1) ?? '';
  if (labels.length === 4 && labels.every((label) => /^\d{1,3}$/.test(label))) return true;
  return labels.length > 1 && last.length > 1 && /\p{L}/u.test(last) && !FILE_ENDINGS.has(last.toLowerCase());
}

const holdsName = (text: string): boolean => text.split(/[^\p{L}\p{N}_.-]+/u).some(isName);

export interface Address {
  /** Null when nobody can say where it leads. */
  host: string | null;
  /** The whole of it, written in one way, so that two can be compared. */
  whole: string;
}

/** Where addresses with something like `https:` in front begin. */
function startsOf(piece: string): number[] {
  const starts: number[] = [];
  for (let at = piece.indexOf(':'); at >= 0; at = piece.indexOf(':', at + 1)) {
    const scheme = /[a-z][a-z0-9+.-]*$/i.exec(piece.slice(Math.max(0, at - LONGEST_SCHEME), at))?.[0];
    if (scheme && (piece.startsWith('//', at + 1) || SCHEMES.has(scheme.toLowerCase()))) starts.push(at - scheme.length);
  }
  return starts;
}

function readAddress(address: string): Address {
  const full = startsOf(address)[0] === 0 ? address : `https://${address.replace(/^[\\/]+/, '')}`;
  // Programs do not agree on where an address with a backslash leads.
  if (address.includes('\\') || !URL.canParse(full)) return { host: null, whole: address };
  const { href, hostname } = new URL(full);
  return { host: hostname.replace(/\.$/, '') || null, whole: href.replace(/\/$/, '') };
}

/**
 * Everything in a text that somebody could read as an address on the web, with or without `https://` in front. What may
 * be none counts as one: a question too many is better than one too few.
 */
export function webAddresses(text: string): Address[] {
  return asRead(text).split(BETWEEN).map(withoutAround).filter(Boolean).flatMap((piece) => {
    const starts = startsOf(piece);
    const before = decoded(piece.slice(0, starts[0]));
    // One address can stand inside another. Each counts, the outer one with all of it.
    const inside = starts.map((start, i) => piece.slice(start, i === 0 ? undefined : starts[i + 1]));
    return [...(holdsName(before) ? [before] : []), ...inside].map(readAddress);
  });
}

const isOf = (allowed: RegExp, text: string, at: number): boolean => at >= 0 && at < text.length && allowed.test(text[at]!);

/** The address around the @ at this place, if there is one. */
function mailAt(text: string, at: number): Address | null {
  let [start, end] = [at - 1, at + 1];
  while (isOf(/\s/, text, start)) start -= 1;
  while (isOf(/\s/, text, end)) end += 1;
  const [nameEnd, placeStart] = [start + 1, end];
  while (isOf(/[^\s"<>()[\],:;@]/, text, start)) start -= 1;
  while (isOf(/[^\s"<>(),;@/]/, text, end)) end += 1;
  const place = withoutAround(text.slice(placeStart, end)).toLowerCase();
  if (!isName(place)) return null;
  // A name in quotes can hold everything, so nobody can say here whose it is.
  if (text[nameEnd - 1] === '"') return { host: null, whole: '' };
  return { host: place, whole: `${withoutAround(text.slice(start + 1, nameEnd)).toLowerCase()}@${place}` };
}

export function mailAddresses(text: string): Address[] {
  const plain = asRead(text);
  const found: Address[] = [];
  for (const form of new Set([plain, asRead(decoded(plain))])) {
    for (let at = form.indexOf('@'); at >= 0; at = form.indexOf('@', at + 1)) {
      const mail = mailAt(form, at);
      if (mail) found.push(mail);
    }
  }
  return found;
}

/** The names that belong to the service: its own, those that the app knows, and everything below them. */
function hostsOf({ target }: Pick<ConnectionRecord, 'target'>): string[] {
  if (!('url' in target)) return [];
  const { hostname } = new URL(target.url);
  const short = hostname.replace(/^(?:mcp|api)\./, '');
  // Where everybody can have a name of their own, only the full name is the service's.
  return [isSameSite(`a.${short}`, `b.${short}`) ? short : hostname, ...(target.hosts ?? [])];
}

/** Every text in the values, also the names in them. */
export function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, inner]) => [...(Array.isArray(value) ? [] : [name]), ...textsIn(inner)]);
}

/**
 * The addresses in the values of a step that are neither of the service nor in the owner's own words. A tool that
 * changes something may be given any page on the web, but no address of a person.
 */
export function addressesElsewhere(
  args: unknown,
  { looks, connection, ownWords }: { looks: boolean; connection: Pick<ConnectionRecord, 'target'>; ownWords: string },
): Address[] {
  const own = hostsOf(connection);
  const known = new Set([...webAddresses(ownWords), ...mailAddresses(ownWords)].map(({ whole }) => whole));
  return textsIn(args)
    .flatMap((text) => [...mailAddresses(text), ...(looks ? webAddresses(text) : [])])
    .filter(({ host, whole }) => host === null || !(known.has(whole) || own.some((name) => host === name || host.endsWith(`.${name}`))));
}

const SHOWN_ADDRESSES = 3;
const SHOWN_CHARS = 80;

/** Letters that only look like others are written out, as in the address line of a browser. */
const hostAsItIs = (host: string): string => (URL.canParse(`https://${host}`) ? new URL(`https://${host}`).hostname : host);

/** The end says where it leads, so it is never what is left out. */
const inShort = (text: string): string => (text.length > SHOWN_CHARS ? `${text.slice(0, 30)}…${text.slice(31 - SHOWN_CHARS)}` : text);

/** What the owner reads of them: a place on the web without everything behind its name, and a mail address whole. */
export function shownAddresses(addresses: readonly Address[]): string[] {
  const names = addresses.flatMap(({ host, whole }) => {
    if (host === null) return [];
    const isMail = !whole.includes('://') && whole.includes('@');
    return [inShort(`${isMail ? whole.slice(0, whole.lastIndexOf('@') + 1) : ''}${hostAsItIs(host)}`)];
  });
  const unlike = [...new Set(names)];
  return unlike.length > SHOWN_ADDRESSES ? [...unlike.slice(0, SHOWN_ADDRESSES), `${unlike.length - SHOWN_ADDRESSES} more`] : unlike;
}
