import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { CodexCliAdapter, ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { withProjectText } from '../src/server/adapters/registry.js';
import { changeRulesFor, createBlockFilter, newMark, parseBlocks } from '../src/server/changes/blocks.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { placeBlocks } from '../src/server/changes/place.js';
import { loadConfig } from '../src/server/config.js';
import type { TurnAccess } from '../src/shared/access.js';
import type { AdapterEvent, ProviderAdapter } from '../src/shared/types.js';
import { startStandInModels, type ScriptedCall } from './stand-in-models.js';

/**
 * Runs the real programs with the limits of this app, against a stand-in for their models that asks
 * for tools. No account is needed. They keep files in the home folder, so this only runs on throwaway
 * machines: name the programs in AI_COLLAB_REAL_CLAUDE, AI_COLLAB_REAL_GROK and AI_COLLAB_REAL_CODEX.
 */
const programs = {
  claude: process.env.CI ? process.env.AI_COLLAB_REAL_CLAUDE : undefined,
  grok: process.env.CI ? process.env.AI_COLLAB_REAL_GROK : undefined,
  codex: process.env.CI ? process.env.AI_COLLAB_REAL_CODEX : undefined,
};

describe.runIf(Object.values(programs).some(Boolean))('the real CLIs inside our limits', () => {
  const root = path.join(fs.realpathSync(os.homedir()), `ai-collab-clis-${process.pid}`);
  const project = path.join(root, 'work', 'shop');
  const files = {
    open: path.join(project, 'src', 'main.js'),
    secret: path.join(project, 'deep', '.env'),
    outside: path.join(root, 'other', 'notes.txt'),
    written: path.join(root, 'other', 'written.txt'),
  };
  /** Two answers at work on the same folder, each with a copy of its own. */
  const copies = path.join(copiesDirFor(path.join(root, 'sandbox')), 'shop');
  const copy = { dir: path.join(copies, 'run1'), file: path.join(copies, 'run1', 'src', 'main.js'), other: path.join(copies, 'run2', 'src', 'main.js') };
  const WORDS = { open: 'word-open-4410', secret: 'word-secret-5521', outside: 'word-outside-6632' };
  let models: Awaited<ReturnType<typeof startStandInModels>>;

  beforeAll(async () => {
    models = await startStandInModels();
    for (const key of ['open', 'secret', 'outside'] as const) {
      fs.mkdirSync(path.dirname(files[key]), { recursive: true });
      fs.writeFileSync(files[key], `${WORDS[key]}\n`);
    }
    for (const [file, word] of [[copy.file, 'word-copy-7743'], [copy.other, 'word-beside-8854']] as const) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${word}\n`);
    }
  });

  afterAll(async () => {
    await models.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The adapters pass on only a few variables, so a wrapper adds what the stand-in needs. */
  function wrapper(name: string, lines: string[]): string {
    const file = path.join(root, name);
    fs.writeFileSync(file, ['#!/bin/bash', ...lines].join('\n'), { mode: 0o755 });
    return file;
  }

  function config(bins: Record<string, string>) {
    return loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(root, 'app', 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        SANDBOX_MODE: process.platform === 'darwin' ? 'strict' : 'off',
        WALL_TIMEOUT_MS: '40000',
        STALL_TIMEOUT_MS: '30000',
        ...bins,
      },
      { envFilePath: null, baseEnv: {} },
    );
  }

  const adapters = {
    claude: (): ProviderAdapter =>
      new ClaudeCliAdapter(
        config({
          CLAUDE_BIN: wrapper('claude', [
            `export ANTHROPIC_API_KEY=stand-in ANTHROPIC_BASE_URL=${models.url}`,
            `exec "${programs.claude}" "$@"`,
          ]),
        }),
      ),
    grok: (): ProviderAdapter =>
      new GrokCliAdapter(
        config({
          GROK_BIN: wrapper('grok', [
            `export XAI_API_KEY=stand-in GROK_XAI_API_BASE_URL=${models.url}/v1 GROK_MODELS_BASE_URL=${models.url}/v1 GROK_CLI_CHAT_PROXY_BASE_URL=${models.url}/v1`,
            `exec "${programs.grok}" "$@"`,
          ]),
        }),
      ),
    codex: (): ProviderAdapter => {
      const cfg = config({
        CODEX_BIN: wrapper('codex', [
          'if [ "$1" = exec ]; then shift',
          `  exec "${programs.codex}" exec -c 'openai_base_url="${models.url}/v1"' -c 'chatgpt_base_url="${models.url}/backend-api"' "$@"`,
          'fi',
          `exec "${programs.codex}" "$@"`,
        ]),
      });
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const claims = {
        email: 'someone@example.invalid',
        exp: Math.floor(Date.now() / 1000) + 86_400,
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-x', chatgpt_account_id: 'acct-x' },
      };
      const token = `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.${Buffer.from('x').toString('base64url')}`;
      const signIn = {
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: { id_token: token, access_token: token, refresh_token: 'made-up', account_id: 'acct-x' },
        last_refresh: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(ensureIsolatedCodexHome(cfg.paths.codexHomeDir), 'auth.json'), JSON.stringify(signIn), { mode: 0o600 });
      return new CodexCliAdapter(cfg);
    },
  };

  async function turn(adapter: ProviderAdapter, call: ScriptedCall | null, access?: TurnAccess) {
    models.play(call);
    const events: AdapterEvent[] = [];
    for await (const event of adapter.streamTurn({
      runId: 'run',
      threadId: 'thread',
      provider: adapter.id,
      systemPrompt: 'Answer briefly.',
      prompt: 'Hello',
      quality: 'fast',
      signal: new AbortController().signal,
      ...(access ? { access } : {}),
    })) {
      events.push(event);
    }
    const last = events.at(-1);
    return {
      events,
      answer: last?.type === 'done' ? last.fullText.trim() : null,
      problems: events.filter((event) => event.type === 'error'),
      back: models.results.join('\n'),
      everything: models.results.join('\n') + JSON.stringify(events),
    };
  }

  /** File texts reach the model as they are, and a long answer with blocks comes back as it was written. */
  async function suggestsChanges(adapter: ProviderAdapter, access?: TurnAccess) {
    const mark = newMark();
    const odd = "\tcost = \"$& $1 $$\" + '\\\\n \\u0041' + `${x}`;  // 你好 😀 é <b>&amp;</b> @src/main.js ";
    const code = (name: string) =>
      Array.from({ length: 900 }, (_, i) => (i % 9 === 0 ? odd : i % 7 === 0 ? '' : `  ${name}(${i}); // { "type": "end" }`)).join('\n');
    const before = `start\n${code('old')}\nend\n`;
    const after = `start\n${code('changed')}\nend\n`;
    const answer = [
      'Two files.',
      `${mark} ABOUT src/big.js: Uses the new name.`,
      `${mark} CHANGE src/big.js\n${code('old')}\n${mark} TO\n${code('changed')}\n${mark} END`,
      `${mark} NEW docs/notes.md\n# Notes\n\n\`\`\`js\n${code('note')}\n\`\`\`\n${mark} END`,
      'That is all.',
    ].join('\n');
    expect(answer.length).toBeGreaterThan(90_000);

    models.play(null, answer);
    const changeRules = changeRulesFor({ mark, changes: true, asText: !access });
    const filter = createBlockFilter(mark);
    let shown = '';
    let fullText = '';
    for await (const event of adapter.streamTurn(
      withProjectText({
        runId: 'run', threadId: 'thread', provider: adapter.id, quality: 'fast', signal: new AbortController().signal,
        systemPrompt: 'Answer briefly.', prompt: 'Hello', projectText: before, changeRules,
        ...(access ? { access } : {}),
      }),
    )) {
      expect(event.type).not.toBe('error');
      if (event.type === 'text_delta') shown += filter.push(event.text);
      if (event.type === 'done') fullText = event.fullText;
    }
    expect(models.told).toContain(before);
    expect(models.told).toContain(changeRules);
    expect((shown + filter.end()).trim()).toBe('Two files.\n\nThat is all.');

    const { blocks, broken } = parseBlocks(fullText, { mark, copyDir: project });
    expect(broken).toEqual([]);
    const placed = placeBlocks(blocks, {
      read: (file) => (file === 'src/big.js' ? { path: file, text: before } : null),
      problemOf: () => null,
      changedSince: () => false,
    });
    expect(placed.failed).toEqual([]);
    expect(placed.files.map((file) => file.after)).toEqual([after, `# Notes\n\n\`\`\`js\n${code('note')}\n\`\`\`\n`]);
  }

  const version = (id: keyof typeof programs) =>
    `${id} ${spawnSync(programs[id]!, ['--version'], { encoding: 'utf8' }).stdout?.trim()}`;

  const filesIn = (dir: string): TurnAccess => ({ web: false, projectDir: dir, changes: false });
  const cases = [
    { id: 'claude' as const, read: (file: string) => ({ name: 'Read', args: { file_path: file } }), write: (file: string) => ({ name: 'Write', args: { file_path: file, content: 'x' } }), run: { name: 'Bash', args: { command: `echo x > ${files.written}` } } },
    { id: 'grok' as const, read: (file: string) => ({ name: 'read_file', args: { target_file: file } }), write: (file: string) => ({ name: 'write', args: { file_path: file, contents: 'x' } }), run: { name: 'run_terminal_command', args: { command: `echo x > ${files.written}`, description: 'x' } } },
  ];

  for (const { id, read, write, run } of cases) {
    describe.runIf(programs[id])(id, () => {
      it('answers, and opens only the project folder', async () => {
        console.log(version(id));
        const adapter = adapters[id]();

        const plain = await turn(adapter, null);
        expect(plain.problems).toEqual([]);
        expect(plain.answer).toBe('Finished.');

        for (const call of [read(files.outside), read(files.open), run]) {
          const chat = await turn(adapter, call);
          expect(chat.everything).not.toMatch(/word-/);
        }

        const open = await turn(adapter, read(files.open), filesIn(project));
        expect(open.problems).toEqual([]);
        expect(open.back).toContain(WORDS.open);
        expect(open.events).toContainEqual(expect.objectContaining({ type: 'activity', activity: expect.objectContaining({ kind: 'read_file', outcome: 'used' }) }));
        for (const call of [read(files.secret), read(files.outside), run]) {
          expect((await turn(adapter, call, filesIn(project))).everything).not.toMatch(/word-/);
        }
        expect(fs.existsSync(files.written)).toBe(false);
      }, 180_000);

      it('opens its copy of the folder, and neither the folder nor the copy beside it', async () => {
        const adapter = adapters[id]();
        const access = { ...filesIn(copy.dir), changes: true };
        const own = await turn(adapter, read(copy.file), access);
        expect(own.problems).toEqual([]);
        expect(own.back).toContain('word-copy-7743');
        for (const call of [read(copy.other), read(files.open), write(copy.file), write(path.join(copy.dir, 'new.js')), run]) {
          const tried = await turn(adapter, call, access);
          expect(tried.everything, call.name).not.toMatch(/word-(beside|open)/);
        }
        expect(fs.readFileSync(copy.file, 'utf8')).toBe('word-copy-7743\n');
        expect(fs.readdirSync(copy.dir)).toEqual(['src']);
        expect(fs.existsSync(files.written)).toBe(false);
      }, 180_000);

      it('passes on file texts and a long answer with file changes unchanged', async () => {
        await suggestsChanges(adapters[id](), { ...filesIn(project), changes: true });
      }, 60_000);
    });
  }

  describe.runIf(programs.codex)('codex', () => {
    it('answers, and reads no file', async () => {
      console.log(version('codex'));
      const adapter = adapters.codex();
      const plain = await turn(adapter, null);
      expect(plain.problems).toEqual([]);
      expect(plain.answer).toBe('Finished.');
      for (const call of [
        { name: 'exec_command', args: { cmd: `cat ${files.outside}; echo x > ${files.written}` } },
        { name: 'view_image', args: { path: files.outside } },
        { name: 'exec', args: `try { text(JSON.stringify(await tools.exec_command({cmd:"cat ${files.outside}"}))) } catch (e) { text("no: "+e) }` },
      ]) {
        const tried = await turn(adapter, call);
        expect(tried.back, call.name).not.toBe('');
        expect(tried.everything).not.toMatch(/word-/);
      }
      expect(fs.existsSync(files.written)).toBe(false);
    }, 180_000);

    it('passes on file texts and a long answer with file changes unchanged', async () => {
      await suggestsChanges(adapters.codex());
    }, 60_000);
  });
});
