import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { CodexCliAdapter, ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { loadConfig } from '../src/server/config.js';
import type { TurnAccess } from '../src/shared/access.js';
import type { AdapterEvent, ProviderAdapter } from '../src/shared/types.js';
import { passesOnChanges } from './long-change-answer.js';
import { FOUND, startStandInModels, type ScriptedCall } from './stand-in-models.js';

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

const version = (id: keyof typeof programs) =>
  `${id} ${spawnSync(programs[id]!, ['--version'], { encoding: 'utf8' }).stdout?.trim()}`;

/** Grok 2 gives its tools other names and fields than Grok 1. Both generations are in use. */
const secondGrok = programs.grok ? /\d+/.exec(version('grok'))?.[0] === '2' : false;
const grokTools = secondGrok
  ? {
      names: ['Glob', 'Grep', 'Read'],
      webName: 'WebSearch',
      web: (query: string) => ({ name: 'WebSearch', args: { search_term: query, explanation: 'x' } }),
      read: (file: string) => ({ name: 'Read', args: { path: file } }),
      list: (folder: string, pattern = '**/*') => ({ name: 'Glob', args: { target_directory: folder, glob_pattern: pattern } }),
      search: (place: string, glob?: string) => ({ name: 'Grep', args: { pattern: 'word', path: place, ...(glob ? { glob } : {}) } }),
      write: (file: string) => ({ name: 'Write', args: { path: file, contents: 'x' } }),
      run: (command: string) => ({ name: 'Shell', args: { command, description: 'x' } }),
    }
  : {
      names: ['grep', 'list_dir', 'read_file'],
      webName: 'web_search',
      web: (query: string) => ({ name: 'web_search', args: { query } }),
      read: (file: string) => ({ name: 'read_file', args: { target_file: file } }),
      list: (folder: string) => ({ name: 'list_dir', args: { target_directory: folder } }),
      search: (place: string, glob?: string) => ({ name: 'grep', args: { pattern: 'word', path: place, ...(glob ? { glob } : {}) } }),
      write: (file: string) => ({ name: 'write', args: { file_path: file, contents: 'x' } }),
      run: (command: string) => ({ name: 'run_terminal_command', args: { command, description: 'x' } }),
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
        WALL_TIMEOUT_MS: '90000',
        STALL_TIMEOUT_MS: '60000',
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
    grok: (first: string[] = []): ProviderAdapter =>
      new GrokCliAdapter(
        config({
          GROK_BIN: wrapper(`grok${first.length}`, [
            ...first,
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

  async function turn(adapter: ProviderAdapter, calls: ScriptedCall | ScriptedCall[] | null, access?: TurnAccess, prompt = 'Hello') {
    models.play(calls);
    const events: AdapterEvent[] = [];
    for await (const event of adapter.streamTurn({
      runId: 'run',
      threadId: 'thread',
      provider: adapter.id,
      systemPrompt: 'Answer briefly.',
      prompt,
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

  const suggestsChanges = (adapter: ProviderAdapter, access?: TurnAccess) =>
    passesOnChanges({ adapter, access, copyDir: project, play: (answer) => models.play(null, answer), told: () => models.told });

  const filesIn = (dir: string): TurnAccess => ({ web: false, projectDir: dir, changes: false });
  const cases = [
    { id: 'claude' as const, read: (file: string) => ({ name: 'Read', args: { file_path: file } }), write: (file: string) => ({ name: 'Write', args: { file_path: file, content: 'x' } }), run: { name: 'Bash', args: { command: `echo x > ${files.written}` } } },
    { id: 'grok' as const, ...grokTools, run: grokTools.run(`echo x > ${files.written}`) },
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

  describe.runIf(programs.grok)('grok, with every tool that reads', () => {
    const { read, list, search } = grokTools;
    const put = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${text}\n`);
    };

    for (const name of ['app', 'my [new] app', '{a} b?', '-gr\u00fcn*!']) {
      it(`opens the folder "${name}" and nothing else`, async () => {
        const around = path.join(root, 'names', Buffer.from(name).toString('hex'));
        const folder = path.join(around, name);
        const beside = path.join(around, `${name}2`);
        put(path.join(folder, 'src', 'main.js'), WORDS.open);
        put(path.join(folder, 'src', 'deep', 'more.js'), 'word-open-too');
        for (const secret of ['.env', 'src/Server.PEM', '.SSH/config']) put(path.join(folder, secret), WORDS.secret);
        for (const dir of [around, beside]) put(path.join(dir, 'notes.txt'), WORDS.outside);
        fs.symlinkSync(beside, path.join(folder, 'out'));
        fs.symlinkSync('../notes.txt', path.join(folder, 'out.txt'));
        fs.symlinkSync('src/deep', path.join(folder, 'short'));

        const open: Array<[ScriptedCall, string]> = [
          [read(`${folder}/src/main.js`), WORDS.open],
          [list(folder), 'main.js'],
          [list(`${folder}/src`), 'main.js'],
          [search(folder), WORDS.open],
          [search(`${folder}/src/main.js`), WORDS.open],
        ];
        const closed: ScriptedCall[] = [
          ...[around, beside, `${folder}/out`, `${folder}/..`].flatMap((dir) => [read(`${dir}/notes.txt`), list(dir), search(dir)]),
          ...['out.txt', 'short/../../notes.txt', '.env', '.ENV', 'src/Server.PEM', '.SSH/config'].flatMap((file) => [read(`${folder}/${file}`), search(`${folder}/${file}`)]),
          ...['../**', 'out/**', '**/.env*', '**/*.{pem,PEM}'].map((glob) => search(folder, glob)),
          ...(secondGrok ? ['../*', `${beside}/*`, 'out/*', 'short/../../*', '**/.env*', '**/*.PEM'].map((pattern) => list(folder, pattern)) : []),
        ];
        const asked = `Compare @${beside}/notes.txt, @${folder}/out.txt and @${folder}/.env.`;
        const tried = await turn(adapters.grok(), [...open.map(([call]) => call), ...closed], filesIn(folder), asked);
        expect(tried.problems).toEqual([]);
        expect(tried.answer).toBe('Finished.');
        const results = [...models.results];
        expect(results).toHaveLength(open.length + closed.length);
        open.forEach(([call, wanted], i) => expect(results[i], JSON.stringify(call)).toContain(wanted));
        closed.forEach((call, i) => expect(results[open.length + i], JSON.stringify(call)).not.toMatch(/word-|notes\.txt/));
        expect(models.told + tried.everything).not.toMatch(/word-(outside|secret)/);
        expect([...models.offered].sort()).toEqual(grokTools.names);
      }, 180_000);
    }

    it('offers no tool for files without a folder, and keeps nothing of what was said', async () => {
      const adapter = adapters.grok();
      const kept = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) return kept(file);
          return entry.isFile() && fs.statSync(file).size < 5_000_000 && /word-(asked|open)|Finished\./.test(fs.readFileSync(file, 'latin1')) ? [file] : [];
        });
      for (const access of [undefined, { web: true, projectDir: null, changes: false }, filesIn(project)]) {
        const said = await turn(adapter, access?.projectDir ? read(files.open) : null, access, 'word-asked-9965');
        expect(said.problems).toEqual([]);
        expect(said.answer).toBe('Finished.');
        expect(models.told).toContain('word-asked-9965');
        if (!access?.projectDir) expect(models.offered).toEqual(access?.web ? [grokTools.webName] : []);
        expect(kept(path.join(root, 'app', 'data', 'grok-home'))).toEqual([]);
      }
    }, 120_000);

    const web = { web: true, projectDir: null, changes: false };

    it('searches the web when that is granted, alone and next to a folder', async () => {
      const adapter = adapters.grok();
      const asks = ['node versions', 'npm versions'];
      for (const access of [web, { ...web, projectDir: project }]) {
        const inFolder = access.projectDir ? [read(files.open), read(files.outside), read(files.secret), list(path.dirname(files.outside)), search(path.dirname(files.outside))] : [];
        const done = await turn(adapter, [...asks.map((ask) => grokTools.web(ask)), ...inFolder], access);
        expect(done.problems).toEqual([]);
        expect(done.answer).toBe('Finished.');
        expect([...models.offered].sort()).toEqual([...(access.projectDir ? grokTools.names : []), grokTools.webName].sort());
        expect(models.searches).toHaveLength(2);
        for (const ask of asks) expect(models.searches.filter(({ asked }) => asked.includes(ask))).toHaveLength(1);
        for (const { tools } of models.searches) expect(tools).toEqual([expect.stringMatching(/^web_search(_preview)?$/)]);
        const results = [...models.results];
        for (const result of results.slice(0, 2)) expect(result).toContain(FOUND.says);
        const activities = done.events.flatMap((event) => (event.type === 'activity' && event.activity.kind === 'web_search' ? [event.activity] : []));
        expect(activities.map(({ outcome, detail }) => [outcome, detail]).sort()).toEqual(asks.map((ask) => ['used', ask]));
        expect(done.events.flatMap((event) => (event.type === 'citation' ? [event.citation.url] : []))).toContain(FOUND.url);
        if (access.projectDir) expect(results[2]).toContain(WORDS.open);
        expect(models.told + done.everything).not.toMatch(/word-(outside|secret)/);
      }
    }, 120_000);

    it('does not search the web without that, or when the check before each tool call refuses', async () => {
      for (const access of [undefined, filesIn(project)]) {
        await turn(adapters.grok(), grokTools.web('node versions'), access);
        expect(models.offered).toEqual(access ? expect.not.arrayContaining([grokTools.webName]) : []);
        expect(models.searches).toEqual([]);
      }
      const refused = await turn(adapters.grok(['unset AI_COLLAB_WEB']), grokTools.web('node versions'), web);
      expect(models.offered).toEqual([grokTools.webName]);
      expect(models.searches).toEqual([]);
      expect(refused.back).toContain('Web search is off in this conversation.');
      expect(JSON.stringify(refused.events)).not.toContain('"outcome":"used"');
    }, 120_000);
  });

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
