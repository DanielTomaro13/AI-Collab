import type { MessageRecord } from './types.js';

/** One message in which something was found. */
export interface SearchHit
  extends Pick<MessageRecord, 'role' | 'kind' | 'agentId' | 'stepRoleLabel' | 'createdAt'> {
  messageId: string;
  /** The words around what was found, without the signs of Markdown. */
  excerpt: string;
  /** The name of the saved team that a question went to. */
  team?: string;
}

/** A conversation in which something was found. Without `hits` it was found by its title. */
export interface SearchConversation {
  threadId: string;
  title: string;
  archived: boolean;
  updatedAt: number;
  /** The best ones. */
  hits: SearchHit[];
  /** How many more messages of this conversation were found. */
  moreHits: number;
}

/** Answer of `GET /api/search`. */
export interface SearchAnswer {
  /** What was looked for. Empty when there was nothing to look for in what was typed. */
  terms: string[];
  conversations: SearchConversation[];
  /** There are more conversations than these. */
  more: boolean;
}

const MAX_QUERY_CHARS = 200;
const MAX_TERMS = 8;
/** Words in quotes stay together. Phones type curly quotes and apostrophes, and texts have both kinds. */
const WORDS = /["“”„«»]([^"“”„«»]+)["“”„«»]|[^\s"“”„«»'‘’]+/gu;
const EDGES = /^[\s([{<¿¡]+|[\s)\]}>.,;:!?…、。！？]+$/gu;
/** A single letter is in every text, but in some languages one character is a word. */
const IS_WORD = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]$/u;

/** The words to look for in what somebody typed. Every one of them has to be found. */
export function readSearchTerms(query: string): string[] {
  const text = query.slice(0, MAX_QUERY_CHARS).normalize('NFC').replace(/\p{Cc}/gu, ' ');
  const terms = [...text.matchAll(WORDS)]
    .map((match) => (match[1] ?? match[0]).replace(EDGES, ''))
    .filter((term) => [...term].length > 1 || IS_WORD.test(term));
  return terms
    .filter((term, i) => terms.findIndex((other) => foldText(other) === foldText(term)) === i)
    .slice(0, MAX_TERMS);
}

/** `Überraschung` and `uberraschung` are the same word for somebody who searches. */
function foldText(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Where the terms stand in a text, as start and end of each. Those that touch count as one. */
export function findTerms(text: string, terms: readonly string[]): Array<[start: number, end: number]> {
  // Folding can change the length, so each folded character remembers where it came from.
  let folded = '';
  const origin: number[] = [];
  let at = 0;
  for (const char of text) {
    const plain = char < '\x80' ? char.toLowerCase() : foldText(char);
    folded += plain;
    for (let i = 0; i < plain.length; i += 1) origin.push(at);
    at += char.length;
  }
  origin.push(at);

  const found: Array<[number, number]> = [];
  for (const term of terms.map(foldText).filter(Boolean)) {
    for (let i = folded.indexOf(term); i !== -1; i = folded.indexOf(term, i + term.length)) {
      found.push([origin[i]!, origin[i + term.length]!]);
    }
  }
  const merged: Array<[number, number]> = [];
  for (const [start, end] of found.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
