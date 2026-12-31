import type { Missed } from '../../shared/linked.js';
import { tokensOf } from '../linked/fit.js';
import { fenceFiles, type ConversationFiles } from './attached-files.js';
import {
  SECTION_SEPARATOR,
  shortenTurn,
  truncateHeadTail,
  TURN_SEPARATOR,
  type CarryoverTurn,
  type ContextNote,
} from './context-budget.js';
import { ABOUT_MARKS, fenceResults, type EarlierResult } from './earlier-results.js';
import { fenceTaggedBlock, sanitizeUntrustedModelOutput } from './prompts.js';
import { fitTexts } from './teamwork.js';

/*
 * What a linked AI gets to read. Many of them take in only a few pages at once, and some servers drop the beginning
 * without a word. So everything is fitted to the room of this one reader here, and what had to stay out is named.
 * The four do not come here: they share one prompt, which `assembleThreadContext` builds.
 */

/** Profile, briefs and summary together take at most this share of the room. */
const NOTES_SHARE = 0.4;
/** Kept free for the file texts of the project, where they are sent. */
const PROJECT_SHARE = 0.4;
/** Nothing of a project fits into less than this. */
const LEAST_PROJECT = 400;
/** Older turns may fill this share of what is theirs. Past it they fall out in one step, down to the second share. */
const TURNS_FULL = 0.8;
const TURNS_KEPT = 0.5;
const TURNS_SHARE_WITH_PROJECT = 0.5;
/** What a reader asked for comes before everything that could as well be left out. */
const ASKED_FOR_SHARE = 0.75;
/** The room of a reader changes a little from turn to turn. Within one such step the window stays the same. */
const ROOM_STEP = 500;
/** With fewer tokens a piece of a text says too little to be worth its place. */
const LEAST_PIECE = 40;
/** No text of a teammate is cut below this, however small the room is. */
const LEAST_TEXT_CHARS = 200;
/** What the others keep next to the text that is cut last. A check that nobody can read helps nobody. */
const OTHERS_SHARE = 0.25;
/** Files of earlier messages that do not fit are only named, and only the newest of them. */
const MAX_LEFT_OUT_NAMED = 3;
const MAX_FIT_ATTEMPTS = 4;
const MOST_BYTES_PER_TOKEN = 4;

/** The beginning of what stands where `truncateHeadTail` left something out. */
const MARK = '[...truncated ';
const CUT_NOTE = `Some of the texts here were too long to be passed on whole. ${ABOUT_MARKS}`;

/** What belongs to the question of this turn only. */
export interface AroundQuestion {
  /** File texts of the project in at most so many tokens. Empty when they do not fit. */
  project?: (tokens: number) => string;
  /** The same for texts without which it makes no sense to ask once more. */
  askedFor?: (tokens: number) => string;
  /** Directly before the question. */
  before?: readonly string[];
  /** After everything else. */
  behind?: readonly string[];
}

export interface FittedPrompt {
  prompt: string;
  missed: Missed[];
  /** False when the question and what cannot go take more than the room. */
  fits: boolean;
}

/** Builds the prompt of a turn again for a reader with room for so many tokens. */
export type FitPrompt = (room: number, around?: AroundQuestion) => FittedPrompt;

export interface ReadingMatter {
  notes: readonly ContextNote[];
  files: ConversationFiles;
  /** Oldest first. */
  turns: readonly CarryoverTurn[];
  /** In its fence. */
  question: string;
  /** What a part of a workflow reads. */
  results: readonly EarlierResult[];
  /** What teammates wrote, and the index of the text that is cut last. */
  texts: readonly string[];
  whole?: number;
  fence: (texts: string[]) => string[];
  before: readonly string[];
  after: readonly string[];
}

const SEPARATOR_TOKENS = tokensOf(SECTION_SEPARATOR);

/** Tokens of these sections, with the lines between them. */
const sizeOf = (sections: readonly string[]): number =>
  sections.reduce((sum, section) => sum + tokensOf(section) + SEPARATOR_TOKENS, 0);

const isCut = (texts: readonly string[], whole: readonly string[]): boolean => texts.some((text, i) => text !== whole[i]);

const fenceTurns = (texts: readonly string[]): string => fenceTaggedBlock('recent_turns', texts.join(TURN_SEPARATOR));

/** The longest form of a text within so many tokens, or nothing. `cut` gives the text at so many characters. */
function within(tokens: number, length: number, cut: (chars: number) => string): string {
  let chars = length;
  while (chars > 0) {
    const text = cut(chars);
    const used = tokensOf(text);
    if (used <= tokens) return text;
    chars = Math.min(chars - 1, Math.floor(chars * (tokens / used) * 0.97));
  }
  return '';
}

/** A text in at most so many tokens, from whoever builds it in bytes. Empty when none fits. */
export function withinTokens(tokens: number, build: (maxBytes: number) => string): string {
  return within(tokens, tokens * MOST_BYTES_PER_TOKEN, build);
}

/** Too long together, each note gives up the same share of itself. */
function fitNotes(notes: readonly ContextNote[], tokens: number): string[] {
  const whole = notes.map(({ text, fence }) => fence(text));
  const share = tokens / sizeOf(whole);
  if (share >= 1) return whole;
  return notes.map(({ text, fence }, i) => {
    const room = sizeOf([whole[i]!]) * share - SEPARATOR_TOKENS;
    return room < LEAST_PIECE ? '' : within(room, text.length, (chars) => fence(truncateHeadTail(text, chars)));
  });
}

function fitTextsTo(texts: readonly string[], tokens: number, whole = -1): string[] {
  const all = texts.join('');
  if (tokensOf(all) <= tokens) return [...texts];
  let chars = Math.floor(all.length * (tokens / tokensOf(all)));
  for (;;) {
    const fitted = cutTexts(texts, chars, whole);
    const used = tokensOf(fitted.join(''));
    if (used <= tokens || chars <= texts.length * LEAST_TEXT_CHARS) return fitted;
    chars = Math.floor(chars * (tokens / used) * 0.97);
  }
}

/** The text at `whole` keeps what the others can spare. */
function cutTexts(texts: readonly string[], chars: number, whole: number): string[] {
  const main = texts[whole];
  if (main === undefined) return fitTexts(texts, chars, -1, LEAST_TEXT_CHARS);
  const others = texts.filter((_, i) => i !== whole);
  const least = others.reduce((sum, text) => sum + Math.min(text.length, LEAST_TEXT_CHARS), 0);
  const forOthers = Math.max(least, Math.min(others.join('').length, Math.floor(chars * OTHERS_SHARE)));
  const kept = truncateHeadTail(main, Math.max(LEAST_TEXT_CHARS, chars - forOthers));
  return fitTexts(others, chars - kept.length, -1, LEAST_TEXT_CHARS).toSpliced(whole, 0, kept);
}

/**
 * The files that came with the question first, cut with the visible mark when they are too long, then earlier ones from
 * new to old as long as they fit whole.
 */
function fitFiles({ shown, leftOut, elsewhere }: ConversationFiles, room: number): ConversationFiles {
  const own = shown.filter(({ isNew }) => isNew);
  const earlier = shown.filter(({ isNew }) => !isNew);
  const sizeOfFiles = (files: Partial<ConversationFiles>) => sizeOf(fenceFiles({ shown: [], leftOut: [], ...files }));
  const newest = (names: readonly string[]) => names.slice(-MAX_LEFT_OUT_NAMED);
  const tokens = room - (elsewhere ? sizeOfFiles({ elsewhere }) : 0);

  const forNames = Math.min(tokens / 4, sizeOfFiles({ leftOut: newest([...leftOut, ...earlier.map(({ name }) => name)]) }));
  const forOwn = tokens - forNames - sizeOfFiles({ shown: own.map((file) => ({ ...file, text: '' })) });
  const texts = forOwn < LEAST_PIECE ? own.map(() => '') : fitTextsTo(own.map(({ text }) => text), forOwn);
  const kept = own.map((file, i) => ({ ...file, text: texts[i]! })).filter(({ text }) => text);
  const gone = own.filter((_, i) => !texts[i]).map(({ name }) => name);
  let free = tokens - sizeOfFiles({ shown: kept });
  for (const file of earlier.reverse()) {
    const size = sizeOfFiles({ shown: [file] });
    if (size > free) gone.unshift(file.name);
    else {
      free -= size;
      kept.unshift(file);
    }
  }
  const named = newest([...leftOut, ...gone]);
  return { shown: kept, leftOut: sizeOfFiles({ leftOut: named }) <= free ? named : [], ...(elsewhere ? { elsewhere } : {}) };
}

const isLess = ({ shown }: ConversationFiles, sent: ConversationFiles): boolean =>
  sent.shown.length < shown.length || isCut(sent.shown.map(({ text }) => text), shown.map(({ text }) => text));

/**
 * Which older turns come along. A server reads only what is new since the last question, but only while the beginning
 * is the same. So turns do not fall out one by one: when their room is full, only the newest half of it stays, and that
 * beginning then holds until it is full again. Which turns those are follows from the conversation alone.
 */
function fitOlderTurns(turns: readonly CarryoverTurn[], usual: number, free: number): { texts: string[]; isLess: boolean } {
  const room = Math.floor(usual / ROOM_STEP) * ROOM_STEP;
  const kept = room * TURNS_KEPT;
  const shorten = (turn: CarryoverTurn, tokens: number): string =>
    within(tokens, turn.text.length, (chars) =>
      sanitizeUntrustedModelOutput(chars >= turn.text.length ? turn.text : shortenTurn(turn, chars)),
    );
  const texts = turns.map((turn) => shorten(turn, kept));
  const sizes = texts.map((text) => tokensOf(text) + tokensOf(TURN_SEPARATOR));
  let start = 0;
  let sum = 0;
  for (const [i, size] of sizes.entries()) {
    sum += size;
    if (sum > room * TURNS_FULL) while (sum > kept && start < i) sum -= sizes[start++]!;
  }
  // A long question leaves less than usual. The next one finds the same beginning again.
  while (sum > free && start < turns.length) sum -= sizes[start++]!;
  const newest = turns.at(-1);
  if (newest && start === turns.length && free > LEAST_PIECE * 2) {
    const text = shorten(newest, free);
    return { texts: text ? [text] : [], isLess: true };
  }
  const all = turns.map(({ text }) => sanitizeUntrustedModelOutput(text));
  return { texts: texts.slice(start).filter(Boolean), isLess: start > 0 || isCut(texts, all) };
}

export function fitIntoRoom(matter: ReadingMatter, room: number, around: AroundQuestion = {}): FittedPrompt {
  let target = room;
  let fitted = build(matter, target, around);
  for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
    const over = tokensOf(fitted.prompt) - room;
    if (over <= 0) break;
    // Not every part gives way when there is less room, so the others give more than what is missing.
    target -= over * 2;
    const next = build(matter, target, around);
    if (next.prompt === fitted.prompt) break;
    fitted = next;
  }
  const { prompt, missed, hasAskedFor } = fitted;
  return { prompt, missed, fits: hasAskedFor && tokensOf(prompt) <= room };
}

/** Whoever comes first gets what the later ones do not need, and always half of what is there. */
const shareOf = (free: number, laterNeed: number): number => Math.max(free / 2, free - laterNeed);

function build(matter: ReadingMatter, room: number, around: AroundQuestion): Omit<FittedPrompt, 'fits'> & { hasAskedFor: boolean } {
  const { question, results, files } = matter;
  const { before = [], behind = [] } = around;
  const missed = new Set<Missed>();
  const fixed = [...before, question, ...matter.before, ...matter.after, ...behind, CUT_NOTE];
  let free = room - sizeOf(fixed.filter(Boolean));
  const take = (sections: string[]): string[] => {
    free = Math.max(0, free - sizeOf(sections));
    return sections;
  };
  const askedFor = around.askedFor?.(Math.floor(free * ASKED_FOR_SHARE)) ?? '';
  if (askedFor) take([askedFor]);

  const texts = [...results.map(({ text }) => text), ...matter.texts];
  const whole = matter.whole === undefined ? results.findIndex((one) => one.whole) : results.length + matter.whole;
  const fenceTexts = (all: string[]) => ({
    ofResults: fenceResults(
      results.map((one, i) => ({ ...one, text: all[i]!, shortened: one.shortened || all[i] !== one.text })),
    ),
    ofTeam: matter.fence(all.slice(results.length)),
  });
  const sizeOfTexts = (all: string[]): number => {
    const { ofResults, ofTeam } = fenceTexts(all);
    return sizeOf([...ofResults, ...ofTeam]);
  };
  const textsNeed = sizeOfTexts(texts);

  const wholeNotes = matter.notes.map(({ text, fence }) => fence(text));
  const notes = fitNotes(matter.notes, Math.min(room * NOTES_SHARE, shareOf(free, sizeOf(fenceFiles(files)) + textsNeed)));
  if (isCut(notes, wholeNotes)) missed.add('notes');
  const sentNotes = take(notes.filter(Boolean));

  const forProject = around.project ? free * PROJECT_SHARE : 0;
  const someFiles = fitFiles(files, shareOf(free - forProject, textsNeed));
  if (isLess(files, someFiles)) missed.add('files');
  const sentFiles = take(fenceFiles(someFiles));

  const fences = sizeOfTexts(texts.map(() => ''));
  const someTexts = fitTextsTo(texts, free - forProject - fences, whole);
  if (isCut(someTexts, texts) || results.some(({ shortened }) => shortened)) missed.add('texts');
  const { ofResults, ofTeam } = fenceTexts(someTexts);
  take([...ofResults, ...ofTeam]);
  // Results that were cut explain the mark themselves.
  const isExplained = ofResults.some((section) => section.includes(ABOUT_MARKS));
  const hasMark = !isExplained && [...sentNotes, ...sentFiles, ...ofTeam].some((section) => section.includes(MARK));

  const usual = (room - sizeOf(sentNotes) - sizeOf(sentFiles)) * (around.project ? TURNS_SHARE_WITH_PROJECT : 1);
  const older = fitOlderTurns(matter.turns, usual, free - forProject - sizeOf([fenceTurns([])]));
  if (older.isLess) missed.add('older');
  const turns = older.texts.length > 0 ? take([fenceTurns(older.texts)]) : [];
  const project = around.project?.(Math.floor(free)) ?? '';
  if (around.project && !project && free < LEAST_PROJECT) missed.add('files');

  const sections = [
    ...[...sentNotes, ...sentFiles, ...turns],
    ...[project, hasMark ? CUT_NOTE : '', askedFor, ...before],
    question,
    ...[...ofResults, ...matter.before, ...ofTeam, ...matter.after, ...behind],
  ];
  const prompt = sections.map((section) => section.trim()).filter(Boolean).join(SECTION_SEPARATOR);
  return { prompt, missed: [...missed], hasAskedFor: !around.askedFor || askedFor !== '' };
}
