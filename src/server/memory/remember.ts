import { z } from 'zod';
import { MEMORY_LIMITS, comparable } from '../../shared/memory.js';
import { ProviderIdSchema, isBuiltIn, type ProviderId, type RunMode, type RunRecord, type ThreadRecord } from '../../shared/types.js';
import { findLooseObjects, findTrailerBlocks, normalizeTrailer, removeSpans } from '../orchestrator/trailer-json.js';
import { REMEMBER_PROMPT_HASH, REMEMBER_TAG, knownGoesAlong } from './block.js';

/**
 * How an AI points at a sentence of the owner that is worth remembering: who may, and what it wrote. Whether the sentence
 * counts is decided elsewhere, and the owner has the last word.
 */

/** A linked AI has to take in at least so many tokens. A small one gets the words wrong, and needs its room for the rest. */
const ROOM_TO_POINT = 8_000;

/** Stands in the `configSnapshot` of a run, and only of one in which something may be suggested. */
const RunRememberSchema = z.object({ agent: ProviderIdSchema, promptHash: z.string() });
export type RunRemember = z.infer<typeof RunRememberSchema>;

export const readRemember = (run: Pick<RunRecord, 'configSnapshot'> | undefined): RunRemember | null =>
  RunRememberSchema.safeParse(run?.configSnapshot.remember).data ?? null;

/** Whether the question of a new run may be looked at for something to remember, as far as the question itself says. */
export const isWorthALook = (asked: {
  /** The owner wrote it, in the message box of the app. */
  typed: boolean;
  mode: RunMode;
  question: string;
  thread: Pick<ThreadRecord, 'useUserProfile' | 'profileId'>;
  /** Changes to files end an answer with blocks of their own, and two kinds of them in one answer get mixed up. */
  changes: boolean;
}): boolean =>
  asked.typed &&
  asked.mode === 'parallel' &&
  !asked.changes &&
  asked.question.trim() !== '' &&
  asked.question.length <= MEMORY_LIMITS.question &&
  knownGoesAlong(asked.thread).owner;

/** One AI for each question: the first of the four that is asked, or the first linked one with enough room. */
export function whoPoints(agents: readonly ProviderId[], roomOf: (agent: ProviderId) => number | null): RunRemember | null {
  const agent = agents.find(isBuiltIn) ?? agents.find((id) => (roomOf(id) ?? 0) >= ROOM_TO_POINT);
  return agent ? { agent, promptHash: REMEMBER_PROMPT_HASH } : null;
}

const PointedAtSchema = z.object({ words: z.string().min(1) });
const wordsIn = (value: Record<string, unknown> | null): string | null =>
  value && (normalizeTrailer(value, PointedAtSchema, { deriveMissing: false })?.words ?? null);

/** The opening of the block, when the answer was stopped in the middle of its tag. */
const CUT_OPENING = /(?:^|\n)[ \t]*(?:```+|~~~+)[ \t]*(?:json[ \t]+)?(ai-[a-z-]*)$/i;

function withoutCutOpening(text: string): string {
  const cut = CUT_OPENING.exec(text);
  return cut && REMEMBER_TAG.startsWith(cut[1]!.toLowerCase()) ? text.slice(0, cut.index).trimEnd() : text;
}

const bare = (sentence: string): string => comparable(sentence).replace(/[\s.!?]+$/, '');

/** The block with its tag forgotten: the very last thing behind an answer, and a whole sentence of the question. */
function untagged(text: string, question: string) {
  if (!/[}`~]\s*$/.test(text)) return null;
  const last = findLooseObjects(text).at(-1);
  if (!last || last.end < text.trimEnd().length || Object.keys(last.value).join() !== 'words') return null;
  const words = wordsIn(last.value);
  const sentences = question.split(/(?<=[.!?])\s+|\n+/).map(bare);
  return words && sentences.includes(bare(words)) && text.slice(0, last.start).trim() ? { span: last, words } : null;
}

/** The tag in its other spellings, and as an element, in a comment or as a key. */
const ODD_TAG = /ai[-_\u2010-\u2015]collab[-_\u2010-\u2015]remember/i;
/**
 * The line above that opens the fence in which the block stands. One with nothing behind its signs can also end what
 * stands further up, so it counts only where the fence is closed behind the block.
 */
const fenceAbove = (behind: string): string =>
  `[ \\t]*(?:\`{3,}|~{3,})[ \\t]*[\\w-]${/(?:`{3,}|~{3,})\s*$/.test(behind) ? '*' : '+'}[ \\t]*\\n`;
/** Nothing but the tag and signs, in one or two lines right in front of the object, and the fence that they stand in. */
const oddOpening = (behind: string): RegExp =>
  new RegExp(
    `(?:^|\\n)(?:${fenceAbove(behind)}(?![ \\t]*[\`~]{3}))?[^\\p{L}\\p{N}\\n]*(?:${ODD_TAG.source}[^\\p{L}\\p{N}]*)?$`,
    'iu',
  );

/** The block in another dress: the very last thing in an answer. */
function oddlyTagged(text: string) {
  if (!ODD_TAG.test(text)) return null;
  const last = findLooseObjects(text).at(-1);
  const [key, ...others] = Object.keys(last?.value ?? {});
  const isKey = key !== undefined && others.length === 0 && ODD_TAG.test(key);
  const inner = isKey ? z.record(z.string(), z.unknown()).safeParse(last!.value[key]).data : last?.value;
  const words = last && wordsIn(inner ?? null);
  const behind = text.slice(last?.end);
  if (!words || /[\p{L}\p{N}]/u.test(behind.replace(ODD_TAG, ''))) return null;
  const opening = oddOpening(behind).exec(text.slice(0, last.start));
  if (!opening || text.slice(0, opening.index).trim() === '') return null;
  return isKey || ODD_TAG.test(opening[0]) ? { span: { start: opening.index, end: text.length }, words } : null;
}

/** The line that some AIs draw above the block, and that would now end the answer. */
const withoutLastRule = (text: string): string => text.replace(/\n[ \t]*\n[ \t]*(?:-{3,}|\*{3,}|_{3,})$/, '').trimEnd();

/** Takes the block off an answer. Other JSON, and blocks with another tag, are part of the answer. */
export function extractRemember(text: string, question: string): { cleanText: string; words: string | null } {
  const blocks = findTrailerBlocks(text).filter(({ tag }) => tag === REMEMBER_TAG);
  const last = blocks.at(-1);
  if (last) {
    // An answer that was stopped can end in the middle of the closing fence.
    const behind = text.slice(last.end);
    if (/^\s*[`~]{1,2}\s*$/.test(behind)) last.end = text.length;
    const fence = /^[\s`~]*$/.test(behind) && new RegExp(`(?:^|\\n)${fenceAbove(behind)}\\s*$`).exec(text.slice(0, last.start));
    if (fence) Object.assign(last, { start: fence.index, end: text.length });
    const words = blocks.toReversed().map(({ value }) => wordsIn(value)).find(Boolean) ?? null;
    return { cleanText: withoutLastRule(removeSpans(text, blocks)), words };
  }
  const found = oddlyTagged(text) ?? untagged(text, question);
  if (found) return { cleanText: withoutLastRule(removeSpans(text, [found.span])), words: found.words };
  return { cleanText: withoutCutOpening(text), words: null };
}
