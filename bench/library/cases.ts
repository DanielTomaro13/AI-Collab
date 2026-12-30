import fs from 'node:fs';
import path from 'node:path';
import { readShipped } from '../../src/server/library/shipped.js';
import type { LibraryItem, LibraryKind } from '../../src/shared/library.js';
import { REPO_DIR } from '../server.js';
import { DAY_MS, fillAllDates, fillDates } from './dates.js';
import { checkRoleAnswers, type RoleCases } from './roles/case.js';
import { checkSkillAnswer, type SkillCases } from './skills/case.js';
import { checkTaskAnswer, type EarlierResult, type TaskCase, type TaskCases } from './tasks/case.js';
import { checkWorkflowAnswer, type WorkflowCases } from './workflows/case.js';

const CASES_DIR = path.join(REPO_DIR, 'bench', 'library');
const FOLDERS: ReadonlyArray<[LibraryKind, folder: string]> = [
  ['role', 'roles'],
  ['skill', 'skills'],
  ['workflow', 'workflows'],
  ['schedule', 'tasks'],
];
/** Cases of each item in a small run. */
const SMALL = 3;

/** Who answers: the item, the line that a person would type instead, or one agent with all steps of a workflow. */
export type Way = 'ours' | 'plain' | 'all-in-one';

export interface EarlierText {
  title: string;
  text?: string;
  /** Id of the case whose answer is meant. */
  from?: string;
}

export interface LibraryCase {
  item: LibraryItem;
  id: string;
  /** usual: an ordinary wish. missing: something that is needed is not there. trap: easy to get wrong. */
  kind: 'usual' | 'missing' | 'trap';
  /** Days after the day of the run. */
  day: number;
  /** What the person writes, message by message. It is the same for every way. */
  messages: string[];
  /** What stands in place of the first message without the library. */
  plain: string;
  /** All steps of a workflow in one text. */
  allInOne?: string;
  web: boolean;
  folder?: { name: string; files: Record<string, string> };
  /** Set for a scheduled task. `now` tells when it is, `earlier` holds the newest result first. */
  task?: { dueAt: number; now: string; earlier: EarlierText[]; more: { title: string; text: string }[] };
  /** What a good answer does, for whoever reads the pair. The judge does not get it: it is our own opinion. */
  good: string;
  /** Says in plain words what is wrong; an empty list means that the answers pass. */
  check: (answers: readonly string[], lastResult: string) => string[];
}

const join = (...parts: string[]): string => parts.filter(Boolean).join('\n\n');

function readFolder(root: string, today: number, below = ''): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, below), { withFileTypes: true })) {
    const file = path.posix.join(below, entry.name);
    if (entry.isDirectory()) Object.assign(files, readFolder(root, today, file));
    else files[file] = fillDates(fs.readFileSync(path.join(root, file), 'utf8'), today);
  }
  return files;
}

type Filled = Omit<LibraryCase, 'item'>;

const rolesOf = ({ plain, cases }: RoleCases): Filled[] =>
  cases.map(({ id, kind, turns, good, checks }) => ({
    id, kind, good, day: 0, web: false,
    messages: turns,
    plain: join(plain, turns[0] ?? ''),
    check: (answers) => checkRoleAnswers(answers, checks),
  }));

const skillsOf = ({ plain, cases }: SkillCases, today: number): Filled[] =>
  cases.map((one) => ({
    id: one.id, kind: one.kind, good: one.good, day: 0, web: false,
    messages: [one.question],
    plain: join(one.plain ?? plain, one.question),
    ...(one.folder
      ? { folder: { name: path.basename(one.folder), files: readFolder(path.join(CASES_DIR, 'skills', one.folder), today) } }
      : {}),
    check: ([answer = '']) => checkSkillAnswer(answer, one),
  }));

const workflowsOf = ({ plain, allInOne, cases }: WorkflowCases): Filled[] =>
  cases.map(({ id, kind, question, good, checks }) => ({
    id, kind, good, allInOne, day: 0, web: false,
    messages: [question],
    plain: join(plain, question),
    check: ([answer = '']) => checkWorkflowAnswer(answer, checks),
  }));

/** Local time, like the times of a task. `day` is midnight of that day in UTC, as `dayOf` gives it. */
function timeOn(day: number, at: string): { dueAt: number; now: string } {
  const [year = 0, month = 1, date = 1] = new Date(day).toISOString().slice(0, 10).split('-').map(Number);
  const [hour = 0, minute = 0] = at.split(':').map(Number);
  const time = at.replace(/^0/, '');
  return {
    dueAt: new Date(year, month - 1, date, hour, minute).getTime(),
    now: fillDates(`This is for {{0|full}}, ${time}. It is ${time} now.`, day),
  };
}

/** The words of the scheduler (`src/server/schedules/briefing.ts`), as a task gets them. */
const OLDER_TITLE = 'The first lines of your older results, oldest first';
const SAID_TITLE = 'What the user wrote below your last result. It is a wish for the next results.';

const tasksOf = ({ plain, at, web = false, cases }: TaskCases, today: number): Filled[] =>
  cases.map((one: TaskCase) => {
    const dayOfResult = ({ day = 0, date }: EarlierResult) => (date ? Date.parse(date) : today + day * DAY_MS);
    const more = [
      { title: OLDER_TITLE, text: (one.firstLines ?? []).join('\n') },
      { title: SAID_TITLE, text: (one.wrote ?? []).join('\n\n') },
    ];
    return {
      id: one.id, kind: one.kind, good: one.good, web,
      day: one.day ?? 0,
      messages: [one.question],
      plain: plain.replace('{question}', () => one.question),
      ...(one.files ? { folder: { name: one.project ?? 'project', files: one.files } } : {}),
      task: {
        ...timeOn(today + (one.day ?? 0) * DAY_MS, at),
        earlier: (one.earlier ?? []).map(({ text, from, ...when }) => ({
          title: fillDates('Your result of {{0|full}}', dayOfResult(when)),
          text,
          from,
        })),
        more: more.filter(({ text }) => text),
      },
      check: ([answer = ''], lastResult) => checkTaskAnswer(answer, one.checks, lastResult),
    };
  });

function casesOf(kind: LibraryKind, file: unknown, today: number): Filled[] {
  switch (kind) {
    case 'role':
      return rolesOf(file as RoleCases);
    case 'skill':
      return skillsOf(file as SkillCases, today);
    case 'workflow':
      return workflowsOf(file as WorkflowCases);
    case 'schedule':
      return tasksOf(file as TaskCases, today);
  }
}

export interface CaseOptions {
  /** Ids of the items. Empty: all. */
  items: readonly string[];
  small: boolean;
  /** What `dayOf` gives for the day of the run. */
  today: number;
  /** The library whose texts are played. */
  libraryDir: string;
}

/** The cases of each item in the order of its file, with their dates. */
export function loadCases({ items, small, today, libraryDir }: CaseOptions): LibraryCase[] {
  const shipped = readShipped(libraryDir, (file, problem) => {
    throw new Error(`${file} cannot be read: ${problem}`);
  }).map(({ item }) => item);
  const played = FOLDERS.flatMap(([kind, folder]) =>
    shipped
      .filter((item) => item.kind === kind)
      .map((item) => ({ item, file: path.join(CASES_DIR, folder, `${item.id}.json`) }))
      .filter(({ file }) => fs.existsSync(file)),
  );
  for (const id of items) {
    if (played.some(({ item }) => item.id === id)) continue;
    throw new Error(`Unknown --item "${id}". Choose from ${played.map(({ item }) => item.id).join(', ')}.`);
  }
  const wanted = played.filter(({ item }) => items.length === 0 || items.includes(item.id));
  return wanted.flatMap(({ item, file }) => {
    const filled = fillAllDates(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown, today);
    return casesOf(item.kind, filled, today).slice(0, small ? SMALL : undefined).map((one) => ({ ...one, item }));
  });
}

/** The ways that are compared, the item first. */
export const waysOf = (one: LibraryCase): Way[] => ['ours', 'plain', ...(one.allInOne ? (['all-in-one'] as const) : [])];
