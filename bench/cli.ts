import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { PROVIDER_IDS, type ProviderId, type QualityTier } from '../src/shared/types.js';
import { runLibrary, type LibraryOptions } from './library/run.js';
import { buildPlan, estimateCalls, type Estimate, type PlannedItem } from './plan.js';
import { buildComparison, buildReport, type BenchResults } from './report.js';
import { parseEntries, runnableItems, runPlan, type Availability, type ItemResult } from './runner.js';
import { describeCheckout, REPO_DIR } from './server.js';
import { mayStart, withSession } from './session.js';
import { buildContactSheet, checkSvg, type DrawingEntry } from './svg.js';
import { SUITES, type Entry, type SuiteId } from './types.js';

const SAVE_INTERVAL_MS = 3000;

const HELP = `Usage: npm run bench -- [options]

Asks your AI subscriptions a fixed set of tasks through a temporary copy of the
app and writes the results to a folder. It never touches your own data or the
running app.

  --suite <list>        pelican, exam, teamwork (default: all three), or library
  --modes <list>        single, single:<provider>, auto, parallel, council,
                        collaborate (default: all; "single" means every provider)
  --providers <list>    ${PROVIDER_IDS.join(', ')} (default: all)
  --runs <n>            Repeat with fresh questions (default: 1)
  --seed <text>         Same seed, same questions (default: ai-collab)
  --limit <n>           Only the first n tasks of each suite for each mode
  --quality <fast|deep> Model tier (default: fast)
  --concurrency <n>     Tasks at the same time, 1 to 4 (default: 2)
  --timeout <seconds>   Longest wait for one message to be answered (default: 900)
  --out <folder>        Where to write (default: bench-results/<date and time>)
  --server-dir <path>   Benchmark another checkout of this repository
  --port <n>            Port of the temporary server (default: any free one)
  --keep                Keep the temporary data folder
  --dry-run             Print the most model calls the run can make, then stop
  --yes                 Start without asking
  --json                Print the results as JSON on standard output
  --compare <a> <b>     Compare two results.json files, before and after

The library suite plays the roles, skills, workflows and scheduled tasks of the
app against a line that a person would type, and lets another model compare the
answers. It runs on its own, without --modes, --runs, --seed and --limit.

  --item <list>         Only these, for example editor,morning-briefing
  --small               At most three cases of each, compared in one order only
  --agent <provider>    Who answers alone (default: the first that is ready)
  --judge <provider>    Who compares (default: another one that is ready)
`;

export interface BenchOptions {
  suites: SuiteId[];
  modes: string[];
  providers: ProviderId[];
  runs: number;
  seed: string;
  limit: number | null;
  quality: QualityTier;
  concurrency: number;
  timeoutMs: number;
  out: string | null;
  serverDir: string;
  port: number;
  keep: boolean;
  dryRun: boolean;
  yes: boolean;
  json: boolean;
}

export type Command =
  | { kind: 'help' }
  | { kind: 'compare'; before: string; after: string }
  | { kind: 'library'; options: LibraryOptions }
  | { kind: 'bench'; options: BenchOptions };

function wholeNumber(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(`--${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

const listOf = (raw: string[] | undefined): string[] =>
  (raw ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);

/** `elsewhere` is only named when somebody has to choose again. */
function choices<T extends string>(name: string, raw: string[] | undefined, allowed: readonly T[], elsewhere: string[] = []): T[] {
  const values = listOf(raw);
  if (values.length === 0) return [...allowed];
  for (const value of values) {
    if (allowed.includes(value as T)) continue;
    throw new Error(`Unknown --${name} "${value}". Choose from ${[...allowed, ...elsewhere].join(', ')}.`);
  }
  return allowed.filter((value) => values.includes(value));
}

export function parseCommand(argv: readonly string[]): Command {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      suite: { type: 'string', multiple: true },
      modes: { type: 'string', multiple: true },
      providers: { type: 'string', multiple: true },
      runs: { type: 'string' },
      seed: { type: 'string' },
      limit: { type: 'string' },
      quality: { type: 'string' },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      out: { type: 'string' },
      'server-dir': { type: 'string' },
      port: { type: 'string' },
      keep: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      compare: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      item: { type: 'string', multiple: true },
      small: { type: 'boolean', default: false },
      agent: { type: 'string' },
      judge: { type: 'string' },
    },
  });
  if (values.help) return { kind: 'help' };
  if (values.compare) {
    const [before, after] = positionals;
    if (!before || !after || positionals.length > 2) throw new Error('--compare needs two results.json files: before, then after.');
    return { kind: 'compare', before, after };
  }
  if (positionals.length > 0) throw new Error(`Unexpected argument "${positionals[0]}". See --help.`);

  const quality = values.quality ?? 'fast';
  if (quality !== 'fast' && quality !== 'deep') throw new Error('--quality must be fast or deep.');
  const seed = values.seed?.trim() || 'ai-collab';
  if (!/^[\w.-]{1,64}$/.test(seed)) throw new Error('--seed may hold up to 64 letters, digits, dots, dashes and underscores.');
  const modes = listOf(values.modes);
  const common = {
    providers: choices('providers', values.providers, PROVIDER_IDS),
    quality,
    concurrency: wholeNumber('concurrency', values.concurrency, 2, 1, 4),
    timeoutMs: wholeNumber('timeout', values.timeout, 900, 5, 7200) * 1000,
    out: values.out ?? null,
    serverDir: path.resolve(values['server-dir'] ?? REPO_DIR),
    port: wholeNumber('port', values.port, 0, 0, 65535),
    keep: values.keep,
    dryRun: values['dry-run'],
    yes: values.yes,
    json: values.json,
  } as const;

  const given = (...names: (keyof typeof values)[]): string[] =>
    names.filter((name) => values[name]).map((name) => `--${name}`);
  if (listOf(values.suite).includes('library')) {
    const foreign = given('modes', 'runs', 'seed', 'limit');
    if (listOf(values.suite).length > 1) throw new Error('The library suite runs on its own.');
    if (foreign.length > 0) throw new Error(`${foreign.join(' and ')} cannot be used with the library suite.`);
    const one = (name: 'agent' | 'judge'): ProviderId | null =>
      values[name] === undefined ? null : (choices(name, [values[name]], common.providers)[0] ?? null);
    const options = { ...common, items: listOf(values.item), small: values.small, agent: one('agent'), judge: one('judge') };
    return { kind: 'library', options };
  }
  const foreign = given('item', 'small', 'agent', 'judge');
  if (foreign.length > 0) throw new Error(`${foreign.join(' and ')} can only be used with --suite library.`);
  return {
    kind: 'bench',
    options: {
      ...common,
      suites: choices('suite', values.suite, SUITES, ['library']),
      modes: modes.length > 0 ? modes : ['single', 'auto', 'parallel', 'council', 'collaborate'],
      runs: wholeNumber('runs', values.runs, 1, 1, 50),
      seed,
      limit: values.limit === undefined ? null : wholeNumber('limit', values.limit, 1, 1, 1000),
    },
  };
}

export function formatEstimate(estimate: Estimate, agents: number): string {
  const width = Math.max(...estimate.rows.map((r) => `${r.suite} ${r.entry}`.length), 5);
  const line = (name: string, tasks: number, usual: number, max: number): string =>
    `  ${name.padEnd(width)}  ${String(tasks).padStart(5)}  ${String(usual).padStart(7)}  ${String(max).padStart(7)}`;
  return [
    `Model calls with ${agents} ${agents === 1 ? 'provider' : 'providers'}:`,
    `  ${''.padEnd(width)}  tasks    usual  at most`,
    ...estimate.rows.map((r) => line(`${r.suite} ${r.entry}`, r.tasks, r.usual, r.max)),
    line('Total', estimate.tasks, estimate.usual, estimate.max),
    '',
  ].join('\n');
}

/** The estimate counts only tasks that these providers can run, and says how many it leaves out. */
function estimateRunnable(plan: readonly PlannedItem[], availability: Availability): { estimate: Estimate; text: string } {
  const ready = [...availability.values()].filter((reason) => reason === null).length;
  const { items, needTwo } = runnableItems(plan, availability);
  const estimate = estimateCalls(items, ready);
  const leftOut = needTwo > 0 ? `${needTwo} tasks need at least two providers that are ready, so they are left out.\n` : '';
  return { estimate, text: `${formatEstimate(estimate, ready)}${leftOut}` };
}

function svgFileName(item: ItemResult, safe: boolean): string {
  return `${`${item.row}-${item.taskId}`.replace(/[^\w.-]+/g, '-')}.svg${safe ? '' : '.txt'}`;
}

/**
 * Returns a function that writes everything there is so far, so a long run that
 * is cut off still leaves its results behind. Each drawing is checked and
 * written only once.
 */
export function resultWriter(outDir: string): (results: BenchResults) => BenchResults {
  const drawings = new Map<ItemResult, { entry: DrawingEntry; file: string | null }>();

  const addDrawing = (item: ItemResult): void => {
    if (item.suite !== 'pelican' || drawings.has(item)) return;
    const renderable = item.svg !== undefined && checkSvg(item.svg).renderable;
    let file: string | null = null;
    if (item.svg !== undefined) {
      file = `drawings/${svgFileName(item, renderable)}`;
      fs.mkdirSync(path.join(outDir, 'drawings'), { recursive: true });
      fs.writeFileSync(path.join(outDir, file), item.svg);
    }
    const note = item.outcome === 'infra' ? `Error, not counted: ${item.errorCode}` : item.detail;
    const { row, title, prompt, repeat, svg = null } = item;
    drawings.set(item, { entry: { row, taskId: title, prompt, repeat, svg, note, renderable }, file });
  };

  return (results) => {
    fs.mkdirSync(outDir, { recursive: true });
    results.items.forEach(addDrawing);
    if (drawings.size > 0) {
      const mock = results.mock ? ' Mock provider: these are not real answers.' : '';
      fs.writeFileSync(
        path.join(outDir, 'drawings.html'),
        buildContactSheet(
          results.items.flatMap((item) => drawings.get(item)?.entry ?? []),
          `Seed ${results.settings.seed}, quality ${results.settings.quality}, ${results.startedAt}.${mock}`,
        ),
      );
    }
    const saved: BenchResults = {
      ...results,
      items: results.items.map((item) => {
        const { svg: _svg, ...rest } = item;
        const svgFile = drawings.get(item)?.file;
        return svgFile ? { ...rest, svgFile } : rest;
      }),
    };
    fs.writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify(saved, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'report.md'), buildReport(saved));
    return saved;
  };
}

export interface BenchIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Null when nobody can answer. */
  confirm: ((question: string) => Promise<boolean>) | null;
  signal?: AbortSignal;
  /** Called with a last-resort cleanup as soon as the temporary folder exists. */
  onServer?: (destroy: () => void) => void;
  baseEnv?: NodeJS.ProcessEnv;
  envFilePath?: string;
}

function readResults(file: string): BenchResults {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as BenchResults;
  if (parsed.version !== 1 || !Array.isArray(parsed.items)) throw new Error(`${file} is not a results.json of this benchmark.`);
  return parsed;
}

export async function runBench(argv: readonly string[], io: BenchIo): Promise<number> {
  const command = parseCommand(argv);
  if (command.kind === 'help') {
    io.stdout(HELP);
    return 0;
  }
  if (command.kind === 'compare') {
    io.stdout(buildComparison(readResults(command.before), readResults(command.after)));
    return 0;
  }

  if (command.kind === 'library') return runLibrary(command.options, io);

  const { options } = command;
  const entries: Entry[] = parseEntries(options.modes, options.providers);
  const plan = buildPlan({ ...options, entries });
  if (plan.length === 0) throw new Error('No task fits these options. The teamwork checks each need certain modes.');

  if (options.dryRun) {
    const assumed = estimateRunnable(plan, new Map(options.providers.map((id) => [id, null])));
    if (options.json) io.stdout(`${JSON.stringify({ dryRun: true, ...assumed.estimate }, null, 2)}\n`);
    else {
      io.stdout(assumed.text);
      io.stdout('Nothing was run. This counts every selected provider as ready.\n');
    }
    return 0;
  }

  return withSession(options, io, async (session) => {
    const { client, availability, providers, mock, signal, started, outDir } = session;
    const { estimate, text } = estimateRunnable(plan, availability);
    io.stderr(text);
    if (!(await mayStart(session, io, options.yes, estimate.max))) return 1;

    const checkout = describeCheckout(options.serverDir);
    const collect = (items: ItemResult[], interrupted: boolean): BenchResults => ({
      version: 1,
      mock,
      interrupted,
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      settings: {
        suites: options.suites,
        modes: entries.map((entry) => entry.id),
        providers,
        runs: options.runs,
        seed: options.seed,
        limit: options.limit,
        quality: options.quality,
        concurrency: options.concurrency,
        timeoutSeconds: options.timeoutMs / 1000,
        serverCommit: checkout.commit,
        serverModified: checkout.modified,
      },
      callEstimate: { usual: estimate.usual, max: estimate.max },
      items,
    });
    const write = resultWriter(outDir);
    let unsaved: ItemResult[] = [];
    let saveTimer: NodeJS.Timeout | undefined;
    try {
      const items = await runPlan({
        client,
        plan,
        availability,
        quality: options.quality,
        concurrency: options.concurrency,
        timeoutMs: options.timeoutMs,
        signal,
        onResults: (soFar, done, total) => {
          unsaved = soFar;
          saveTimer ??= setTimeout(() => {
            saveTimer = undefined;
            write(collect(unsaved, true));
          }, SAVE_INTERVAL_MS);
          io.stderr(`\r${done}/${total} tasks done`);
        },
        onNotice: (notice) => io.stderr(`\n${notice}\n`),
      });
      clearTimeout(saveTimer);
      const saved = write(collect(items, signal.aborted));
      io.stderr(`\n${mock ? 'Mock provider: the scores are meaningless.\n' : ''}`);
      if (options.json) io.stdout(`${JSON.stringify(saved, null, 2)}\n`);
      else io.stdout(`${buildReport(saved)}\n`);
      io.stderr(`Results: ${path.relative(process.cwd(), outDir) || '.'}\n`);
      return signal.aborted ? 130 : 0;
    } finally {
      clearTimeout(saveTimer);
    }
  });
}

export async function askOnTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}
