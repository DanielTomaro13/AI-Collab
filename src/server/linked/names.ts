import { randomInt } from 'node:crypto';
import type { LinkedColour } from '../../shared/linked.js';
import type { LinkedId } from '../../shared/types.js';
import { oneLine } from '../connections/tools.js';

export const MAX_NAME_CHARS = 24;
const MAX_SHORT_CHARS = 20;
/** Every letter and digit there is, but no sign that means something elsewhere. */
const NAME = /^[\p{L}\p{M}\p{N} .\-_+()]+$/u;

/** Words that mean somebody else already, in a sentence, behind `@` or in what an agent writes. */
const NOT_A_NAME = new Set(
  (
    'claude antigravity gemini grok chatgpt codex gpt openai anthropic google all auto none you me user owner app system ' +
    'assistant lead team agent everyone everybody'
  ).split(' '),
);
/** `@claude-mini` calls Claude as soon as this name is not known any more. */
const CALLS_ANOTHER = /^(?:antigravity|claude|grok|codex|chatgpt|gemini|all)-/;

/** What the owner typed, as it is kept. */
export const cleanName = (typed: string): string => oneLine(typed, 100);

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** What is wrong with a name, in a sentence for the owner, or null. `taken`: names of the AIs that are linked now. */
export function nameProblem(name: string, taken: Iterable<string>): string | null {
  if (!/[\p{L}\p{N}]/u.test(name)) return 'Give it a name with at least one letter.';
  if ([...name].length > MAX_NAME_CHARS) return `A name can have ${MAX_NAME_CHARS} characters.`;
  if (!NAME.test(name)) return 'Use letters, digits, spaces and . - _ + ( ) only.';
  if (NOT_A_NAME.has(name.toLowerCase())) return `This name already means somebody else. “${name} API” works, for example.`;
  if ([...taken].some((other) => sameName(other, name))) return 'Another linked AI already has this name.';
  return null;
}

/** How large a model is, and how it was made smaller. Everything behind that is of no use in a name. */
const SIZE = /[-_. ](?:\d+(?:\.\d+)?[bm]|i?q\d+(?:_\w+)*|b?f(?:16|32)|gguf|mlx|[48]bit)(?![\p{L}\p{N}]).*$/iu;

/** A name for a model, to begin with: `Qwen3-Coder` for `someone/qwen3-coder-30b-instruct-GGUF:Q4_K_M`. Can be empty. */
export function nameOfModel(model: string): string {
  const [last = ''] = (model.split('/').at(-1) ?? '').split(':');
  const words = last.replace(SIZE, '').replace(/[^\p{L}\p{N} .+-]/gu, ' ').trim();
  // Too long: up to the last whole word that has room.
  const name = words.length <= MAX_NAME_CHARS ? words : words.slice(0, MAX_NAME_CHARS + 1).replace(/[-. ][^-. ]*$/, '').slice(0, MAX_NAME_CHARS);
  return name.replace(/(^|-)\p{L}/gu, (letter) => letter.toUpperCase());
}

/**
 * What `@` calls it by: "Qwen at home" is `qwen-at-home`. `taken`: every short name that was ever given out, also those
 * of removed AIs, so that old texts keep their meaning.
 */
export function shortFor(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const plain = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/[ _-]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '');
  const long = plain.length < 2 ? [plain, 'ai'].filter(Boolean).join('-') : plain;
  const cut = (text: string, chars: number) => text.slice(0, chars).replace(/-+$/, '');
  const base = cut(NOT_A_NAME.has(long) || CALLS_ANOTHER.test(long) ? `my-${long}` : long, MAX_SHORT_CHARS);
  for (let n = 1; ; n += 1) {
    const short = n === 1 ? base : `${cut(base, MAX_SHORT_CHARS - String(n).length - 1)}-${n}`;
    if (!used.has(short)) return short;
  }
}

/** Two letters for the mark: DeepSeek DS, Qwen at home QA, Study St. */
export function lettersOf(name: string): string {
  const words = name.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const capitals = [...(words[0] ?? '')].filter((letter) => /\p{Lu}/u.test(letter));
  const first = (word: string) => [...word][0] ?? '';
  if (words.length > 1) return (first(words[0]!) + first(words[1]!)).toUpperCase();
  return capitals.length > 1 ? capitals.slice(0, 2).join('') : [...(words[0] ?? '?')].slice(0, 2).join('');
}

/** The least used of the three. */
export function colourFor(used: readonly LinkedColour[]): LinkedColour {
  const count = (colour: LinkedColour) => used.filter((one) => one === colour).length;
  return ([1, 2, 3] as const).reduce((best, colour) => (count(colour) < count(best) ? colour : best));
}

/** An id that was never there before. */
export function newLinkedId(): LinkedId {
  const signs = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return `own:${Array.from({ length: 10 }, () => signs[randomInt(signs.length)]).join('')}`;
}
