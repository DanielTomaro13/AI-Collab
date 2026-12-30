import {
  readFrontMatter,
  type FrontMatterHead,
  type FrontMatterValue,
} from '../../shared/front-matter.js';
import { LIBRARY_LIMITS, type LibraryItem, type LibraryKind } from '../../shared/library.js';
import type { TimeRule } from '../../shared/schedules.js';
import type { Who, WorkflowStep } from '../../shared/workflows.js';
import { LibraryItemSchema } from './item-schema.js';

/** Why a file of the library cannot be used. */
export class LibraryFileError extends Error {}

const refuse = (problem: string): never => {
  throw new LibraryFileError(problem);
};

/** What the app calls some keys of the open form of a skill. */
const SKILL_KEY = 'ai-collab-';

const KEYS: Record<LibraryKind, readonly string[]> = {
  role: ['skills'],
  skill: ['card'],
  workflow: ['min-agents', 'skills'],
  schedule: ['when', 'useful-for', 'remembers', 'tell', 'workflow'],
};
const COMMON_KEYS = ['name', 'title', 'description', 'ask', 'example', 'needs', 'helps', 'prefer', 'speed', 'group'];
/** Keys of the open form that say nothing for this app. */
const OPEN_SKILL_KEYS = ['license', 'compatibility', 'metadata', 'allowed-tools'];

const NO_QUESTION = 'Ask anything…';

/**
 * Reads a file of `library/`, or a skill in its open form. `lenient` is for skills from elsewhere: what
 * is not known is left out and named.
 */
export function readItem(
  kind: LibraryKind,
  id: string,
  file: string,
  { lenient = false }: { lenient?: boolean } = {},
): { item: LibraryItem; leftOut: string[] } {
  const { head: whole, body, leftOut } = readFrontMatter(file, { lenient });
  const head = lenient ? wordsAlone(whole, leftOut) : kind === 'skill' ? flattenSkill(whole) : whole;
  const known = [...COMMON_KEYS, ...KEYS[kind]];
  const strange = Object.keys(head).find((key) => !known.includes(key));
  if (strange !== undefined) refuse(`Nobody knows the key "${strange}".`);
  if (!lenient && text(head, 'name') !== id) refuse(`"name" has to be "${id}", like the file.`);
  if (!lenient && head.group !== undefined && head.group !== 'code') refuse('"group" can only be "code".');

  // Elsewhere an example is a part of the words like any other.
  const [words, sample] = lenient ? [body, ''] : splitSample(body);
  const description = text(head, 'description');
  const item = {
    kind,
    id,
    title: text(head, 'title') || titleOf(text(head, 'name') || id),
    card: text(head, 'card') || shortLine(description),
    description,
    ask: text(head, 'ask') || NO_QUESTION,
    example: text(head, 'example'),
    sample,
    needs: list(head, 'needs'),
    helps: list(head, 'helps'),
    prefer: list(head, 'prefer').map(agentOf),
    speed: text(head, 'speed') || undefined,
    group: text(head, 'group') || undefined,
    skills: head.skills === undefined ? undefined : list(head, 'skills'),
    ...(kind === 'workflow'
      ? { text: '', steps: readSteps(words), minAgents: head['min-agents'] ? number(head, 'min-agents') : undefined }
      : { text: words }),
    ...(kind === 'schedule' ? { schedule: readSchedule(head) } : {}),
  };
  const read = LibraryItemSchema.safeParse(item);
  if (read.success) return { item: read.data, leftOut };
  const [issue] = read.error.issues;
  return refuse(`${issue?.path.join('.') || 'The file'}: ${issue?.message ?? 'cannot be read.'}`);
}

/** Who wrote a file elsewhere names it and says what it is for. Agents, wishes and the message box are the owner's. */
function wordsAlone(whole: FrontMatterHead, leftOut: string[]): FrontMatterHead {
  const longest: Record<string, number> = { name: LIBRARY_LIMITS.title, title: LIBRARY_LIMITS.title, description: LIBRARY_LIMITS.description };
  const head: FrontMatterHead = {};
  for (const [key, value] of Object.entries(whole)) {
    if (key in longest && typeof value === 'string') head[key] = inShort(value, longest[key]!);
    else if (!OPEN_SKILL_KEYS.includes(key)) leftOut.push(key);
  }
  return head;
}

/** The words of the app stand below `metadata`, where every other program passes over them. */
function flattenSkill({ metadata, ...head }: FrontMatterHead): FrontMatterHead {
  const flat: FrontMatterHead = Object.fromEntries(Object.entries(head).filter(([key]) => !OPEN_SKILL_KEYS.includes(key)));
  if (!metadata || typeof metadata === 'string' || Array.isArray(metadata)) return flat;
  for (const [key, value] of Object.entries(metadata)) {
    if (key.startsWith(SKILL_KEY)) flat[key.slice(SKILL_KEY.length)] = value;
  }
  return flat;
}

function text(head: FrontMatterHead, key: string): string {
  const value = head[key];
  if (value === undefined) return '';
  return typeof value === 'string' ? value : refuse(`"${key}" has to be one text.`);
}

function list(head: FrontMatterHead, key: string): string[] {
  const value: FrontMatterValue | Record<string, FrontMatterValue> | undefined = head[key];
  if (value === undefined || value === '') return [];
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value : refuse(`"${key}" has to be a list.`);
}

function number(head: FrontMatterHead, key: string): number {
  const value = text(head, key);
  return /^\d+$/.test(value) ? Number(value) : refuse(`"${key}" has to be a number.`);
}

const agentOf = (name: string): string => (name === 'chatgpt' ? 'codex' : name);

function titleOf(name: string): string {
  const words = name.replace(/[-_]+/g, ' ').trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`.slice(0, LIBRARY_LIMITS.title);
}

/** The start of a text, for a card. */
const shortLine = (from: string): string => inShort(from.replace(/\s+/g, ' ').trim(), LIBRARY_LIMITS.line);

/** Ends with a whole word where there is one. */
function inShort(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = text.lastIndexOf(' ', max - 1);
  return `${text.slice(0, end > 0 ? end : max - 1).replace(/[\s.,;:–-]+$/, '')}…`;
}

/** `# Example` begins what is only shown and never sent. */
function splitSample(body: string): [words: string, sample: string] {
  const [words = '', ...sample] = body.split(/^# Example[ \t]*$/m);
  return [words.trim(), sample.join('# Example').trim()];
}

// ---------------------------------------------------------------------------
// Steps of a workflow
// ---------------------------------------------------------------------------

const STEP_KEYS = ['agents', 'who', 'role', 'sees'];

function readSteps(body: string): WorkflowStep[] {
  const [before = '', ...parts] = body.split(/^## /m);
  if (before.trim()) refuse('A workflow begins with its first step, "## Title".');
  const titles: string[] = [];
  return parts.map((part) => {
    const [title = '', ...rows] = part.split('\n').map((row) => row.trimEnd());
    const end = rows.indexOf('');
    const keys = new Map<string, string>();
    for (const row of end < 0 ? rows : rows.slice(0, end)) {
      const [, key = '', value = ''] = /^(\w+): +(.+)$/.exec(row) ?? [];
      if (!STEP_KEYS.includes(key) || keys.has(key)) refuse(`Step "${title}": "${row}" cannot be read.`);
      keys.set(key, value);
    }
    const role = keys.get('role');
    const step = {
      title: title.trim(),
      agents: readAgents(keys.get('agents') ?? '1'),
      who: readWho(keys.get('who') ?? 'any', titles),
      reads: readSees(keys.get('sees') ?? 'conversation', titles),
      text: end < 0 ? '' : rows.slice(end).join('\n').trim(),
      ...(role ? { role } : {}),
    };
    titles.push(step.title);
    return step;
  });
}

const readAgents = (value: string): WorkflowStep['agents'] =>
  value === 'all' ? 'all' : /^\d$/.test(value) ? Number(value) : refuse(`"agents: ${value}" has to be a number or "all".`);

/** The number of an earlier step, which count from 1. */
function stepCalled(name: string, titles: readonly string[]): number {
  const at = titles.indexOf(name.trim());
  return at < 0 ? refuse(`There is no step "${name.trim()}" before this one.`) : at + 1;
}

const stepsCalled = (names: string, titles: readonly string[]): number[] =>
  names.split(',').map((name) => stepCalled(name, titles));

function readWho(value: string, titles: readonly string[]): Who {
  if (value.startsWith('not ')) return { not: stepsCalled(value.slice(4), titles) };
  if (value.startsWith('same as ')) return { same: stepCalled(value.slice(8), titles) };
  return agentOf(value) as Who;
}

const readSees = (value: string, titles: readonly string[]): WorkflowStep['reads'] =>
  value === 'conversation' ? 'conversation' : stepsCalled(value, titles);

// ---------------------------------------------------------------------------
// The time of a scheduled task
// ---------------------------------------------------------------------------

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const MINUTES = { hour: 60, day: 24 * 60 };

function readSchedule(head: FrontMatterHead): LibraryItem['schedule'] {
  const workflowId = text(head, 'workflow');
  return {
    rule: readWhen(text(head, 'when')),
    usefulMinutes: readDuration(text(head, 'useful-for')),
    tell: (text(head, 'tell') || 'always') as 'always' | 'news',
    remembers: head.remembers === undefined ? 0 : number(head, 'remembers'),
    ...(workflowId ? { workflowId } : {}),
  };
}

/** `daily 18:30`, `weekdays 06:50`, `monday 08:00`, `monthly last 09:00`, `monthly 1 09:00`. */
function readWhen(when: string): TimeRule {
  const [how = '', ...rest] = when.split(' ');
  const at = rest.at(-1) ?? '';
  if (how === 'monthly' && rest.length === 2) {
    return { every: 'month', day: rest[0] === 'last' ? 'last' : Number(rest[0]), at };
  }
  if (rest.length === 1) {
    if (how === 'daily') return { every: 'day', at };
    if (how === 'weekdays') return { every: 'week', days: [1, 2, 3, 4, 5], at };
    if (DAYS.includes(how)) return { every: 'week', days: [DAYS.indexOf(how) + 1], at };
  }
  return refuse(`"when: ${when}" cannot be read.`);
}

function readDuration(value: string): number {
  const [, count, unit] = /^(\d+) (hour|day)s?$/.exec(value) ?? [];
  return count ? Number(count) * MINUTES[unit as 'hour' | 'day'] : refuse('"useful-for" has to be hours or days, such as "5 hours".');
}
