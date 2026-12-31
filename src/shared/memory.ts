import { z } from 'zod';
import { splitMentions, type LinkedMention } from './mentions.js';
import { ProviderIdSchema, isBuiltIn, type MessageKind, type ProviderId } from './types.js';
import { agentName } from './wording.js';

/** What the owner wants their AIs to know in every conversation: one sentence each. */
export const MEMORY_LIMITS = {
  /** Characters of one line. */
  line: 200,
  /** Characters of all lines that one AI gets: those for all and those only for it. */
  perAi: 3_000,
  /** Suggestions that wait for the owner at the same time. */
  waiting: 5,
  /** New suggestions in one day. */
  perDay: 3,
  keepWaitingDays: 14,
  /** After so many in a row without a yes the app stops suggesting. */
  noesUntilOff: 3,
  /** Characters of a question that is searched. A longer one was more likely pasted than typed. */
  question: 1_000,
  /** The most that the lines take of the room of a linked AI. */
  smallRoomShare: 0.1,
} as const;

export interface MemoryLine {
  id: string;
  /** Null: for all AIs. */
  agent: ProviderId | null;
  text: string;
  /** Typed on the page, taken from a message of the owner, or suggested and agreed to. */
  cameFrom: 'written' | 'message' | 'suggested';
  /** Null with `message` and `suggested`: that conversation was deleted. */
  threadId: string | null;
  threadTitle: string | null;
  messageId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A sentence of the owner that waits for a yes or a no. */
export interface MemorySuggestion {
  id: string;
  runId: string;
  threadId: string;
  threadTitle: string;
  agent: ProviderId | null;
  text: string;
  createdAt: number;
}

export interface MemoryView {
  /** Oldest first. */
  lines: MemoryLine[];
  waiting: MemorySuggestion[];
  /** Whether the app may suggest things to remember. */
  suggests: boolean;
  /** To how many sentences the owner said no. The sentences themselves are not kept. */
  refused: number;
}

export const EMPTY_MEMORY: MemoryView = { lines: [], waiting: [], suggests: false, refused: 0 };

/** Answer to a line that was saved. `offer`: the one time that the app offers to suggest things. */
export interface SavedLine {
  line: MemoryLine;
  offer?: true;
}

/** What holds after an answer to a suggestion, also when another device was faster. */
export interface SuggestionAnswer {
  state: 'waiting' | 'yes' | 'no';
  /** With `yes`, unless it was deleted since. */
  line?: MemoryLine;
  /** This no was the third in a row, so the app does not suggest any more. */
  stopped?: true;
}

/** The texts that one AI gets with the next question, word for word. */
export interface GoesAlong {
  parts: { title: string; text: string }[];
  /** Lines that do not fit into the room of a linked AI. */
  leftOut: number;
  /** The conversation has a workspace, and the owner has not let in what is known about them. */
  staysOut?: true;
}

/** Chosen by the device, so that a request it repeats does not make a second line. */
export const MemoryIdSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);

/** Longer than allowed is refused with a sentence of its own, so this only keeps away what nobody types. */
const TextSchema = z.string().max(20_000);

export const SaveLineSchema = z.object({
  text: TextSchema,
  agent: ProviderIdSchema.nullable(),
  /** `updatedAt` of the line that was changed, or null for a new one. */
  basedOn: z.number().int().nullable(),
  /** The message of the owner that it was taken from. */
  from: z.object({ threadId: z.string().min(1).max(128), messageId: z.string().min(1).max(128) }).optional(),
  /** Undo of a delete: the line comes back with its day and where it came from. */
  was: z.object({ cameFrom: z.enum(['written', 'message', 'suggested']), createdAt: z.number().int().positive() }).optional(),
});
export type SaveLine = z.input<typeof SaveLineSchema>;

export const AnswerSuggestionSchema = z.discriminatedUnion('act', [
  z.object({ act: z.literal('yes'), text: TextSchema.optional(), agent: ProviderIdSchema.nullable().optional() }),
  z.object({ act: z.literal('no') }),
  /** Takes back either answer, for an hour. */
  z.object({ act: z.literal('back') }),
]);
export type AnswerSuggestion = z.input<typeof AnswerSuggestionSchema>;

export const SuggestsSchema = z.object({ on: z.boolean() });

/** One sentence on one line. */
export const tidyLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The same sentence with other blanks, quotation marks or capitals looks the same here. */
export const comparable = (text: string): string =>
  tidyLine(text.normalize('NFC'))
    .replace(/[‘’‚‛`´]/g, "'")
    .replace(/[“”„‟«»‹›]/g, '"')
    .toLowerCase();

export const sameWords = (a: string, b: string): boolean => comparable(a) === comparable(b);

const oldestFirst = <T extends Pick<MemoryLine, 'createdAt'>>(lines: readonly T[]): T[] =>
  [...lines].sort((a, b) => a.createdAt - b.createdAt);

type LineFor = Pick<MemoryLine, 'agent' | 'createdAt'>;

/** What one AI gets: first the lines for all, then those only for it, each oldest first. */
export const linesFor = <T extends LineFor>(lines: readonly T[], agent: ProviderId): T[] => [
  ...oldestFirst(lines.filter((line) => line.agent === null)),
  ...oldestFirst(lines.filter((line) => line.agent === agent)),
];

const charsOf = (lines: readonly Pick<MemoryLine, 'text'>[]): number =>
  lines.reduce((sum, { text }) => sum + text.length, 0);

/** Characters that one AI gets. Null: an AI with no lines of its own. */
export const charsFor = (lines: readonly Pick<MemoryLine, 'agent' | 'text'>[], agent: ProviderId | null): number =>
  charsOf(lines.filter((line) => line.agent === null || line.agent === agent));

/**
 * Whose memory is fullest, and how full. A line for all counts for every AI, so this one decides whether another fits.
 * Null as agent: nobody has a line of its own.
 */
export function fullest(lines: readonly Pick<MemoryLine, 'agent' | 'text'>[]): { agent: ProviderId | null; chars: number } {
  let most = { agent: null as ProviderId | null, chars: charsFor(lines, null) };
  for (const { agent } of lines) {
    const chars = agent ? charsFor(lines, agent) : 0;
    if (chars > most.chars) most = { agent, chars };
  }
  return most;
}

/**
 * Whom a sentence is for when it begins with one of them: "Grok, always keep it short." or "@grok always keep it short".
 * A name anywhere else says nothing, so everything else is for all. `agents`: those that are there.
 */
export function addressedTo(
  text: string,
  agents: readonly ProviderId[],
  linked: readonly LinkedMention[] = [],
): ProviderId | null {
  const called = splitMentions(text, linked).agents;
  if (called.length > 0) return called.length === 1 && agents.includes(called[0]!) ? called[0]! : null;
  const namesOf = (id: ProviderId) => [
    agentName(id),
    isBuiltIn(id) ? id : (linked.find((mention) => mention.id === id)?.short ?? ''),
  ];
  /** What stands behind the name that a sentence begins with. */
  const behindName = (sentence: string, id: ProviderId): string | undefined =>
    namesOf(id)
      .map(comparable)
      .filter((name) => name !== '' && sentence.startsWith(name) && !/^[\p{L}\p{N}]/u.test(sentence.slice(name.length)))
      // "qwen-2" also begins with "Qwen".
      .sort((a, b) => b.length - a.length)
      .map((name) => sentence.slice(name.length))[0];

  const sentence = comparable(text);
  const agent = agents.find((id) => /^ ?[,:]/.test(behindName(sentence, id) ?? ''));
  // "Claude, Grok, please keep it short." is for both, and there is no choice for that.
  const rest = agent && behindName(sentence, agent)!.replace(/^[ ,:]+/, '');
  return agent && !agents.some((id) => id !== agent && behindName(rest!, id) !== undefined) ? agent : null;
}

const WITHOUT_LINES: ReadonlySet<MessageKind> = new Set(['team_answer', 'prompt', 'interjection']);

/** Which turns get the lines: everybody who writes, prepares or checks, but not the answer to a question of a teammate. */
export const getsLines = (kind: MessageKind): boolean => !WITHOUT_LINES.has(kind);

/** "1 thing", "7 things" */
export const countThings = (count: number): string => `${count.toLocaleString('en')} ${count === 1 ? 'thing' : 'things'}`;

/** "The memory for Grok is full (2,940 of 3,000 characters). Delete something first." */
export function describeFull(agent: ProviderId | null, chars: number): string {
  const whose = agent ? `The memory for ${agentName(agent)}` : 'The memory';
  const n = (value: number) => value.toLocaleString('en');
  return `${whose} is full (${n(chars)} of ${n(MEMORY_LIMITS.perAi)} characters). Delete something first.`;
}

export const MEMORY_FILE_NAME = 'What your AIs remember.md';

export const TOO_LONG = `One line can have at most ${MEMORY_LIMITS.line} characters. Make it shorter.`;
export const CHANGED_ELSEWHERE = 'This was changed on another device.';
