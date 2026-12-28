import type { Conversation } from './conversation.js';
import { generateExam } from './exam.js';
import { gradeAnswer } from './grade.js';
import { checkSvg, DRAWING_PROMPTS, extractSvg } from './svg.js';
import { teamworkTasks } from './teamwork.js';
import {
  ALL_MODES,
  SUITES,
  turnCalls,
  type BenchTask,
  type CallCount,
  type Entry,
  type JudgedAnswer,
  type SuiteId,
} from './types.js';

function judgeEach(
  conversation: Conversation,
  prompt: string,
  judge: (reply: string) => Omit<JudgedAnswer, 'agent' | 'text'>,
): Promise<JudgedAnswer[]> {
  return conversation
    .ask(prompt)
    .then((turn) => turn.answers.map((a) => ({ agent: a.agent, text: a.text, ...judge(a.text) })));
}

function drawingTasks(repeat: number): BenchTask[] {
  return DRAWING_PROMPTS.map(({ id, prompt }) => ({
    id: `drawing-${repeat}-${id}`,
    suite: 'pelican',
    group: 'Valid SVG file',
    title: id,
    prompt,
    repeat,
    modes: ALL_MODES,
    calls: turnCalls,
    run: (conversation) =>
      judgeEach(conversation, prompt, (reply) => {
        const svg = extractSvg(reply);
        if (svg === null) return { outcome: 'invalid', given: null, detail: 'No complete <svg> in the reply' };
        const check = checkSvg(svg);
        return check.valid
          ? { outcome: 'pass', given: null, detail: `Valid SVG, ${check.shapes} shapes`, svg }
          : { outcome: 'fail', given: null, detail: `SVG ${check.problems.join('; ')}`, svg };
      }),
  }));
}

function examTasks(seed: string, repeat: number): BenchTask[] {
  return generateExam(seed, repeat).map((question) => ({
    id: question.id,
    suite: 'exam',
    group: 'Exam',
    title: `${question.category}, level ${question.level}`,
    prompt: question.prompt,
    level: question.level,
    category: question.category,
    repeat,
    modes: ALL_MODES,
    calls: turnCalls,
    run: (conversation) =>
      judgeEach(conversation, question.prompt, (reply) => ({
        ...gradeAnswer(question.key, reply),
        expected: question.key.value,
      })),
  }));
}

export interface PlanOptions {
  suites: readonly SuiteId[];
  entries: readonly Entry[];
  runs: number;
  seed: string;
  /** Keeps the first N tasks of each suite for each entry and run. */
  limit: number | null;
}

export interface PlannedItem {
  task: BenchTask;
  entry: Entry;
}

export function buildTasks(suite: SuiteId, seed: string, repeat: number): BenchTask[] {
  switch (suite) {
    case 'pelican':
      return drawingTasks(repeat);
    case 'exam':
      return examTasks(seed, repeat);
    case 'teamwork':
      return teamworkTasks(seed, repeat);
  }
}

/** Entries take turns on each task, so a quota that runs out or a slow hour affects all of them alike. */
export function buildPlan(opts: PlanOptions): PlannedItem[] {
  const items: PlannedItem[] = [];
  for (let repeat = 1; repeat <= opts.runs; repeat++) {
    for (const suite of opts.suites) {
      const tasks = buildTasks(suite, opts.seed, repeat);
      const allowed = new Map(
        opts.entries.map((entry) => [
          entry.id,
          new Set(tasks.filter((t) => t.modes.includes(entry.mode)).slice(0, opts.limit ?? undefined)),
        ]),
      );
      for (const task of tasks) {
        for (const entry of opts.entries) {
          if (allowed.get(entry.id)!.has(task)) items.push({ task, entry });
        }
      }
    }
  }
  return items;
}

export interface EstimateRow extends CallCount {
  entry: string;
  suite: SuiteId;
  tasks: number;
}

export interface Estimate extends CallCount {
  rows: EstimateRow[];
  tasks: number;
}

export function estimateCalls(plan: readonly PlannedItem[], agents: number): Estimate {
  const rows = new Map<string, EstimateRow>();
  for (const { task, entry } of plan) {
    const key = `${task.suite}/${entry.id}`;
    const row = rows.get(key) ?? { entry: entry.id, suite: task.suite, tasks: 0, usual: 0, max: 0 };
    const calls = task.calls(entry.mode, agents);
    row.tasks += 1;
    row.usual += calls.usual;
    row.max += calls.max;
    rows.set(key, row);
  }
  const list = [...rows.values()].sort((a, b) => SUITES.indexOf(a.suite) - SUITES.indexOf(b.suite));
  const total = (pick: (row: EstimateRow) => number): number => list.reduce((sum, row) => sum + pick(row), 0);
  return { rows: list, tasks: total((r) => r.tasks), usual: total((r) => r.usual), max: total((r) => r.max) };
}
