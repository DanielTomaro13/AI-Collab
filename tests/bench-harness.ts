import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { runBench, type BenchIo } from '../bench/cli.js';
import type { BenchResults } from '../bench/report.js';
import { REPO_DIR } from '../bench/server.js';

export const E2E_TIMEOUT_MS = 90_000;

/**
 * Stands in for a provider CLI. It answers from the text it receives, so an
 * answer is right only when the app really passed that text on.
 */
const STAND_IN_CLI = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const name = path.basename(process.argv[1]);
const isGrok = name === 'grok';
const here = path.dirname(process.argv[1]);
if (process.argv.includes('--version')) { console.log('2.1.0'); process.exit(0); }
// The question whether somebody is signed in, which is not a model call.
if (['auth', 'models', 'login'].includes(process.argv[2])) { console.log('{"loggedIn":true}'); process.exit(0); }
if (isGrok) fs.writeFileSync(path.join(here, 'grok-home.txt'), process.env.GROK_HOME ?? '');
if (name === 'codex') fs.writeFileSync(path.join(here, 'codex-home.txt'), process.env.CODEX_HOME ?? '');
let text = '';
for await (const chunk of process.stdin) text += chunk;
// Claude gets its instructions in a file of their own, the others in the same text.
const file = process.argv.indexOf('--system-prompt-file');
const asked = (file < 0 ? '' : fs.readFileSync(process.argv[file + 1], 'utf8') + '\\n') + text;
fs.appendFileSync(path.join(here, name + '-asked.txt'), JSON.stringify(asked) + '\\n');
const options = JSON.parse(fs.readFileSync(path.join(here, 'options.json'), 'utf8'));
const log = path.join(here, name + '-calls.txt');
fs.appendFileSync(log, '.');
if (fs.statSync(log).size <= (options.failFirst?.[name] ?? 0)) {
  console.error('temporary failure');
  process.exit(1);
}
const last = (re) => [...text.matchAll(re)].at(-1);
const known = JSON.parse(fs.readFileSync(path.join(here, 'answers.json'), 'utf8')).find((a) => [a.find].flat().every((part) => asked.includes(part)));
let reply = 'I have no answer.';
const place = last(/takes place at ([\\w ]+?) and starts at (\\S+?)\\. Questions go to telephone extension (\\d+)/g);
const inAnswer = (letter) => text.split('<answer_' + letter + '_')[1]?.split('</answer_')[0] ?? '';
if (known?.prefers) reply = (['A', 'B'].find((letter) => inAnswer(letter).includes(known.prefers)) ?? 'tie') + ' | clear | It holds ' + known.prefers;
else if (known) reply = known.reply;
else if (place) {
  // Colleagues' newest answer counts, and a correction counts more.
  const agreed = last(/ANSWER: ([\\w ]+), (\\d\\d:\\d\\d), \\d+/g);
  const venue = last(/It is now ([\\w ]+), not/g)?.[1] ?? agreed?.[1] ?? place[1];
  const time = last(/It now starts at (\\S+), not/g)?.[1] ?? agreed?.[2] ?? place[2];
  reply = 'Notice.\\nANSWER: ' + [venue, time, place[3]].join(', ');
} else if (text.includes('Which code did you give number')) {
  const asked = last(/give number (\\d+)\\?/g)[1];
  const line = last(new RegExp('^' + asked + ' \\\\|.*\\\\| ([A-Z]{3}\\\\d{4})$', 'gm'));
  reply = 'ANSWER: ' + (line?.[1] ?? 'ZZZ0000');
} else if (text.includes('Write a register of 60')) {
  reply = Array.from({ length: 60 }, (_, i) => {
    const nn = String(i + 1).padStart(2, '0');
    const code = (isGrok ? 'GRK' : 'CLD') + (1000 + i * 37);
    return nn + ' | The Wandering Example ' + nn + ' | Alexandra Longname the ' + nn + 'th | Little Harbour Town | 18' + nn + ' | ' + code;
  }).join('\\n');
} else if (text.includes('Part 1 (naming)')) {
  reply = 'Part 1\\nLumivora, QX4071\\n\\nPart 2\\nLumivora opens tonight. Book Lumivora with code QX4071.\\n\\nANSWER: Lumivora, QX4071';
} else if (text.includes('that can be printed and used as it is')) {
  const count = Number(last(/Write exactly (\\d+) lines/g)[1]);
  reply = Array.from({ length: count }, (_, i) => i + 1 + '. Thing to do').join('\\n');
} else if (text.includes('Agree on a plan for a neighbourhood')) {
  const settled = last(/ANSWER: ([A-Z][a-z]+), (\\d{5})/g);
  const fresh = 'Green' + 'abcdefghij'[Date.now() % 10] + 'ale, ' + (10000 + (Date.now() % 80000));
  reply = 'The plan.\\nANSWER: ' + (settled ? settled[1] + ', ' + settled[2] : fresh);
}
await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 400));
const send = (event) => console.log(JSON.stringify(event));
if (reply === 'LIMIT') send({ type: 'result', is_error: true, result: 'You have hit your limit, resets at 5pm' });
else if (isGrok) send({ type: 'end', text: reply, usage: { input_tokens: 10, output_tokens: 5 } });
else if (name === 'codex') {
  send({ type: 'thread.started', thread_id: 'stand-in' });
  send({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: reply } });
  send({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
}
else {
  send({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
  send({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: options.costUsd ?? 0.002, usage: { input_tokens: 10, output_tokens: 5 } });
}
`;

export interface StandInAnswer {
  /** All of these have to be in the instructions or in the question. */
  find: string | string[];
  reply?: string;
  /** For a judge: it takes the answer that holds this. */
  prefers?: string;
}

export interface StandInOptions {
  /** The first calls of each named CLI that exit with an error. */
  failFirst?: { claude?: number; grok?: number };
  /** Price the claude stand-in reports for each call. */
  costUsd?: number;
  /** Time each call takes (default: 400). */
  delayMs?: number;
}

/** Runs the benchmark with stand-in CLIs and folders that are deleted after each test. */
export function benchHarness() {
  let base = '';
  let tmpBefore: string | undefined;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-bench-test-')));
    fs.mkdirSync(path.join(base, 'tmp'));
    tmpBefore = process.env.TMPDIR;
    process.env.TMPDIR = path.join(base, 'tmp');
  });

  afterEach(() => {
    if (tmpBefore === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpBefore;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const inside = (...parts: string[]): string => path.join(base, ...parts);

  const environment = (env: Record<string, string>): Record<string, string> => ({
    PATH: process.env.PATH!,
    HOME: base,
    TMPDIR: inside('tmp'),
    AI_COLLAB_DATA_DIR: inside('owner'),
    ...env,
  });

  async function bench(args: string[], env: Record<string, string>, extra: Partial<BenchIo> = {}) {
    let [stdout, stderr] = ['', ''];
    const code = await runBench(['--out', inside('out'), ...args], {
      stdout: (t) => void (stdout += t),
      stderr: (t) => void (stderr += t),
      confirm: null,
      baseEnv: environment(env),
      envFilePath: inside('.env'),
      ...extra,
    });
    const file = inside('out', 'results.json');
    const results = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as BenchResults) : null;
    return { code, stdout, stderr, results };
  }

  function standIns(answers: StandInAnswer[], options: StandInOptions = {}): Record<string, string> {
    fs.mkdirSync(inside('bin'));
    fs.writeFileSync(inside('bin', 'package.json'), '{"type":"module"}');
    fs.writeFileSync(inside('bin', 'answers.json'), JSON.stringify(answers));
    fs.writeFileSync(inside('bin', 'options.json'), JSON.stringify(options));
    for (const name of ['claude', 'grok', 'codex']) fs.writeFileSync(inside('bin', name), STAND_IN_CLI, { mode: 0o755 });
    return { CLAUDE_BIN: inside('bin', 'claude'), GROK_BIN: inside('bin', 'grok'), CODEX_BIN: inside('bin', 'codex'), SANDBOX_MODE: 'off' };
  }

  /** Times the stand-in was asked something. */
  const calls = (name: 'claude' | 'grok'): number => {
    const log = inside('bin', `${name}-calls.txt`);
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0;
  };

  /** Everything the stand-in was sent, call by call. */
  const asked = (name: 'claude' | 'grok'): string[] => {
    const log = inside('bin', `${name}-asked.txt`);
    if (!fs.existsSync(log)) return [];
    return fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string);
  };

  /** A copy of this checkout in which one server file differs. */
  function checkout(file: string, from: string, to: string): string {
    const copy = inside('checkout');
    fs.cpSync(path.join(REPO_DIR, 'src'), path.join(copy, 'src'), { recursive: true });
    fs.copyFileSync(path.join(REPO_DIR, 'package.json'), path.join(copy, 'package.json'));
    fs.symlinkSync(fs.realpathSync(path.join(REPO_DIR, 'node_modules')), path.join(copy, 'node_modules'));
    const target = path.join(copy, 'src', 'server', file);
    const source = fs.readFileSync(target, 'utf8');
    if (!source.includes(from)) throw new Error(`${file} does not contain "${from}"`);
    fs.writeFileSync(target, source.replaceAll(from, to));
    return copy;
  }

  const leftovers = (): string[] => fs.readdirSync(inside('tmp')).filter((name) => name.startsWith('ai-collab-bench-'));

  return { bench, standIns, calls, asked, checkout, environment, inside, leftovers };
}
