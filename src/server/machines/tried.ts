import path from 'node:path';
import { MACHINE_LIMITS, REFUSAL_WORDS, type MachineTool, type StepState } from '../../shared/machines.js';
import { readCommandLine } from './command-line.js';
import { RESULTS } from './made.js';
import { shortened } from './one-line.js';
import type { TriedOf } from './project/types.js';

/**
 * Whether somebody tried what is on the card. It comes from the steps that the app has written down, never from what an AI says
 * about them. Where there is a doubt it says less: that nobody knows how the test ended, or that something was changed after it.
 */

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

/** These do nothing else than test, check or build. */
const TOOLS = words(
  'vitest jest mocha ava jasmine tap tape karma cypress tsc vue-tsc svelte-check eslint oxlint stylelint webpack rollup esbuild tsup ' +
  'pytest py.test tox nox unittest mypy pyright flake8 pylint phpunit pest phpstan psalm rspec rubocop ctest ninja xcodebuild bats ' +
  'shellcheck hadolint actionlint golangci-lint staticcheck',
);
/** What scripts and targets are called that do. */
const WORK = words(
  'test tests spec specs e2e unit integration check checks lint typecheck types tsc build compile assemble verify validate ci coverage ' +
  'vitest jest mocha pytest eslint playwright cypress',
);
/** Their first word says what they do. */
const BY_FIRST_WORD = new Map(Object.entries({
  cargo: words('test nextest build check clippy'), go: words('test build vet'), deno: words('test check lint'), swift: words('test build'),
  dotnet: words('test build'), mix: words('test compile'), flutter: words('test analyze build'), dart: words('test analyze compile'),
  zig: words('test build'), vite: words('build'), next: words('build lint'), nuxt: words('build typecheck'), astro: words('build check'),
  biome: words('check lint ci'), ruff: words('check'), playwright: words('test'), ng: words('test build lint e2e'), composer: words('test'),
}));
/** What they do can stand anywhere behind them. */
const BY_ANY_WORD = words('make gmake just task rake nx turbo lerna gradle gradlew mvn mvnw');
/** Without a target these build what there is. */
const BUILDS_ALONE = words('make gmake');
const BY_FLAG = new Map(Object.entries({
  node: words('--test --check'), prettier: words('--check -c'), black: words('--check'), cmake: words('--build'), mvn: words('package install'), mvnw: words('package install'),
}));
const PACKAGES = words('npm pnpm yarn bun');
/** The word behind these is their own and names no script. */
const WITH_VALUE = words('--prefix --dir --cwd --filter --workspace -C -F -w');
const SHELLS = words('bash sh zsh dash');
/** They run a file. */
const RUNNERS = /^(?:node|tsx|ts-node|deno|bun|python[\d.]*|ruby|perl|php|bash|sh|zsh|dash)$/;
const WITH_COMMAND = words('manage.py setup.py artisan');

/** Before the command itself. It ends as that does. */
const BEFORE = words('time exec command nohup sudo env nice timeout xvfb-run cross-env npx bunx pnpx corepack');
const BEFORE_IN_TWO = words('npm-exec pnpm-exec pnpm-dlx yarn-exec yarn-dlx bun-x poetry-run uv-run pipenv-run pdm-run hatch-run rye-run bundle-exec');
const OF_THE_SHELL = words('if then else elif while until do {');
/** Nothing was tried with one of these. */
const ONLY_TELLS = words('--version --help -h --init --showConfig --print-config --listTests --collect-only --list --dry-run --no-run');
/** With these it ends well although nothing was tested, or although something was found. */
const ALWAYS_WELL = words('--if-present --passWithNoTests --pass-with-no-tests --exit-zero --ignore-errors');
/** After these nobody knows what a number at the end means, or whether the rest comes at all. */
const TURNS_AWAY = words('eval trap function return break');
/** These leave every file in its place. */
const KEEPS_FILES = words(
  'cd ls cat head tail wc grep egrep rg pwd echo printf which file stat du df tree diff sort uniq cut tr date sleep true wait ps test [ [[ ' +
  'mkdir touch cp curl set export jq sed exit fi done esac }',
);
const GIT_KEEPS_FILES = words('status diff log show add commit branch ls-files rev-parse blame init config');

interface Command {
  name: string;
  args: string[];
  /** Where it begins in the line. */
  at: number;
  /** Its number is turned around, so it says the opposite. */
  isTurned: boolean;
  /** Nothing comes after it. */
  isLast: boolean;
}

/** `src/run-tests.sh`, `lint:css`, `:app:testDebug`: one of the words in it is enough. */
const isNamedSo = (name: string): boolean =>
  path.posix.basename(name).replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase().split(/[^a-z0-9]+/).some((part) => WORK.has(part));

/** The command itself, without what stands before it. Without a name: it only sets a variable, or makes a file empty. */
function commandIn(given: readonly string[], at: number): Command {
  const rest = [...given];
  let isTurned = false;
  let isLast = false;
  for (;;) {
    const [first, second] = rest;
    if (first === undefined) return { name: '', args: [], at, isTurned, isLast };
    // It only says where the command lies.
    if (first === 'command' && /^-[vV]$/.test(second ?? '')) return { name: 'which', args: rest.slice(2), at, isTurned, isLast };
    if (first === '!') isTurned = !isTurned;
    const isBefore = BEFORE.has(first);
    if (first === 'exec') isLast = true;
    if (second !== undefined && BEFORE_IN_TWO.has(`${first}-${second}`)) rest.splice(0, 2);
    else if (first === '!' || isBefore || OF_THE_SHELL.has(first) || /^\w+\+?=/.test(first)) rest.shift();
    else break;
    // `timeout -k 5 60`
    if (isBefore) while (rest[0] !== undefined && /^(?:-.*|\d+[smhd]?)$/.test(rest[0])) rest.shift();
    if (rest[0] === '--') rest.shift();
  }
  if (/^python[\d.]*$/.test(rest[0]!) && rest[1] === '-m' && rest[2]) rest.splice(0, 2);
  return { name: rest[0]!, args: rest.slice(1), at, isTurned, isLast: isLast || rest[0] === 'exit' };
}

/** Of `npm run test`, `yarn workspace shop lint` and the like. */
function scriptIn(name: string, args: readonly string[]): string | undefined {
  const plain = args.filter((arg, i) => !arg.startsWith('-') && !WITH_VALUE.has(args[i - 1] ?? ''));
  if (plain[0] === 'workspace') plain.splice(0, 2);
  const run = plain.findIndex((arg) => arg === 'run' || arg === 'run-script');
  if (run >= 0) return plain[run + 1];
  if (name === 'npm') return /^(?:t|tst|test)$/.test(plain[0] ?? '') ? 'test' : undefined;
  // For the others any word can be a script.
  return plain[0];
}

/** Whether it tests, checks or builds something. */
function isTry({ name, args: all }: Pick<Command, 'name' | 'args'>): boolean {
  const args = all.includes('--') ? all.slice(0, all.indexOf('--')) : all;
  const base = path.posix.basename(name);
  if (args.some((arg) => ONLY_TELLS.has(arg)) || (args.length === 1 && args[0] === '-v' && !base.startsWith('py'))) return false;
  if (TOOLS.has(base) || args.some((arg) => BY_FLAG.get(base)?.has(arg))) return true;
  const plain = args.filter((arg) => !/^[-+]/.test(arg));
  const firstWords = BY_FIRST_WORD.get(base);
  if (firstWords) return firstWords.has(plain[0] ?? '');
  if (BY_ANY_WORD.has(base)) return plain.some(isNamedSo) || (BUILDS_ALONE.has(base) && plain.length === 0);
  if (PACKAGES.has(base) && isNamedSo(scriptIn(base, args) ?? '')) return true;
  if (RUNNERS.test(base)) {
    const [file, command = ''] = plain;
    if (!file || /\s/.test(file)) return false;
    // The program stands in the line itself.
    if (!SHELLS.has(base) && args.slice(0, args.indexOf(file)).some((arg) => /^-(?:\w*[eEcpr]|-eval|-print)$/.test(arg))) return false;
    if (WITH_COMMAND.has(path.posix.basename(file))) return isNamedSo(command);
    return TOOLS.has(path.posix.basename(file).replace(/\.\w+$/, '')) || isNamedSo(file);
  }
  return name.includes('/') && isNamedSo(name);
}

const mayDelete = (command: Command): boolean => {
  const { name, args } = command;
  if (name === '' || KEEPS_FILES.has(name) || isTry(command)) return false;
  return !(name === 'git' && GIT_KEEPS_FILES.has(args[0] ?? '')) && !(name === 'find' && !args.some((arg) => /^-(?:delete|exec|ok)/.test(arg)));
};

interface Line {
  commands: Command[];
  isChain: boolean;
  isWhole: boolean;
}

/** The commands of a line, also those that a shell in it is given as a text. */
function linesIn(text: string, depth = 0): Line {
  const read = readCommandLine(text);
  let { isChain, isWhole } = read;
  const commands = read.commands.flatMap(({ words: given, at }): Command[] => {
    const command = commandIn(given, at);
    const { name, args } = command;
    // `bash -euo pipefail -c "…"`
    const firstPlain = args.findIndex((arg) => !arg.startsWith('-') && arg !== 'pipefail');
    const inner = SHELLS.has(path.posix.basename(name)) && /^-[a-z]*c$/.test(args[firstPlain - 1] ?? '') ? args[firstPlain] : undefined;
    if (inner === undefined || depth > 2) return [command];
    const line = linesIn(inner, depth + 1);
    isChain &&= line.isChain;
    isWhole &&= line.isWhole;
    return line.commands.map((one) => ({ ...one, at, isTurned: one.isTurned !== command.isTurned }));
  });
  return { commands, isChain, isWhole };
}

export interface Attempt {
  /** Where the test begins in the line. */
  at: number;
  /** When the whole ended well, the test did. */
  tellsWell: boolean;
  /** When it did not, that was the test. */
  tellsError: boolean;
  /** Nothing in the line after the test can have deleted a file. */
  keepsFiles: boolean;
}

/** What a line for bash tried. Null: it tested, checked and built nothing. */
export function attemptIn(text: string): Attempt | null {
  const { commands, isChain, isWhole } = linesIn(text);
  const first = commands.findIndex(isTry);
  if (first < 0) return null;
  const isPlain =
    isChain &&
    !commands.some(({ name, isTurned, isLast }, i) => isTurned || TURNS_AWAY.has(name) || (isLast && i < commands.length - 1)) &&
    !commands.some((command) => isTry(command) && command.args.some((arg) => ALWAYS_WELL.has(arg)));
  return {
    at: commands[first]!.at,
    tellsWell: isPlain,
    tellsError: isPlain && isTry(commands.at(-1)!),
    keepsFiles: isWhole && !commands.slice(first).some(mayDelete),
  };
}

/** Whether a command can have taken a file away. */
export function mayDeleteFiles(text: string): boolean {
  const { commands, isWhole } = linesIn(text);
  return !isWhole || commands.some(mayDelete);
}

interface Row {
  tool: MachineTool;
  command: string;
  state: StepState;
  exitCode: number | null;
  tail: string;
  startedAt: number;
  endedAt: number | null;
}

/** The newest first. Without what is not in the machine any more: of the one before it, and of answers that were taken back. */
const STEPS = `SELECT s.tool, s.command, s.state, s.exit_code AS exitCode, substr(s.tail, 1, 200) AS tail, s.started_at AS startedAt, s.ended_at AS endedAt
  FROM machine_steps s JOIN machines m ON m.id = s.machine_id
  WHERE s.machine_id = ? AND s.started_at >= m.made_at AND s.tool IN ('workspace_run', 'workspace_write', 'workspace_change')
    AND NOT EXISTS (SELECT 1 FROM machine_answers a WHERE a.message_id = s.message_id AND a.taken_back_at >= s.started_at)
  ORDER BY s.started_at DESC, s.rowid DESC`;

/** The most of a command that a screen has a line for. */
const COMMAND_CHARS = 120;
const REFUSED: ReadonlySet<string> = new Set(Object.entries(REFUSAL_WORDS).flatMap(([code, said]) => (code === 'failed' ? [] : [said])));
/** Refused before anything was done. */
const wasDone = ({ state, exitCode, tail }: Row): boolean => !(state === 'failed' && exitCode === null && REFUSED.has(tail));
/** Only its beginning was kept. */
const isCut = ({ command }: Row): boolean => Buffer.byteLength(command) > MACHINE_LIMITS.stepTailBytes - 4;

/** A finished file for the person is no change in the project. */
const isInResults = (command: string): boolean => path.posix.relative('/work', path.posix.resolve('/work', command)).startsWith(`${RESULTS}/`);
const changes = ({ tool, state, command }: Row): boolean => tool !== 'workspace_run' && state !== 'failed' && !isInResults(command);
const deletes = (step: Row): boolean => step.tool === 'workspace_run' && (isCut(step) || mayDeleteFiles(step.command));

/** As it was given when it is short. Otherwise from the test on. */
function shownCommand(command: string, at: number): string {
  const whole = shortened(command, COMMAND_CHARS + 1);
  return at === 0 || [...whole].length <= COMMAND_CHARS ? shortened(command, COMMAND_CHARS) : `…${shortened(command.slice(at), COMMAND_CHARS - 1)}`;
}

export const triedOf: TriedOf = (db, { machineId, changedAt, others, hasDeleted = true }) => {
  const steps = db.all<Row>(STEPS, machineId).filter(wasDone);
  for (const step of steps) {
    const attempt = step.tool === 'workspace_run' ? attemptIn(step.command) : null;
    if (!attempt) continue;
    const { state, exitCode, startedAt, endedAt, command } = step;
    // Several steps can go on at the same time, so what counts is that a step had not ended before.
    const since = steps.filter((one) => one !== step && (one.endedAt === null || one.endedAt >= startedAt));
    const isAfter =
      (changedAt === null || changedAt < startedAt) && !since.some(changes) &&
      // When a file was deleted, nobody can say.
      ((!hasDeleted && changedAt !== null) || (attempt.keepsFiles && !isCut(step) && !since.some(deletes)));
    const isKnown = !isCut(step) && exitCode !== null;
    const isWell = isKnown && state === 'done' && exitCode === 0 && attempt.tellsWell;
    const isError = isKnown && state === 'failed' && exitCode !== 0 && attempt.tellsError;
    return {
      command: shownCommand(command, attempt.at),
      end: isWell ? 'well' : isError ? 'error' : 'unknown',
      code: isError ? exitCode : null,
      at: endedAt ?? startedAt,
      isAfter,
      others,
    };
  }
  return null;
};
