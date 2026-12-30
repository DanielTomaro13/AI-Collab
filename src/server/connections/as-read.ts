import { HIDDEN, hasHidden } from '../changes/lines.js';

/** Signs of a keyboard, and some that nobody sees, by the names that they have in HTML. */
const NAMED = new Map(Object.entries({
  excl: '!', quot: '"', QUOT: '"', num: '#', dollar: '$', percnt: '%', amp: '&', AMP: '&', apos: "'", lpar: '(', rpar: ')',
  ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';', lt: '<', LT: '<', equals: '=',
  gt: '>', GT: '>', quest: '?', commat: '@', lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^',
  lowbar: '_', UnderBar: '_', grave: '`', DiacriticalGrave: '`', lcub: '{', lbrace: '{', verbar: '|', vert: '|',
  VerticalLine: '|', rcub: '}', rbrace: '}',
  nbsp: '\u00a0', shy: '\u00ad', ZeroWidthSpace: '\u200b', NoBreak: '\u2060', zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e', rlm: '\u200f',
}));

/** `&#97;`, `&#x61;` and `&lowbar;`. The first two also without their end, unless more of them could follow. */
const WRITTEN = String.raw`&#0*(\d{1,7})(?:;|(?=[^\d;]))|&#x0*([\da-f]{1,6})(?:;|(?=[^\da-f;]))|&([a-z]{2,20});`;
const OTHERWISE = new RegExp(`(?:${HIDDEN.source})+|${WRITTEN}`, 'giu');

function signOf(written: string, decimal?: string, hex?: string, name?: string): string {
  if (name !== undefined) return NAMED.get(name) ?? written;
  const code = decimal === undefined ? parseInt(hex ?? '', 16) : Number(decimal);
  // Nothing of the above: signs that nobody sees.
  if (Number.isNaN(code)) return '';
  return code <= 0x10ffff ? String.fromCodePoint(code) : written;
}

/**
 * A text as somebody reads it on a page: without signs that nobody sees, and with those of HTML as what they stand for.
 * `from` says where a place in `plain` is in the text itself.
 */
export function asRead(text: string): { plain: string; from: (at: number) => number } {
  if (text.search(OTHERWISE) < 0) return { plain: text, from: (at) => at };
  const places: number[] = [];
  let plain = '';
  let behind = 0;
  /** `isOne`: all of it stands for what is written at this place. */
  const add = (signs: string, at: number, isOne: boolean): void => {
    for (let n = 0; n < signs.length; n += 1) places.push(isOne ? at : at + n);
    plain += signs;
  };
  for (const { 0: written, 1: decimal, 2: hex, 3: name, index } of text.matchAll(OTHERWISE)) {
    add(text.slice(behind, index), behind, false);
    behind = index + written.length;
    const sign = signOf(written, decimal, hex, name);
    if (sign === written) add(written, index, false);
    else if (!hasHidden(sign)) add(sign, index, true);
  }
  add(text.slice(behind), behind, false);
  return { plain, from: (at) => places[at] ?? text.length };
}

/** How many signs at the end of a text may be the beginning of `mark`. */
export function begunAtEnd(text: string, mark: string): number {
  for (let length = Math.min(mark.length - 1, text.length); length > 0; length -= 1) {
    if (mark.startsWith(text.slice(-length))) return length;
  }
  return 0;
}
