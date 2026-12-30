import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ACCESS_LIMITS, NO_ACCESS } from '../../src/shared/access.js';
import { isBuiltIn, type ProviderId, type QualityTier } from '../../src/shared/types.js';
import { castWorkflow } from '../../src/shared/workflows.js';
import type { BenchIo } from '../cli.js';
import { describeCheckout } from '../server.js';
import { mayStart, withSession, type Session, type SessionOptions } from '../session.js';
import type { CallCount } from '../types.js';
import { loadCases, waysOf, type LibraryCase, type Way } from './cases.js';
import { dayOf } from './dates.js';
import { decide, judgePrompt, readVerdict, type Verdict } from './judge.js';
import { notAsked, Player } from './play.js';
import { buildLibraryReport, buildPairs } from './report.js';
import type { CaseResult, Comparison, LibraryResults, PlayedWay } from './results.js';

export interface LibraryOptions extends SessionOptions {
  /** Ids. Empty: all. */
  items: string[];
  small: boolean;
  agent: ProviderId | null;
  judge: ProviderId | null;
  quality: QualityTier;
  concurrency: number;
  timeoutMs: number;
  dryRun: boolean;
  json: boolean;
}

/** Who does what in this run, and what the one that answers alone may use. */
interface Cast {
  agent: ProviderId;
  judge: ProviderId;
  /** For workflows, the best first. */
  team: ProviderId[];
  web: boolean;
  files: boolean;
}

type May = (id: ProviderId) => { web: boolean; files: boolean };

function chooseCast({ agent, judge }: LibraryOptions, ready: readonly ProviderId[], may: May): Cast {
  for (const [name, id] of Object.entries({ agent, judge })) {
    if (id && !ready.includes(id)) throw new Error(`--${name} ${id} is not ready.`);
  }
  const answers = agent ?? ready.find((id) => may(id).web && may(id).files) ?? ready[0];
  if (!answers) throw new Error('No provider is ready.');
  const others = ready.filter((id) => id !== answers);
  return { agent: answers, judge: judge ?? others[0] ?? answers, team: [answers, ...others], ...may(answers) };
}

/** Null when the case can be played. */
function whyNotPlayed({ item, web, folder }: LibraryCase, cast: Cast): string | null {
  if ((item.minAgents ?? 1) > cast.team.length) return `Needs at least ${item.minAgents} agents that are ready`;
  if (web && !cast.web) return `${cast.agent} may not search the web`;
  if (folder && !cast.files) return `${cast.agent} may not read folders`;
  return null;
}

/** What a run depends on: the app, the texts that are played, and the cases. */
export const MEASURED = ['src', 'library', 'bench/library'];

const ordersIn = (small: boolean): number => (small ? 1 : 2);

function callsFor(one: LibraryCase, cast: Cast, orders: number): CallCount {
  const steps = castWorkflow(one.item.steps ?? [], cast.team).seats.length;
  const alone = waysOf(one).filter((way) => way !== 'ours' || steps === 0).length * one.messages.length;
  const compared = (waysOf(one).length - 1) * orders;
  // A step without an answer goes to another agent once, and an unreadable verdict is asked for once more.
  return { usual: steps + alone + compared, max: 2 * steps + alone + 2 * compared };
}

interface PlanRow extends CallCount {
  item: string;
  cases: number;
}

interface LibraryPlan extends CallCount {
  rows: PlanRow[];
  cases: number;
  leftOut: string[];
}

export function planCalls(cases: readonly LibraryCase[], cast: Cast, small: boolean): LibraryPlan {
  const rows = new Map<string, PlanRow>();
  const leftOut = new Set<string>();
  for (const one of cases) {
    const why = whyNotPlayed(one, cast);
    if (why) {
      leftOut.add(`${one.item.id}: ${why}`);
      continue;
    }
    const name = `${one.item.kind} ${one.item.id}`;
    const row = rows.get(name) ?? { item: name, cases: 0, usual: 0, max: 0 };
    const calls = callsFor(one, cast, ordersIn(small));
    rows.set(name, { ...row, cases: row.cases + 1, usual: row.usual + calls.usual, max: row.max + calls.max });
  }
  const list = [...rows.values()];
  const total = (key: 'cases' | 'usual' | 'max'): number => list.reduce((sum, row) => sum + row[key], 0);
  return { rows: list, cases: total('cases'), usual: total('usual'), max: total('max'), leftOut: [...leftOut] };
}

function sayPlan({ rows, leftOut, ...total }: LibraryPlan, { agent, judge, team }: Cast): string {
  const width = Math.max(5, ...rows.map(({ item }) => item.length));
  const line = (name: string, { cases, usual, max }: CallCount & { cases: number }): string =>
    `  ${name.padEnd(width)}  ${String(cases).padStart(5)}  ${String(usual).padStart(7)}  ${String(max).padStart(7)}`;
  return [
    `Model calls when ${agent} answers and ${judge} compares${team.length > 1 ? `, with ${team.join(', ')} in workflows` : ''}:`,
    `  ${''.padEnd(width)}  cases    usual  at most`,
    ...rows.map((row) => line(row.item, row)),
    line('Total', total),
    ...leftOut.map((why) => `Left out: ${why}`),
    ...(agent === judge ? [`Only ${agent} compares its own answers. Name another one with --judge if you can.`] : []),
    '',
  ].join('\n');
}

/** Plays the cases and compares each answer with those of its rivals. */
class LibraryRun {
  /** The answers that later cases of a task go on from. */
  private readonly answers = new Map<string, string>();
  readonly judgeModels = new Set<string>();
  private readonly player: Player;

  constructor(
    private readonly options: LibraryOptions,
    private readonly session: Session,
    private readonly cast: Cast,
    onNotice: (notice: string) => void,
  ) {
    const { agent, team } = cast;
    const { quality, timeoutMs } = options;
    this.player = new Player({ session, agent, team, quality, timeoutMs, onNotice });
  }

  /** Several cases of one day at the same time. Then the clock of the server goes on, for those that build on them. */
  async playAll(cases: readonly LibraryCase[], onResult: (soFar: CaseResult[]) => void): Promise<CaseResult[]> {
    const results: CaseResult[] = [];
    const inOrder = (): CaseResult[] => results.filter(Boolean);
    const days = [...new Set(cases.map((one) => one.day))].sort((a, b) => a - b);
    for (const day of days) {
      await this.session.server.request('moveClock', { days: day });
      const waiting = cases.flatMap((one, index) => (one.day === day ? [{ one, index }] : []));
      const worker = async (): Promise<void> => {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          results[next.index] = await this.playCase(next.one, next.index % 2 === 0);
          onResult(inOrder());
        }
      };
      await Promise.all(Array.from({ length: this.options.concurrency }, worker));
    }
    return inOrder();
  }

  private async playCase(one: LibraryCase, oursFirst: boolean): Promise<CaseResult> {
    const { id, kind, day, messages, task, good, item, plain, folder } = one;
    const result: CaseResult = {
      id, kind, day, messages, task, good,
      item: item.id, itemKind: item.kind, title: item.title,
      plainLine: plain.replace(messages[0]!, '').trim(),
      files: Object.keys(folder?.files ?? {}),
      ways: [], comparisons: [],
      skipped: whyNotPlayed(one, this.cast),
    };
    if (result.skipped) return result;
    for (const way of waysOf(one)) result.ways.push(await this.playWay(one, way));
    const [ours, ...rivals] = result.ways as [PlayedWay, ...PlayedWay[]];
    for (const rival of rivals) result.comparisons.push(await this.compare(one, ours, rival, oursFirst));
    return result;
  }

  private keyOf = ({ item }: LibraryCase, id: string, way: Way): string => `${item.id}/${id}/${way}`;

  /** Undefined for one that a case before this one did not give. */
  private earlierOf(one: LibraryCase, way: Way): (string | undefined)[] {
    return (one.task?.earlier ?? []).map(({ text, from }) => text ?? this.answers.get(this.keyOf(one, from!, way)));
  }

  private async playWay(one: LibraryCase, way: Way): Promise<PlayedWay> {
    const earlier = this.earlierOf(one, way).filter((text) => text !== undefined);
    const isWhole = earlier.length === (one.task?.earlier ?? []).length;
    const reply = isWhole
      ? await this.player.play(one, way, earlier)
      : notAsked('There is no answer from the case before this one');
    if (reply.error) return { way, ...reply, problems: null };
    this.answers.set(this.keyOf(one, one.id, way), reply.answers.at(-1)!);
    return { way, ...reply, problems: one.check(reply.answers, earlier[0] ?? '') };
  }

  private async compare(one: LibraryCase, ours: PlayedWay, rival: PlayedWay, oursFirst: boolean): Promise<Comparison> {
    const against = rival.way as Comparison['against'];
    const open = (problem: string): Comparison => ({ against, verdicts: [], result: null, clear: false, problem });
    if (ours.error || rival.error) return open('there are no two answers');
    const orders = [oursFirst, !oursFirst].slice(0, ordersIn(this.options.small));
    const verdicts: Verdict[] = [];
    for (const first of orders) {
      const verdict = await this.judge(one, ...(first ? ([ours, rival] as const) : ([rival, ours] as const)));
      if (typeof verdict === 'string') return { ...open(verdict), verdicts };
      verdicts.push(verdict);
    }
    return { against, verdicts, ...decide(verdicts), problem: null };
  }

  /** The verdict, or why there is none. */
  private async judge(one: LibraryCase, first: PlayedWay, second: PlayedWay): Promise<Verdict | string> {
    const sideOf = ({ way, answers }: PlayedWay) => {
      const texts = this.earlierOf(one, way);
      return { answers, earlier: (one.task?.earlier ?? []).map(({ title }, i) => `${title}:\n${texts[i]}`).join('\n\n') };
    };
    const prompt = judgePrompt(one, sideOf(first), sideOf(second));
    for (let attempt = 1; attempt <= 2; attempt++) {
      const reply = await this.player.ask(this.cast.judge, prompt);
      for (const model of reply.models) this.judgeModels.add(model);
      if (reply.error) return `the judge did not answer (${reply.error.code})`;
      const verdict = readVerdict(reply.answers[0]!, first.way, second.way);
      if (verdict) return verdict;
    }
    return 'the judge gave no verdict that can be read';
  }
}

function writeResults(outDir: string, results: LibraryResults): void {
  fs.mkdirSync(path.join(outDir, 'pairs'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'report.md'), `${buildLibraryReport(results)}\n`);
  for (const item of new Set(results.cases.map((one) => one.item))) {
    const pairs = buildPairs(results.cases.filter((one) => one.item === item));
    fs.writeFileSync(path.join(outDir, 'pairs', `${item}.md`), `${pairs}\n`);
  }
}

function sayDryRun(cases: readonly LibraryCase[], options: LibraryOptions, io: BenchIo): number {
  const cast = chooseCast(options, options.providers, (id) => (isBuiltIn(id) ? DEFAULT_ACCESS_LIMITS[id] : NO_ACCESS));
  const plan = planCalls(cases, cast, options.small);
  if (options.json) io.stdout(`${JSON.stringify({ dryRun: true, ...plan }, null, 2)}\n`);
  else io.stdout(`${sayPlan(plan, cast)}Nothing was run. This counts every selected provider as ready.\n`);
  return 0;
}

export async function runLibrary(options: LibraryOptions, io: BenchIo): Promise<number> {
  const today = dayOf(new Date());
  const cases = loadCases({ ...options, today, libraryDir: path.join(options.serverDir, 'library') });
  if (cases.length === 0) throw new Error(`${options.serverDir} has no library.`);
  if (options.dryRun) return sayDryRun(cases, options, io);

  return withSession(options, io, async (session) => {
    const { client, providers, ready, mock, signal, started, outDir } = session;
    const { agents } = await client.access();
    const cast = chooseCast(options, ready, (id) => {
      const { limit, supported } = agents.find(({ provider }) => provider === id)!;
      return { web: limit.web && supported.web, files: limit.files && supported.files };
    });
    const plan = planCalls(cases, cast, options.small);
    io.stderr(sayPlan(plan, cast));
    if (!(await mayStart(session, io, options.yes, plan.max))) return 1;

    const checkout = describeCheckout(options.serverDir, MEASURED);
    const run = new LibraryRun(options, session, cast, (notice) => io.stderr(`\n${notice}\n`));
    const collect = (played: CaseResult[], interrupted: boolean): LibraryResults => ({
      version: 1,
      mock,
      interrupted,
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      settings: {
        suites: ['library'],
        items: options.items,
        small: options.small,
        agent: cast.agent,
        judge: cast.judge,
        providers,
        quality: options.quality,
        concurrency: options.concurrency,
        timeoutSeconds: options.timeoutMs / 1000,
        serverCommit: checkout.commit,
        serverModified: checkout.modified,
      },
      judgeModels: [...run.judgeModels],
      callEstimate: { usual: plan.usual, max: plan.max },
      cases: played,
    });
    // Written after each case, so a long run that is cut off still leaves its results behind.
    const played = await run.playAll(cases, (soFar) => {
      writeResults(outDir, collect(soFar, true));
      io.stderr(`\r${soFar.length}/${cases.length} cases done`);
    });
    const results = collect(played, signal.aborted);
    writeResults(outDir, results);
    io.stderr(`\n${mock ? 'Mock provider: the scores are meaningless.\n' : ''}`);
    io.stdout(`${options.json ? JSON.stringify(results, null, 2) : buildLibraryReport(results)}\n`);
    io.stderr(`Results: ${path.relative(process.cwd(), outDir) || '.'}\n`);
    return signal.aborted ? 130 : 0;
  });
}
