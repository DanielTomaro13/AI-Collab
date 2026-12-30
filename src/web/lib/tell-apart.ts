import type { LinkedName } from '../../shared/wording.js';
import { PROVIDER_DISPLAY_NAMES } from '../../shared/wording.js';

/**
 * Letters of other alphabets and digits that look like a Latin letter. `i` and `l` count as one: I and l look alike.
 * So do `k` and `q`: Groq is one of the companies that can be linked, and Grok one of the four.
 */
const LOOKS_LIKE: Record<string, string> = Object.fromEntries(
  (
    'a:аαɑ4 c:сϲ d:ԁ e:еє3 g:ɡ9 h:һн k:кκq l:іιıӏǀ|1!i n:пη o:оοօ0 p:рρ r:г t:тτ u:υսц v:ѵν y:уγ'
  )
    .split(' ')
    .flatMap((pair) => [...pair.slice(2)].map((sign) => [sign, pair[0]!])),
);

/** How a name looks at a glance: without accents, spaces and signs, and in Latin letters. */
const glance = (name: string): string =>
  [...name.normalize('NFKD').toLowerCase()]
    .map((sign) => LOOKS_LIKE[sign] ?? sign)
    .join('')
    .replace(/[^\p{L}\p{N}]/gu, '');

const THE_FOUR = Object.values(PROVIDER_DISPLAY_NAMES).map(glance);

/** Keeps a name written from right to left from pulling the words around it to its other side. */
const isolate = (name: string): string =>
  /^[^\u2068].*[\p{Script=Arabic}\p{Script=Hebrew}]|^[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(name)
    ? `\u2068${name}\u2069`
    : name;

const WORD = ' (linked)';

/** `Claude`, `My Claude` or `Claude 4`, also in letters that only look like it. */
const looksLikeOneOfTheFour = (name: string): boolean => THE_FOUR.some((one) => glance(name).includes(one));

/** A linked AI whose name looks like one of the four is named with a word more, wherever its name stands. */
export const tellApart = <T extends LinkedName>(ai: T): T => ({
  ...ai,
  name: `${isolate(ai.name)}${looksLikeOneOfTheFour(ai.name) && !ai.name.endsWith(WORD) ? WORD : ''}`,
});
