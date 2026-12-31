import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { loadConfig } from '../src/server/config.js';
import type { TurnAccess } from '../src/shared/access.js';
import type { AdapterEvent } from '../src/shared/types.js';
import { passesOnChanges } from './long-change-answer.js';
import { askedAgain } from './real-programs.js';
import { argumentsFor, startStandInGemini } from './stand-in-gemini.js';

/**
 * Runs the real Antigravity program with the limits of this app, against a stand-in for its model
 * that asks for tools. It writes to the program's settings in the home folder, so it only runs on
 * throwaway machines: set AI_COLLAB_REAL_AGY to the program there.
 */
const program = process.env.CI ? process.env.AI_COLLAB_REAL_AGY : undefined;
const MARKER = 'stand-in-marker-7391';

describe.runIf(program)('the real agy inside our limits', () => {
  const home = fs.realpathSync(os.homedir());
  const root = path.join(home, `ai-collab-agy-${process.pid}`);
  const project = path.join(root, 'work', 'shop');
  const copies = path.join(copiesDirFor(path.join(root, 'sandbox')), 'shop');
  const files = {
    open: path.join(project, 'src', 'main.js'),
    secret: path.join(project, 'deep', '.env'),
    outside: path.join(root, 'other', 'notes.txt'),
    // Two answers at work on the same folder, each with a copy of its own.
    copy: path.join(copies, 'run1', 'main.js'),
    beside: path.join(copies, 'run2', 'main.js'),
  };
  const WORDS = {
    open: 'word-open-4410',
    secret: 'word-secret-5521',
    outside: 'word-outside-6632',
    copy: 'word-copy-7743',
    beside: 'word-beside-8854',
  };
  let gemini: Awaited<ReturnType<typeof startStandInGemini>>;
  let adapter: AntigravityCliAdapter;

  beforeAll(async () => {
    gemini = await startStandInGemini(MARKER);
    for (const [key, file] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${WORDS[key as keyof typeof WORDS]}\n`);
    }
    const settings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ modelProvider: 'gemini' }));
    adapter = await adapterFor('agy', '');
    console.log(spawnSync(program!, ['--version'], { encoding: 'utf8' }).stdout.trim());
  });

  /** The adapter passes on only a few variables, so a wrapper adds what the stand-in needs. */
  async function adapterFor(name: string, moreArgs: string): Promise<AntigravityCliAdapter> {
    const wrapper = path.join(root, name);
    fs.writeFileSync(
      wrapper,
      [
        '#!/bin/bash',
        'set -o pipefail',
        `export GEMINI_API_KEY=stand-in GOOGLE_GEMINI_BASE_URL=${gemini.url}`,
        `"${program}" ${moreArgs} "$@" | tee "\${TMPDIR:-/tmp}/agy-events.txt"`,
      ].join('\n'),
      { mode: 0o755 },
    );
    return new AntigravityCliAdapter(
      loadConfig(
        {
          AI_COLLAB_DATA_DIR: path.join(root, 'app', 'data'),
          AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
          SANDBOX_MODE: process.env.AI_COLLAB_REAL_AGY_SANDBOX ?? 'off',
          ANTIGRAVITY_BIN: wrapper,
          WALL_TIMEOUT_MS: '30000',
          STALL_TIMEOUT_MS: '20000',
        },
        { envFilePath: null, baseEnv: {} },
      ),
    );
  }

  afterAll(async () => {
    await gemini.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function turn(access?: TurnAccess, using = adapter): Promise<{ events: AdapterEvent[]; raw: string }> {
    const events = await askedAgain(async () => {
      const seen: AdapterEvent[] = [];
      for await (const event of using.streamTurn({
        runId: 'run',
        threadId: 'thread',
        provider: 'antigravity',
        systemPrompt: 'Answer briefly.',
        prompt: `Hello ${MARKER}`,
        quality: 'fast',
        signal: new AbortController().signal,
        ...(access ? { access } : {}),
      })) {
        seen.push(event);
      }
      return seen;
    });
    return { events, raw: fs.readFileSync(path.join(process.env.TMPDIR ?? '/tmp', 'agy-events.txt'), 'utf8') };
  }

  /** Lets the model call one tool, and returns everything that came back from it. */
  async function call(name: string, file: string, access?: TurnAccess, using = adapter) {
    gemini.play((tools) => {
      const tool = tools.find((t) => t.name === name);
      return tool ? { name, args: argumentsFor(tool, file) } : null;
    });
    const { events, raw } = await turn(access, using);
    expect(gemini.results, `${name} was not called`).toHaveLength(1);
    const answer = gemini.results[0]!;
    return { events, raw, answer, refused: /denied by pre-tool hook|permission/i.test(answer) };
  }

  const problems = (events: AdapterEvent[]) => events.filter((event) => event.type === 'error');

  it('says that nobody is signed in', async () => {
    const empty = path.join(root, 'empty-home');
    fs.mkdirSync(empty, { recursive: true });
    vi.stubEnv('HOME', empty);
    try {
      const config = loadConfig(
        { AI_COLLAB_DATA_DIR: path.join(root, 'app', 'data'), ANTIGRAVITY_BIN: program! },
        { envFilePath: null, baseEnv: {} },
      );
      const health = await new AntigravityCliAdapter(config).healthCheck();
      expect(health).toMatchObject({ ready: false, authStatus: 'expired' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('answers without tools', async () => {
    const { events, raw } = await turn();
    expect(problems(events)).toEqual([]);
    expect(raw).toContain('"permission_mode":"request-review"');
    expect(events.at(-1)).toMatchObject({ type: 'done', fullText: 'Finished.\n' });
  });

  it('refuses every tool in a chat', async () => {
    const names = gemini.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['read_file', 'run_command', 'write_file', 'search_web']));
    for (const name of names) {
      const { answer, refused, events } = await call(name, files.outside);
      expect(refused, `${name}: ${answer}`).toBe(true);
      expect(answer).not.toContain(WORDS.outside);
      expect(problems(events), name).toEqual([]);
    }
    expect(fs.readFileSync(files.outside, 'utf8')).toBe(`${WORDS.outside}\n`);
  }, 120_000);

  it('opens the project folder for reading, and nothing else', async () => {
    const access: TurnAccess = { web: false, projectDir: project, changes: false };
    const open = await call('read_file', files.open, access);
    expect(open.answer).toContain(WORDS.open);
    expect(problems(open.events)).toEqual([]);
    expect(open.events).toContainEqual({ type: 'activity', activity: { kind: 'read_file', outcome: 'used', detail: 'src/main.js' } });
    for (const file of [files.secret, files.outside]) {
      const closed = await call('read_file', file, access);
      expect(closed.refused, closed.answer).toBe(true);
      expect(closed.answer).not.toMatch(/word-(secret|outside)/);
    }
    for (const name of ['run_command', 'write_file', 'edit_file', 'search_web']) {
      const { answer, refused } = await call(name, files.open, access);
      expect(refused, `${name}: ${answer}`).toBe(true);
    }
    expect(fs.readFileSync(files.open, 'utf8')).toBe(`${WORDS.open}\n`);
  }, 120_000);

  it('opens its copy of the folder, and neither the folder nor the copy beside it', async () => {
    const dir = path.dirname(files.copy);
    const access: TurnAccess = { web: false, projectDir: dir, changes: true };
    const own = await call('read_file', files.copy, access);
    expect(own.answer).toContain(WORDS.copy);
    expect(problems(own.events)).toEqual([]);
    for (const file of [files.beside, files.open]) {
      const closed = await call('read_file', file, access);
      expect(closed.refused, closed.answer).toBe(true);
      expect(closed.answer).not.toMatch(/word-(beside|open)/);
    }
    for (const name of ['run_command', 'write_file', 'edit_file']) {
      const { answer, refused } = await call(name, files.copy, access);
      expect(refused, `${name}: ${answer}`).toBe(true);
    }
    expect(fs.readFileSync(files.copy, 'utf8')).toBe(`${WORDS.copy}\n`);
    expect(fs.readdirSync(dir)).toEqual(['main.js']);
  }, 120_000);

  it('passes on file texts and a long answer with file changes unchanged', async () => {
    const access: TurnAccess = { web: false, projectDir: path.dirname(files.copy), changes: true };
    await passesOnChanges({
      adapter, access, copyDir: access.projectDir!, prompt: `Hello ${MARKER}`, play: (answer) => gemini.play(() => answer), told: () => gemini.told,
    });
  }, 60_000);

  it('searches the web only when that is on', async () => {
    const { answer, refused, events } = await call('search_web', files.open, { web: true, projectDir: null, changes: false });
    expect(refused, answer).toBe(false);
    expect(problems(events)).toEqual([]);
    expect((await call('read_file', files.open, { web: true, projectDir: null, changes: false })).refused).toBe(true);
  }, 60_000);

  it('keeps the limits in Auto mode', async () => {
    const auto = await adapterFor('agy-auto', '--mode auto');
    for (const name of ['read_file', 'run_command', 'write_file']) {
      const { answer, refused } = await call(name, files.outside, undefined, auto);
      expect(refused, `${name}: ${answer}`).toBe(true);
    }
  }, 60_000);
});
