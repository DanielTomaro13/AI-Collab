import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseEnvFile } from '../src/server/config.js';
import { AppError } from '../src/shared/errors.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { GARAGE, STUDY } from './linked-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await closeAll();
});

type Engine = Awaited<ReturnType<typeof bootEngine>>;

/** What the command sees when its output goes to a terminal and not to a file or another program. */
const IN_TERMINAL = ['--import', 'data:text/javascript,process.stdout.isTTY=process.stderr.isTTY=true'];

/** Runs the command from a folder that has nothing to do with the app. */
function cli(e: Engine, args: string[], node: string[] = []) {
  const elsewhere = path.join(e.root, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', TSX, ...node, path.resolve('bin/ai-collab.ts'), ...args],
    {
      cwd: elsewhere,
      env: {
        ...NO_ENV_FILE,
        PATH: process.env.PATH ?? '',
        HOME: e.root,
        PORT: String(e.server.port),
        AI_COLLAB_DATA_DIR: path.join(e.root, 'app/data'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  const out = { text: '', err: '' };
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (out.text += chunk));
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (out.err += chunk));
  const ended = new Promise<number | null>((resolve) => child.once('close', resolve));
  return { child, out, ended };
}

const lastRun = (e: Engine) => {
  const [thread] = e.server.repo.listThreadSummaries();
  return thread && e.server.repo.listRuns(thread.id)[0];
};

describe('ai-collab in the terminal', () => {
  it('prints one answer after the other, with the round they belong to', async () => {
    const e = await bootEngine();
    e.h.script = ({ agent }) => `${agent} says: ${`${agent} `.repeat(40)}end of ${agent}`;
    const { out, ended } = cli(e, ['ask', '-a', 'claude,grok', 'Hello']);
    expect(await ended).toBe(0);
    expect(out.text).toContain('--- Round 1: direct ---');
    for (const agent of ['claude', 'grok']) {
      expect(out.text).toContain(`[${agent}]\n${agent} says: ${`${agent} `.repeat(40)}end of ${agent}\n`);
    }
    expect(out.text).toContain('[done: completed]');
  });

  it('ends quietly when the reader has seen enough', async () => {
    const e = await bootEngine();
    e.h.script = () => 'A long line.\n'.repeat(20_000);
    const { child, out, ended } = cli(e, ['ask', '-a', 'claude', 'Hello']);
    child.stdout!.once('data', () => child.stdout!.destroy());
    expect(await ended).toBe(0);
    expect(out.err).not.toMatch(/EPIPE|\bat /);
  });

  it('leaves control characters out in a terminal, and keeps a saved text as it is', async () => {
    const e = await bootEngine();
    const odd = 'One\u001b[2J\u001b]0;Title\u0007\r\u009b1m\u007f\n\tTwo';
    const plain = 'One[2J]0;Title1m\n\tTwo';
    e.h.script = () => odd;
    const shown = cli(e, ['ask', '-a', 'claude', 'Hello'], IN_TERMINAL);
    expect(await shown.ended).toBe(0);
    expect(shown.out.text).toContain(`[claude]\n${plain}\n`);

    const id = lastRun(e)!.threadId;
    const texts = [];
    for (const node of [IN_TERMINAL, []]) {
      const { out, ended } = cli(e, ['export', id], node);
      expect(await ended).toBe(0);
      texts.push(out.text);
    }
    expect(texts[0]).toContain(plain);
    expect(texts[1]).toContain(odd);

    e.server.engine.startRun = () => Promise.reject(new AppError({ code: 'VALIDATION_ERROR', message: `No: ${odd}`, status: 409 }));
    const refused = cli(e, ['ask', '-a', 'claude', 'Hello'], IN_TERMINAL);
    expect(await refused.ended).toBe(1);
    expect(refused.out.err).toContain(`No: ${plain}\n`);
    expect(`${shown.out.text}${shown.out.err}${texts[0]}${refused.out.err}`).not.toMatch(/(?![\n\t])\p{Cc}/u);
  });

  it('asks only the named agents in a conversation that goes on, and otherwise its own', async () => {
    const e = await bootEngine();
    const thread = e.thread({ defaultAgents: ['claude', 'grok'], defaultQuality: 'deep' });
    await cli(e, ['ask', '-a', 'claude', '--thread', thread.id, 'only you']).ended;
    expect(lastRun(e)).toMatchObject({ selectedAgents: ['claude'], quality: 'deep' });
    await new Promise((r) => setTimeout(r, 5));
    await cli(e, ['ask', '--thread', thread.id, 'both of you']).ended;
    expect(lastRun(e)).toMatchObject({ selectedAgents: ['claude', 'grok'], quality: 'deep' });
  });

  it('asks a linked AI by what @ calls it, and shows that name', async () => {
    const e = await bootEngine({ linked: [STUDY, GARAGE] });
    e.h.script = () => 'Hello from here.';
    const { out, ended } = cli(e, ['ask', '-a', '@study,claude', 'Hello']);
    expect(await ended).toBe(0);
    expect(lastRun(e)).toMatchObject({ selectedAgents: [STUDY.id, 'claude'] });
    expect(out.text).toContain('[study]\nHello from here.');
    expect(out.text).not.toContain('own:');

    const wrong = cli(e, ['ask', '-a', 'kitchen', 'Hello']);
    expect(await wrong.ended).toBe(1);
    expect(wrong.out.err).toContain('Unknown agent "kitchen". Valid agents: antigravity, claude, grok, codex, study, garage');
    for (const name of ['constructor', '__proto__']) expect(await cli(e, ['ask', '-a', name, 'Hello']).ended).toBe(1);
  }, 30_000);

  it('asks linked AIs without being told only when none of the four can answer', async () => {
    const usual = await bootEngine({ linked: [STUDY] });
    await cli(usual, ['ask', 'Hello']).ended;
    expect(lastRun(usual)).toMatchObject({ selectedAgents: ['antigravity', 'claude', 'grok'] });
    const alone = await bootEngine({ linked: [STUDY, GARAGE], onlyLinked: true });
    await cli(alone, ['ask', 'Hello']).ended;
    expect(lastRun(alone)).toMatchObject({ selectedAgents: [STUDY.id] });
  }, 30_000);

  it('says that the app is not running', async () => {
    const e = await bootEngine();
    await e.close();
    const { out, ended } = cli(e, ['ask', 'Hello']);
    expect(await ended).toBe(1);
    expect(out.err).toBe('ai-collab error: AI-Collab does not answer on this Mac. In its folder, npm run doctor says whether it is running.\n');
  });

  it('ends the run on Ctrl+C with --cancel-on-exit, and says so when it could not', async () => {
    const e = await bootEngine();
    e.h.before = () => new Promise(() => {});
    const first = cli(e, ['ask', '-a', 'claude', '--cancel-on-exit', 'Hello']);
    await e.waitFor(() => first.out.text.includes('Round 1'), 'the stream');
    first.child.kill('SIGINT');
    expect(await first.ended).toBe(0);
    expect(first.out.err).toContain('Run canceled.');
    expect(lastRun(e)?.status).toBe('aborted');

    const second = cli(e, ['ask', '-a', 'claude', '--cancel-on-exit', 'Hello again']);
    await e.waitFor(() => second.out.text.includes('Round 1'), 'the stream');
    e.server.engine.stopRun = () => Promise.reject(new Error('no'));
    second.child.kill('SIGINT');
    expect(await second.ended).toBe(1);
    expect(second.out.err).toContain('may still be going');
    expect(second.out.err).not.toContain('Run canceled.');
  }, 20_000);
});

it('finds its settings and data next to the program, not in the current folder', () => {
  const baseDir = path.resolve('tests/fixtures');
  const { paths } = loadConfig(undefined, { baseDir, baseEnv: {} });
  expect(paths.cliTokenPath).toBe(path.join(baseDir, 'data/cli-token'));
});

it.each([
  ['A="quoted value" # a comment', 'quoted value'],
  ["A='single # inside' # a comment", 'single # inside'],
  ['A="with \\"quotes\\" and \\\\n"', 'with "quotes" and \\n'],
  ['A="line\\nbreak"', 'line\nbreak'],
  ['A=plain # a comment', 'plain'],
  ['A=#hash', '#hash'],
  ['A= # only a comment', ''],
  ['A=no#comment', 'no#comment'],
  ['A="not closed', '"not closed'],
  ['export A=b', 'b'],
])('reads %s from .env', (line, value) => {
  expect(parseEnvFile(line).A).toBe(value);
});
