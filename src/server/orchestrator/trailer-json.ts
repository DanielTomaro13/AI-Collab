import { z } from 'zod';
import { linkedOnes } from '../../shared/linked.js';
import {
  PROVIDER_IDS,
  DecisionOptionSchema,
  ProviderIdSchema,
  isBuiltIn,
  TeamPlanSchema,
  TeamPlanSubtaskSchema,
  TeamReviewSchema,
  type ProviderId,
} from '../../shared/types.js';
import { agentName, promptName } from '../../shared/wording.js';

const PlanQuestionSchema = TeamPlanSchema.shape.questions.unwrap().element;
const FileProblemSchema = TeamReviewSchema.shape.files.unwrap().element;

// =============================================================================
// Reading: string-aware object scanner with JSON repair
// =============================================================================

interface ReadResult {
  /** Index just past the closing brace, or where reading stopped when `value` is undefined. */
  end: number;
  value: Record<string, unknown> | undefined;
}

const WHITESPACE = /\s/;
const WORD_CHAR = /[A-Za-z0-9_$.+%-]/;
const FENCE_CHARS = '`~';

function skipWhitespace(text: string, from: number, limit: number): number {
  let i = from;
  while (i < limit && WHITESPACE.test(text[i]!)) i += 1;
  return i;
}

/** `indexOf` that reads no further than `limit`. */
function indexBefore(text: string, needle: string, from: number, limit: number): number {
  const at = text.slice(from, limit).indexOf(needle);
  return at === -1 ? -1 : from + at;
}

function isCommentStart(text: string, i: number): boolean {
  return text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*');
}

/** A quotation mark ends a string only when JSON punctuation follows it. */
function isStringEnd(text: string, afterQuote: number, limit: number): boolean {
  const i = skipWhitespace(text, afterQuote, limit);
  return i >= limit || ',:}]'.includes(text[i]!) || isCommentStart(text, i);
}

/** Reads the string literal at `start` as strict JSON; `json` is null when it never ends. */
function readString(
  text: string,
  start: number,
  limit: number,
  multiline: boolean,
): { end: number; json: string | null } {
  const quote = text[start]!;
  const out: string[] = ['"'];
  let copied = start + 1;
  let i = start + 1;
  const replace = (length: number, replacement: string) => {
    out.push(text.slice(copied, i), replacement);
    i += length;
    copied = i;
  };

  while (i < limit) {
    const ch = text[i]!;
    if (ch === '\\') {
      const next = text[i + 1] ?? '';
      if (next !== '' && '"\\/bfnrt'.includes(next)) i += 2;
      else if (next === 'u' && /^[0-9a-f]{4}$/i.test(text.slice(i + 2, i + 6))) i += 6;
      else if (next === "'") replace(2, "'");
      else replace(1, '\\\\');
    } else if (ch === quote && isStringEnd(text, i + 1, limit)) {
      out.push(text.slice(copied, i), '"');
      return { end: i + 1, json: out.join('') };
    } else if (ch === '"') {
      replace(1, '\\"');
    } else if (ch < ' ') {
      if (!multiline && (ch === '\n' || ch === '\r')) break;
      replace(1, JSON.stringify(ch).slice(1, -1));
    } else {
      i += 1;
    }
  }
  return { end: Math.min(i, limit), json: null };
}

/** Unquoted literals: JSON and Python constants, loosely written numbers, bare keys. */
function wordToJson(word: string): string {
  if (word === 'true' || word === 'True') return 'true';
  if (word === 'false' || word === 'False') return 'false';
  if (word === 'null' || word === 'None' || word === 'undefined' || word === 'NaN') return 'null';
  const asNumber = Number(word);
  return Number.isFinite(asNumber) ? String(asNumber) : JSON.stringify(word);
}

/**
 * Reads the JSON object that opens at `start`, tolerating trailing commas, comments,
 * single quotes, bare keys, raw line breaks, and unescaped quotation marks in strings.
 * Braces and fences inside strings are ignored. Runs in one forward pass and stops at
 * the first character that cannot belong to a JSON object.
 */
function readObject(text: string, start: number, limit: number, multiline: boolean): ReadResult {
  const out: string[] = [];
  const open: string[] = [];
  // Last significant token: an opening bracket, ',', ':', or 'v' for a finished value or key.
  let prev = ':';
  let i = start;

  while (i < limit) {
    const ch = text[i]!;
    const expectsToken = prev !== 'v';
    if (WHITESPACE.test(ch)) {
      i += 1;
    } else if (isCommentStart(text, i)) {
      const closer = text[i + 1] === '*' ? '*/' : '\n';
      const at = indexBefore(text, closer, i + 2, limit);
      if (at === -1) return { end: limit, value: undefined };
      i = at + closer.length;
    } else if (ch === '{' || ch === '[') {
      if (!expectsToken || prev === '{') break;
      open.push(ch);
      out.push(ch);
      prev = ch;
      i += 1;
    } else if (ch === '}' || ch === ']') {
      if (open.pop() !== (ch === '}' ? '{' : '[')) break;
      if (prev === ',') out.pop();
      out.push(ch);
      prev = 'v';
      i += 1;
      if (open.length === 0) return { end: i, value: parseObject(out.join('')) };
    } else if (ch === ',' || ch === ':') {
      if (prev !== 'v') break;
      out.push(ch);
      prev = ch;
      i += 1;
    } else if (expectsToken && (ch === '"' || ch === "'")) {
      const str = readString(text, i, limit, multiline);
      if (str.json === null) return { end: str.end, value: undefined };
      out.push(str.json);
      prev = 'v';
      i = str.end;
    } else if (expectsToken && WORD_CHAR.test(ch)) {
      let end = i + 1;
      while (end < limit && WORD_CHAR.test(text[end]!)) end += 1;
      out.push(wordToJson(text.slice(i, end)));
      prev = 'v';
      i = end;
    } else {
      break;
    }
  }
  return { end: i, value: undefined };
}

function parseObject(json: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// =============================================================================
// Locating: tagged trailer blocks and loose objects
// =============================================================================

/** Part of a reply to remove from the displayed text, including any surrounding fence. */
interface TextSpan {
  start: number;
  end: number;
}

export interface LooseObject extends TextSpan {
  fenced: boolean;
  rawJson: string;
  value: Record<string, unknown>;
}

export interface TrailerBlock extends TextSpan {
  /** Lower-case trailer tag. */
  tag: string;
  /** Null, like `value`, when the block could not be read as a JSON object. */
  rawJson: string | null;
  value: Record<string, unknown> | null;
}

/** Characters one extraction may re-read after dead ends, per character of input. */
const REREAD_FACTOR = 8;
/** How far past an object its closing fence is looked for when something else follows it. */
const CLOSING_FENCE_WINDOW = 300;
const MAX_BLOCK_PREFIX = 200;
const LABEL_WINDOW = 40;

const TRAILER_TAG = /ai-collab-(?:verdict|plan|review|notes|remember)(?![A-Za-z0-9_-])/gi;
const LINE_START_TRAILER = /(?<![^\n])[ \t]*(?:```+|~~~+)[ \t]*(?:json[ \t]+)?ai-collab-/gi;
/** A fence after nothing but quote and list markers: lead, fence run, rest of the line. */
const LINE_START_FENCE = /(?<![^\n])([ \t>]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)?)(```+|~~~+)([^\n]*)/g;
const LINE_LEAD = /(?:^|\n)([ \t>]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)?)$/;

/** End of the fence run at `index`, or -1 when fewer than three fence characters are there. */
function fenceRunEnd(text: string, index: number, limit: number): number {
  const ch = text[index];
  if (ch === undefined || !FENCE_CHARS.includes(ch)) return -1;
  let end = index + 1;
  while (end < limit && text[end] === ch) end += 1;
  return end - index >= 3 ? end : -1;
}

/** Start of the fence run ending just before `index`, or -1. */
function fenceRunStart(text: string, index: number): number {
  const ch = text[index - 1];
  if (ch === undefined || !FENCE_CHARS.includes(ch)) return -1;
  let start = index - 1;
  while (start > 0 && text[start - 1] === ch) start -= 1;
  return index - start >= 3 ? start : -1;
}

/**
 * Finds the end of the fence that closes a block opened before `from`, or -1. Fences with
 * a language name open a nested block; a fence at the end of a JSON string closes nothing.
 */
function findClosingFence(text: string, from: number, limit: number): number {
  let depth = 0;
  let i = from;
  while (i < limit) {
    if (!FENCE_CHARS.includes(text[i]!)) {
      i += 1;
      continue;
    }
    const runEnd = fenceRunEnd(text, i, limit);
    if (runEnd === -1) {
      i += 1;
      continue;
    }
    const next = runEnd < limit ? text[runEnd]! : '\n';
    if (/[A-Za-z]/.test(next)) depth += 1;
    else if (depth > 0) depth -= 1;
    else if (WHITESPACE.test(next)) return runEnd;
    i = runEnd;
  }
  return -1;
}

/** Extends the span of an object that ends at `end` over the closing fence that follows it. */
function endAfterClosingFence(text: string, end: number, limit: number): number {
  let i = end;
  let objectEnd = end;
  while (i < limit && (WHITESPACE.test(text[i]!) || '}],;'.includes(text[i]!))) {
    i += 1;
    if (!WHITESPACE.test(text[i - 1]!)) objectEnd = i;
  }
  const runEnd = fenceRunEnd(text, i, limit);
  if (runEnd !== -1 && !/[A-Za-z]/.test(text[runEnd] ?? '')) return runEnd;
  const windowEnd = Math.min(limit, end + CLOSING_FENCE_WINDOW);
  const nextOpener = text.slice(end, windowEnd).search(/(?:```|~~~)[A-Za-z]/);
  const closing = findClosingFence(text, end, nextOpener === -1 ? windowEnd : end + nextOpener);
  return closing === -1 ? objectEnd : closing;
}

/**
 * Returns a function that tells whether a code block is open at `to`. Fences before `from`
 * belong to removed blocks and are skipped, so call it for every opening, in order.
 */
function trackCodeBlocks(text: string): (from: number, to: number) => boolean {
  const fences = [...text.matchAll(LINE_START_FENCE)];
  let next = 0;
  let open = '';
  return (from, to) => {
    for (; next < fences.length; next += 1) {
      const [, lead = '', run = '', info = ''] = fences[next]!;
      const at = fences[next]!.index + lead.length;
      if (at >= to) break;
      if (at < from) continue;
      if (open !== '') {
        if (run.startsWith(open) && info.trim() === '') open = '';
      } else if (!info.includes('`')) {
        open = run;
      }
    }
    return open !== '';
  };
}

interface BlockOpening {
  start: number;
  bodyStart: number;
  fenced: boolean;
  /** The fence follows other text on its line, so the tag may only be mentioned there. */
  inline: boolean;
}

/** Decides whether the tag at `index` opens a trailer block or is only mentioned in prose. */
function readOpening(text: string, index: number, tagEnd: number, limit: number): BlockOpening | null {
  const beforeTag = text.slice(Math.max(0, index - LABEL_WINDOW), index);
  const gap = /(?:json\s+|[ \t]*)$/i.exec(beforeTag)?.[0].length ?? 0;
  if (fenceRunEnd(text, tagEnd, limit) !== -1) return null;
  const fenceStart = fenceRunStart(text, index - gap);
  if (fenceStart !== -1) {
    const lead = LINE_LEAD.exec(text.slice(Math.max(0, fenceStart - LABEL_WINDOW), fenceStart))?.[1];
    if (lead !== undefined) {
      return { start: fenceStart - lead.length, bodyStart: tagEnd, fenced: true, inline: false };
    }
    const bodyStart = skipWhitespace(text, tagEnd, limit);
    return bodyStart === text.length || text[bodyStart] === '{'
      ? { start: fenceStart, bodyStart, fenced: true, inline: true }
      : null;
  }

  const label = /(?:^|\n)([ \t>#*_`]*)$/.exec(beforeTag)?.[1];
  if (label === undefined || (index > LABEL_WINDOW && label.length === LABEL_WINDOW)) return null;
  let i = tagEnd;
  while (i < limit && ' \t*_`:'.includes(text[i]!)) i += 1;
  i = skipWhitespace(text, i, limit);
  const runEnd = fenceRunEnd(text, i, limit);
  if (runEnd !== -1) {
    const info = /^[ \t]*(?:json)?/i.exec(text.slice(runEnd, runEnd + 20))?.[0].length ?? 0;
    i = skipWhitespace(text, runEnd + info, limit);
  }
  return text[i] === '{'
    ? { start: index - label.length, bodyStart: i, fenced: runEnd !== -1, inline: false }
    : null;
}

/** Index of the object that forms the block body, or -1 when the body is something else. */
function findBodyObject(text: string, bodyStart: number, limit: number): number {
  const prefix = text.slice(bodyStart, Math.min(limit, bodyStart + MAX_BLOCK_PREFIX));
  const brace = prefix.indexOf('{');
  if (brace === -1 || /["`[\]]/.test(prefix.slice(0, brace))) return -1;
  return bodyStart + brace;
}

/** Finds every trailer block in order, readable or not. */
export function findTrailerBlocks(text: string): TrailerBlock[] {
  const tags = [...text.matchAll(TRAILER_TAG)];
  if (tags.length === 0) return [];
  const boundaries = [...text.matchAll(LINE_START_TRAILER)].map((m) => m.index);
  const isInCodeBlock = trackCodeBlocks(text);

  const blocks: TrailerBlock[] = [];
  let reread = text.length * REREAD_FACTOR;
  let pos = 0;
  let boundary = 0;
  for (const tag of tags) {
    if (tag.index < pos) continue;
    const tagEnd = tag.index + tag[0].length;
    while (boundary < boundaries.length && boundaries[boundary]! <= tag.index) boundary += 1;
    const limit = boundaries[boundary] ?? text.length;
    const opening = readOpening(text, tag.index, tagEnd, limit);
    if (!opening) continue;
    const inCodeBlock = isInCodeBlock(pos, opening.start);

    const objectStart = findBodyObject(text, opening.bodyStart, limit);
    const read = objectStart !== -1 && reread > 0 ? readObject(text, objectStart, limit, true) : null;
    let end: number;
    if (read?.value) {
      end = opening.fenced ? endAfterClosingFence(text, read.end, limit) : read.end;
    } else {
      if (read) reread -= read.end - objectStart;
      // Source code that mentions the tag, not a trailer that went wrong.
      if (opening.inline && inCodeBlock) continue;
      const closing = opening.fenced
        ? findClosingFence(text, opening.bodyStart, limit)
        : indexBefore(text, '\n\n', opening.bodyStart, limit);
      end = closing === -1 ? limit : closing;
    }
    blocks.push({
      tag: tag[0].toLowerCase(),
      start: opening.start,
      end,
      rawJson: read?.value ? text.slice(objectStart, read.end) : null,
      value: read?.value ?? null,
    });
    pos = end;
  }
  return blocks;
}

/** Finds the outermost JSON objects that carry no trailer tag, in order. */
export function findLooseObjects(text: string): LooseObject[] {
  const found: LooseObject[] = [];
  let reread = text.length * REREAD_FACTOR;
  let openFence: TextSpan | null = null;
  let scanned = 0;
  let pos = text.indexOf('{');
  while (pos !== -1 && reread > 0) {
    while (scanned < pos) {
      const runEnd = fenceRunEnd(text, scanned, text.length);
      if (runEnd !== -1) {
        const named = /[A-Za-z]/.test(text[runEnd] ?? '');
        openFence = openFence && !named ? null : { start: scanned, end: runEnd };
      }
      scanned = runEnd === -1 ? scanned + 1 : runEnd;
    }
    const fence: TextSpan | null =
      openFence && pos - openFence.end <= LABEL_WINDOW && /^[ \t]*[\w-]*\s*$/.test(text.slice(openFence.end, pos))
        ? openFence
        : null;

    const read = readObject(text, pos, text.length, fence !== null);
    if (!read.value) {
      reread -= read.end - pos;
      pos = text.indexOf('{', pos + 1);
      continue;
    }
    const end = fence ? endAfterClosingFence(text, read.end, text.length) : read.end;
    found.push({
      fenced: fence !== null,
      start: fence?.start ?? pos,
      end,
      rawJson: text.slice(pos, read.end),
      value: read.value,
    });
    if (fence) openFence = null;
    scanned = end;
    pos = text.indexOf('{', end);
  }
  return found;
}

/** A last line such as "Notes block:", which announces a block that is taken out. */
const DANGLING_ANNOUNCEMENT = /\n[^\n]{0,60}\b(?:block|trailer|json)\b[^\n]{0,20}:[*_ \t]*$/i;

/** Removes the given ordered spans, leaving one blank line where text remains on both sides. */
export function removeSpans(text: string, spans: readonly TextSpan[]): string {
  if (spans.length === 0) return text;
  const parts: string[] = [];
  let pos = 0;
  for (const span of spans) {
    parts.push(text.slice(pos, span.start));
    pos = span.end;
  }
  parts.push(text.slice(pos));
  if (!parts.at(-1)!.trim()) {
    parts.splice(-2, 1, parts.at(-2)!.trimEnd().replace(DANGLING_ANNOUNCEMENT, ''));
  }
  return parts
    .map((part, i) => (i === 0 ? part.trimEnd() : i === parts.length - 1 ? part.trimStart() : part.trim()))
    .filter((part) => part.length > 0)
    .join('\n\n')
    .trim();
}

// =============================================================================
// Normalising: schema-driven coercion
// =============================================================================

/** Names the app itself uses for a provider. Anything else is not a provider. */
const PROVIDER_ALIASES = new Map<string, ProviderId>([
  ...PROVIDER_IDS.map((id): [string, ProviderId] => [id, id]),
  ['agy', 'antigravity'],
  ['gemini', 'antigravity'],
  ['google antigravity', 'antigravity'],
  ['chatgpt', 'codex'],
  ['openai', 'codex'],
  ['gpt', 'codex'],
]);

/** What the linked AIs of a run may be called in a trailer, in small letters. */
export type AgentAliases = ReadonlyMap<string, ProviderId>;

/** Only those who take part count, so a trailer cannot bring in anybody else. */
export const aliasesOf = (participants: Iterable<ProviderId>): AgentAliases =>
  new Map(
    linkedOnes(participants).flatMap((id) =>
      [agentName(id), promptName(id)].map((name): [string, ProviderId] => [name.toLowerCase(), id]),
    ),
  );

const NO_ALIASES: AgentAliases = new Map();

const FIELD_ALIASES: Record<string, readonly string[]> = {
  owner: ['agent', 'assignee', 'assignedto'],
  title: ['name'],
  instructions: ['instruction', 'description', 'task'],
  dependsOn: ['dependencies'],
  patch: ['content', 'text'],
  patchedSections: ['patches', 'sectionpatches'],
  path: ['file', 'filename', 'filepath'],
  problem: ['issue', 'finding', 'description', 'details', 'message', 'comment'],
  top_risk: ['risk'],
  recommended_action: ['recommendation'],
};

const ENUM_ALIASES: Record<string, Record<string, string>> = {
  stance: { keep: 'kept', maintained: 'kept', revise: 'revised', merge: 'merged' },
  execution: { single: 'solo' },
};

const PLACEHOLDERS = new Set(['', 'none', 'null', 'n/a', 'na', 'undefined', '...', '…']);
/** Longer limits get an explicit truncation note; shorter ones a plain ellipsis. */
const NOTED_TRUNCATION_MIN = 1000;
const TRUNCATION_NOTE_ROOM = 40;

/** An entry as the example in the prompt has it. A small model can repeat that, and then nothing was said. */
const isLeftOut = (value: unknown): boolean =>
  typeof value === 'string' && /^(?:[\w-]{1,20}:)?\s*(?:\.{3}|…)$/.test(value.trim());

/** What was said besides the example. No trailer is `levels` deep. */
function withoutExample(value: unknown, levels = 8): unknown {
  const inner = (entry: unknown): unknown => withoutExample(entry, levels - 1);
  if (levels === 0) return value;
  if (Array.isArray(value)) return value.filter((entry) => !isLeftOut(entry)).map(inner);
  if (!isPlainObject(value)) return value;
  const said = Object.entries(value).filter(([, entry]) => !isLeftOut(entry));
  const { goal, execution } = value;
  // That one agent is enough was said all the same.
  if (isLeftOut(goal) && /^(?:solo|single)$/i.test(String(execution))) said.push(['goal', 'One good answer']);
  return Object.fromEntries(said.map(([name, entry]) => [name, inner(entry)]));
}

const canonical = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, '');

const isPlaceholder = (value: unknown) =>
  typeof value === 'string' && value.length < 12 && PLACEHOLDERS.has(value.trim().toLowerCase());

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const noted = max >= NOTED_TRUNCATION_MIN;
  const kept = text.slice(0, max - (noted ? TRUNCATION_NOTE_ROOM : 1)).replace(/[\uD800-\uDBFF]$/, '');
  return noted ? `${kept}\n[...truncated ${text.length - kept.length} chars...]` : `${kept}…`;
}

function arrayLimit(schema: z.ZodArray, check: 'min_length' | 'max_length'): number | undefined {
  for (const entry of schema.def.checks ?? []) {
    const def = entry._zod.def as { check: string; minimum?: number; maximum?: number };
    if (def.check === check) return def.minimum ?? def.maximum;
  }
  return undefined;
}

/** Converts `value` towards `schema`. Returns undefined when nothing usable is left. */
const namesAgent = (schema: unknown): boolean => schema === ProviderIdSchema;
const isChoice = (schema: unknown): boolean => schema instanceof z.ZodEnum || namesAgent(schema);

function coerceAgent(value: unknown, field: string, aliases: AgentAliases): string | undefined {
  if (typeof value !== 'string') return undefined;
  const written = value.trim().toLowerCase();
  // Dissenters may be named by the label their draft carried in the prompt.
  const name = field === 'dissent_by' ? written.replace(/_round[12]$/, '') : written;
  return PROVIDER_ALIASES.get(name) ?? aliases.get(name);
}

function coerce(schema: unknown, value: unknown, field: string, aliases: AgentAliases): unknown {
  if (value === undefined || value === null) return undefined;
  if (schema instanceof z.ZodOptional) {
    return isPlaceholder(value) ? undefined : coerce(schema.unwrap(), value, field, aliases);
  }
  if (schema instanceof z.ZodDefault) return coerce(schema.unwrap(), value, field, aliases);
  if (schema instanceof z.ZodString) return coerceString(schema, value);
  if (schema instanceof z.ZodNumber) return coerceNumber(schema, value);
  if (schema instanceof z.ZodBoolean) return coerceBoolean(value);
  if (namesAgent(schema)) return coerceAgent(value, field, aliases);
  if (schema instanceof z.ZodEnum) return coerceEnum(schema, value, field);
  if (schema instanceof z.ZodArray) return coerceArray(schema, value, field, aliases);
  if (schema instanceof z.ZodObject) return isPlainObject(value) ? coerceObject(schema, value, { aliases }) : undefined;
  return value;
}

function coerceString(schema: z.ZodString, value: unknown): string | undefined {
  let text: string;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number') text = String(value);
  else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) text = value.join('\n');
  else return undefined;
  if ((schema.minLength ?? 0) > 0 && text.trim().length === 0) return undefined;
  return schema.maxLength === null ? text : shorten(text, schema.maxLength);
}

function coerceNumber(schema: z.ZodNumber, value: unknown): number | undefined {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && value.trim().length > 0) {
    const percent = value.trim().endsWith('%');
    n = Number(percent ? value.trim().slice(0, -1) : value) / (percent ? 100 : 1);
  } else {
    return undefined;
  }
  const isRatio = schema.minValue === 0 && schema.maxValue === 1;
  // 10-100 can only be a percentage; 1-10 could be either scale, so it is not used.
  if (isRatio && n >= 10 && n <= 100) n /= 100;
  const inRange = n >= (schema.minValue ?? -Infinity) && n <= (schema.maxValue ?? Infinity);
  return Number.isFinite(n) && inRange ? n : undefined;
}

function coerceBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const word = String(value).trim().toLowerCase();
  if (word === 'true' || word === 'yes' || word === '1') return true;
  if (word === 'false' || word === 'no' || word === '0') return false;
  return undefined;
}

function coerceEnum(schema: z.ZodEnum, value: unknown, field: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const word = canonical(value);
  const exact = schema.options.find((option) => canonical(String(option)) === word);
  if (exact !== undefined) return String(exact);
  const aliases = ENUM_ALIASES[field];
  return aliases && Object.hasOwn(aliases, word) ? aliases[word] : undefined;
}

function coerceArray(
  schema: z.ZodArray,
  value: unknown,
  field: string,
  aliases: AgentAliases,
): unknown[] | undefined {
  const element: unknown = schema.element;
  let items: unknown[];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string' && isChoice(element)) items = value.split(',');
  else items = [value];

  const usable: unknown[] = [];
  const max = arrayLimit(schema, 'max_length') ?? Infinity;
  for (const [index, entry] of items.entries()) {
    if (usable.length >= max) break;
    if (isPlaceholder(entry)) continue;
    const item = element === FileProblemSchema && typeof entry === 'string' ? { problem: entry } : entry;
    const coerced =
      element instanceof z.ZodObject && isPlainObject(item)
        ? coerceObject(element, item, { index, aliases })
        : coerce(element, item, field, aliases);
    if (coerced === undefined) continue;
    if (isChoice(element) && usable.includes(coerced)) continue;
    usable.push(coerced);
  }
  return usable.length >= (arrayLimit(schema, 'min_length') ?? 0) ? usable : undefined;
}

function listsItems(value: unknown): boolean {
  const items: unknown[] = Array.isArray(value) ? value : [value];
  return items.some((item) => item !== undefined && item !== null && !isPlaceholder(item));
}

function coerceObject(
  schema: z.ZodObject,
  value: Record<string, unknown>,
  { index = 0, deriveMissing = true, aliases }: { index?: number; deriveMissing?: boolean; aliases: AgentAliases },
): Record<string, unknown> | undefined {
  const byName = new Map<string, unknown>();
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== null && !byName.has(canonical(key))) byName.set(canonical(key), entry);
  }

  const result: Record<string, unknown> = {};
  let lostSubtasks = false;
  for (const [field, fieldSchema] of Object.entries(schema.shape)) {
    const names = [canonical(field), ...(FIELD_ALIASES[field] ?? [])];
    const exact = Object.hasOwn(value, field) ? value[field] : undefined;
    const raw = exact ?? byName.get(names.find((name) => byName.has(name)) ?? '');
    const coerced = coerce(fieldSchema, raw, field, aliases);
    if (coerced !== undefined) result[field] = coerced;
    if (schema === (TeamPlanSchema as z.ZodObject) && field === 'subtasks') {
      lostSubtasks = listsItems(raw) && !listsItems(coerced);
    }
  }

  // A team plan none of whose subtasks can be used no longer says who does what.
  if (lostSubtasks && result.execution !== 'solo') return undefined;
  if (Object.keys(result).length === 0) return undefined;
  if (deriveMissing) fillDerivable(schema, result, index);
  for (const [field, fieldSchema] of Object.entries(schema.shape)) {
    if (result[field] === undefined && !(fieldSchema as z.ZodType).safeParse(undefined).success) return undefined;
  }
  return result;
}

/**
 * Fills required fields whose value follows from the rest of the object. Fields that
 * carry a decision (`owner`, `stance`, `consensus`) are never filled in.
 */
function fillDerivable(schema: unknown, result: Record<string, unknown>, index: number): void {
  if (schema === TeamPlanSubtaskSchema) {
    const source = result.title ?? result.instructions;
    if (typeof source !== 'string') return;
    result.id ??= `task-${index + 1}`;
    result.title ??= shorten(source.trim().split('\n')[0]!, 160);
    result.instructions ??= source;
    result.role ??= 'Specialist';
  } else if (schema === DecisionOptionSchema) {
    result.id ??= `option-${index + 1}`;
  } else if (schema === PlanQuestionSchema) {
    result.id ??= `q${index + 1}`;
  } else if (schema === FileProblemSchema) {
    // A problem that does not say where it is still counts as one.
    result.path ??= 'a file';
  } else if (schema === TeamPlanSchema) {
    const subtasks = (result.subtasks ?? []) as Array<{ title: string }>;
    if (subtasks.length === 0) return;
    result.execution ??= 'team';
    result.goal ??= shorten(subtasks.map((s) => s.title).join('; '), 600);
  } else if (schema === TeamReviewSchema) {
    result.criticalGap ??= false;
  }
}

/**
 * Whether the required fields are named and valued exactly as in `schema`. JSON without a
 * trailer tag may be a sample from the answer, so it has to look like the trailer as it is.
 */
export function hasExactRequiredFields(value: Record<string, unknown>, schema: unknown): boolean {
  if (!(schema instanceof z.ZodObject)) return false;
  return Object.entries(schema.shape).every(([field, fieldSchema]) => {
    const type = fieldSchema as z.ZodType;
    if (type.safeParse(undefined).success) return true;
    const own = Object.hasOwn(value, field) ? value[field] : undefined;
    return type instanceof z.ZodString ? typeof own === 'string' : type.safeParse(own).success;
  });
}

/**
 * Validates a trailer object after normalising it: null and unusable optional fields are
 * dropped, casing and known aliases are mapped, over-long strings and lists are shortened,
 * and list items that stay invalid are removed one by one. `writer`: one of the four never only repeats the example.
 */
export function normalizeTrailer<T>(
  written: Record<string, unknown>,
  schema: z.ZodType<T>,
  { deriveMissing, aliases = NO_ALIASES, writer }: { deriveMissing: boolean; aliases?: AgentAliases; writer?: ProviderId },
): T | null {
  if (!(schema instanceof z.ZodObject)) return null;
  const value = writer && isBuiltIn(writer) ? written : (withoutExample(written) as typeof written);
  const entries = Object.values(value);
  const candidates = [value, ...(entries.length === 1 && isPlainObject(entries[0]) ? [entries[0]] : [])];
  for (const candidate of candidates) {
    const coerced = coerceObject(schema, candidate, { deriveMissing, aliases });
    const validated = coerced ? schema.safeParse(coerced) : undefined;
    if (validated?.success) return validated.data as T;
  }
  return null;
}

// =============================================================================
// Streaming: keeping trailers out of text that is shown while it is written
// =============================================================================

export const TRAILER_OPENING = /^[ \t]*(?:```+|~~~+)[ \t]*(?:json[ \t]+)?ai-collab-/i;
const FENCE_ONLY = /^[ \t]*(?:```+|~~~+)[ \t]*\r?\n$/;

/** True while an unfinished line can still turn out to open a trailer. */
function mayOpenTrailer(line: string): boolean {
  const [, fence = '', rest = ''] = /^[ \t]*(`+|~+|)[ \t]*(.*)$/s.exec(line) ?? [];
  if (fence.length < 3) return rest === '';
  const word = rest.toLowerCase();
  return 'json'.startsWith(word) || 'ai-collab-'.startsWith(word.replace(/^json[ \t]+/, ''));
}

/**
 * Splits streamed text into what can be shown at once and what is held back: a trailer block, and
 * the start of a line for as long as it may open one. Held text is never lost, because the finished
 * message carries the whole answer.
 */
export class TrailerFilter {
  private line = '';
  /** Part of the current line is already out, so it cannot open a trailer any more. */
  private lineShown = false;
  private inTrailer = false;

  /** Takes the next piece of the stream and returns the text that can be shown now. */
  push(delta: string): string {
    let shown = '';
    for (const part of delta.split(/(?<=\n)/)) {
      const ends = part.endsWith('\n');
      this.line += part;
      if (this.inTrailer) {
        if (FENCE_ONLY.test(this.line)) this.inTrailer = false;
      } else if (!this.lineShown && TRAILER_OPENING.test(this.line)) {
        this.inTrailer = true;
      } else if (ends || this.lineShown || !mayOpenTrailer(this.line)) {
        shown += this.line;
        this.line = '';
        this.lineShown = !ends;
      }
      if (ends) this.line = '';
    }
    return shown;
  }
}
