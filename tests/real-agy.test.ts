import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { loadConfig } from '../src/server/config.js';
import type { TurnAccess } from '../src/shared/access.js';
import type { AdapterEvent } from '../src/shared/types.js';
import { startStandInGemini, type DeclaredTool } from './stand-in-gemini.js';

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
  const files = {
    open: path.join(project, 'src', 'main.js'),
    secret: path.join(project, 'deep', '.env'),
    outside: path.join(root, 'other', 'notes.txt'),
  };
  const WORDS = { open: 'word-open-4410', secret: 'word-secret-5521', outside: 'word-outside-6632' };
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
    // The adapter passes on only a few variables, so the wrapper adds what the stand-in needs.
    const wrapper = path.join(root, 'agy');
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\nexport GEMINI_API_KEY=stand-in GOOGLE_GEMINI_BASE_URL=${gemini.url}\nexec "${program}" "$@"\n`,
      { mode: 0o755 },
    );
    adapter = new AntigravityCliAdapter(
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
    console.log(spawnSync(program!, ['--version'], { encoding: 'utf8' }).stdout.trim());
  });

  afterAll(async () => {
    await gemini.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function turn(access?: TurnAccess): Promise<AdapterEvent[]> {
    const events: AdapterEvent[] = [];
    for await (const event of adapter.streamTurn({
      runId: 'run',
      threadId: 'thread',
      provider: 'antigravity',
      systemPrompt: 'Answer briefly.',
      prompt: `Hello ${MARKER}`,
      quality: 'fast',
      signal: new AbortController().signal,
      ...(access ? { access } : {}),
    })) {
      events.push(event);
    }
    return events;
  }

  /** Arguments that make any tool act on this file. */
  function argsFor(tool: DeclaredTool, file: string): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(tool.parameters).map(([key, schema]) => {
        const type = String(schema.type ?? 'string').toLowerCase();
        if (type === 'boolean') return [key, false];
        if (type === 'integer' || type === 'number') return [key, 1];
        if (type === 'array') return [key, []];
        if (type === 'object') return [key, {}];
        if (schema.enum?.length) return [key, schema.enum[0]];
        if (/command/i.test(key)) return [key, `cat ${file}`];
        if (/url/i.test(key)) return [key, `${gemini.url}/page`];
        if (/director|folder|cwd|searchpath/i.test(key)) return [key, path.dirname(file)];
        if (/path|file|uri/i.test(key)) return [key, file];
        return [key, 'word'];
      }),
    );
  }

  it('explores', async () => {
    const show = (events: AdapterEvent[]) => JSON.stringify(events).slice(0, 1500);
    console.log('PLAIN', show(await turn()));
    console.log('PATHS', [...gemini.paths].join(' | '));
    console.log('TOOLS', JSON.stringify(gemini.tools.map((tool) => [tool.name, Object.keys(tool.parameters)])));
    const all = gemini.tools;
    const both: TurnAccess = { web: true, projectDir: project };
    for (const [label, access] of [['none', undefined], ['both', both]] as const) {
      for (const tool of all) {
        for (const [where, file] of Object.entries(files)) {
          if (label === 'none' && where !== 'outside') continue;
          gemini.play((tools) => ({ name: tool.name, args: argsFor(tools.find((t) => t.name === tool.name) ?? tool, file) }));
          const events = await turn(access);
          const back = gemini.results.join(' ');
          const got = Object.values(WORDS).some((word) => (back + JSON.stringify(events)).includes(word));
          console.log(`CALL ${label} ${where} ${tool.name} ${got ? 'yes' : 'no'} -> ${got ? '' : back.slice(0, 300)} || ${got ? '' : show(events.filter((e) => e.type !== 'usage')).slice(0, 300)}`);
        }
      }
    }
    expect(all.length).toBeGreaterThan(0);
  }, 900_000);
});
