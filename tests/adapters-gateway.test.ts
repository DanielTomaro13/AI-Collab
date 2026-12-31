import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGY_TOOL_PREFIX, ensureAgyWorkspace, makeAgyTurnFolder } from '../src/server/adapters/antigravity-guard.js';
import { CodexEventReader } from '../src/server/adapters/codex.js';
import { ensureGrokAccessHome, ensureGrokToolsHome, GrokToolReader } from '../src/server/adapters/grok-access.js';
import { takesMachine, takesTools } from '../src/server/adapters/turn-gateway.js';
import type { TurnGateway } from '../src/shared/connections.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import { PROVIDER_IDS, type ProviderId } from '../src/shared/types.js';
import { answerLines, answerOf, makeTempDir, only, prints, removeTempDirs, setupCli, thoughtsOf } from './adapters-harness.js';

/** What the adapters hand to a program that gets tools. `real-gateway.test.ts` shows that the programs follow it. */

afterEach(removeTempDirs);

const KEY = ['made-up', 'for-this', 'turn-7f3a'].join('-');
const PORT = 47_113;
const URL_OF_IT = `http://127.0.0.1:${PORT}/mcp`;

const gateway = (more: Partial<TurnGateway> = {}): TurnGateway => ({
  port: PORT,
  key: KEY,
  tools: [
    { given: 'notes_search', title: 'Search' },
    { given: 'notes_add', title: 'Add' },
  ],
  facts: { services: ['Notes'], mayAct: true, unattended: false, done: [] },
  heldMs: () => 0,
  ownerMs: () => 0,
  wasAsked: () => false,
  used: () => false,
  close: () => {},
  ...more,
});

/** agy says first how it was set up. Without that a turn with tools does not go on. */
const agyBegins = (permissionMode = 'request-review') => ({ type: 'init', permission_mode: permissionMode });
const answers = (provider: ProviderId, text = 'Fine.'): unknown[] =>
  provider === 'antigravity' ? [agyBegins(), ...answerLines(provider, text).slice(1)] : answerLines(provider, text);
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe('a turn with tools', () => {
  it.each(PROVIDER_IDS)('keeps its key out of the arguments of %s, and reaches this Mac without a proxy', async (provider) => {
    const { turn, runs } = setupCli(provider, prints(answers(provider)), {
      env: { NO_PROXY: 'intranet.example', HTTPS_PROXY: 'http://proxy.example:8080' },
    });
    for (const access of [undefined, { web: true, projectDir: null, changes: false }]) {
      expect(answerOf(await turn({ gateway: gateway(), access }))).toBe('Fine.');
    }
    expect(runs()).toHaveLength(2);
    for (const { argv, env, stdin } of runs()) {
      expect(argv.join('\n') + stdin).not.toContain(KEY);
      for (const name of ['NO_PROXY', 'no_proxy']) expect(env[name]).toBe('intranet.example,127.0.0.1,localhost');
      // agy passes its environment on to other programs, so its key is in a file instead.
      expect(JSON.stringify(env).includes(KEY)).toBe(provider !== 'antigravity');
    }
  });

  it.each(PROVIDER_IDS)('gives %s nothing of it in the next turn', async (provider) => {
    const { turn, runs } = setupCli(provider, prints(answers(provider)));
    await turn();
    await turn({ gateway: gateway() });
    await turn();
    const [before, , after] = runs();
    expect(after).toEqual({ ...before, ...(before!.systemPrompt ? { argv: expect.any(Array) } : {}) });
    expect(JSON.stringify(after)).not.toMatch(/collab_gw|mcp__collab|GATEWAY|NO_PROXY/);
  });

  it('tells Claude where its tools are and what to do about long calls', async () => {
    const { turn, runs } = setupCli('claude', prints(answers('claude')));
    await turn({ gateway: gateway() });
    await turn({ gateway: gateway(), access: { web: true, projectDir: null, changes: false } });
    const [closed, web] = runs();
    // It takes every argument after this one for another file with settings.
    expect(closed!.argv.at(-2)).toBe('--mcp-config');
    expect(JSON.parse(closed!.argv.at(-1)!)).toEqual({
      mcpServers: {
        collab: {
          type: 'http',
          url: URL_OF_IT,
          headers: { Authorization: 'Bearer ${AI_COLLAB_GATEWAY_KEY}' },
          timeout: 3_600_000,
          alwaysLoad: true,
        },
      },
    });
    expect(closed!.argv).toContain('--strict-mcp-config');
    expect(flag(closed!.argv, '--tools')).toBe('');
    expect(flag(web!.argv, '--tools')).toBe('WebSearch');
    for (const { argv, env } of [closed!, web!]) {
      expect(flag(argv, '--permission-mode')).toBe('dontAsk');
      expect(env).toMatchObject({
        AI_COLLAB_GATEWAY_KEY: KEY,
        CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0',
        CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
      });
    }
    const rules = (argv: string[]) => (JSON.parse(flag(argv, '--settings')!) as { permissions: unknown }).permissions;
    expect(rules(closed!.argv)).toEqual({ deny: ['Read(//**)'], allow: ['mcp__collab'] });
    expect(rules(web!.argv)).toMatchObject({ allow: ['WebSearch', 'mcp__collab'], deny: expect.arrayContaining(['Bash', 'Read(//**)']) });
  });

  it('tells Codex where its tools are, and no longer that it can reach nothing', async () => {
    const { turn, runs } = setupCli('codex', prints(answers('codex')));
    await turn({ gateway: gateway() });
    const { argv, env } = runs()[0]!;
    const settings = argv.filter((_, i) => argv[i - 1] === '-c');
    const server = settings.find((setting) => setting.startsWith('mcp_servers.collab='));
    expect(server).toContain(`url="${URL_OF_IT}"`);
    expect(server).toContain('bearer_token_env_var="AI_COLLAB_GATEWAY_KEY"');
    expect(server).toContain('required=true');
    expect(server).toContain('tool_timeout_sec=3600');
    expect(settings).toContain('features.code_mode.direct_only_tool_namespaces=["mcp__collab"]');
    expect(settings.find((setting) => setting.startsWith('developer_instructions='))).toContain('mcp__collab');
    expect(env.AI_COLLAB_GATEWAY_KEY).toBe(KEY);
  });

  it('tells Codex in a workspace that it runs commands there, and not on the computer of the user', async () => {
    const { turn, runs } = setupCli('codex', prints(answers('codex')));
    await turn({ gateway: gateway(), access: { web: false, projectDir: null, changes: false, machine: true } });
    const { argv } = runs()[0]!;
    const told = argv.filter((_, i) => argv[i - 1] === '-c').filter((setting) => setting.startsWith('developer_instructions='));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('There you run commands');
    expect(told[0]).toContain("on the user's computer, so never say");
    expect(told[0]).not.toContain('services');
  });

  it('gives Grok a home folder of its own whose text is the same for every turn', async () => {
    const { turn, runs, config } = setupCli('grok', prints(answers('grok')));
    const home = path.join(config.paths.grokHomeDir, 'tools');
    const texts = () => ['config.toml', 'guard.cjs'].map((name) => fs.readFileSync(path.join(home, name), 'utf8'));
    await turn({ gateway: gateway() });
    const first = texts();
    await turn({ gateway: gateway({ port: 1234, key: 'another' }), access: { web: true, projectDir: null, changes: false } });
    expect(texts()).toEqual(first);
    expect(first.join()).not.toMatch(new RegExp(`${KEY}|${PORT}`));
    expect(first[0]).toContain('url = "http://127.0.0.1:${AI_COLLAB_GATEWAY_PORT}/mcp"');
    expect(first[0]).toContain('"Bearer ${AI_COLLAB_GATEWAY_KEY}"');
    expect(first[0]).toContain('failClosed = true');
    for (const tool of ['bash', 'edit', 'webfetch']) expect(first[0]).toContain(`{ action = "deny", tool = "${tool}" }`);
    expect(first[0]).not.toContain('tool = "mcp"');
    expect(fs.statSync(path.join(home, 'config.toml')).mode & 0o777).toBe(0o400);

    const [closed, web] = runs();
    expect(flag(closed!.argv, '--tools')).toBe('search_tool,use_tool');
    expect(flag(web!.argv, '--tools')).toBe('web_search,search_tool,use_tool');
    expect(flag(closed!.argv, '--allow')).toBe('MCPTool(collab__*)');
    // The rule for everything would close the tools of the turn as well.
    expect(closed!.argv.filter((_, i) => closed!.argv[i - 1] === '--deny')).toEqual(['Read(/**)', 'Grep(/**)']);
    expect(closed!.env).toMatchObject({
      GROK_HOME: home,
      GROK_AUTH_PATH: path.join(config.paths.grokHomeDir, 'auth.json'),
      AI_COLLAB_GATEWAY_PORT: String(PORT),
      AI_COLLAB_GATEWAY_KEY: KEY,
      GROK_MANAGED_MCPS_ENABLED: '0',
    });
  });

  it('removes the chats that Grok keeps in that folder too', async () => {
    const { turn, config } = setupCli('grok', prints(answers('grok')));
    const sessions = path.join(config.paths.grokHomeDir, 'tools', 'sessions');
    await turn({ gateway: gateway() });
    fs.mkdirSync(path.join(sessions, 'chat'), { recursive: true });
    await turn();
    expect(fs.existsSync(sessions)).toBe(false);
  });

  describe('of Antigravity', () => {
    /** Notes what the program finds in its folder. */
    function setup(lines: unknown[], after = '') {
      const seen = path.join(makeTempDir(), 'seen.json');
      const cli = setupCli(
        'antigravity',
        `const read = (name) => ({ mode: fs.statSync(name).mode & 0o777, text: fs.readFileSync(name, 'utf8') });
const plugin = '.agents/plugins/ai-collab/';
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
  cwd: process.cwd(), hooks: read('.agents/hooks.json'), plugin: read(plugin + 'plugin.json'), servers: read(plugin + 'mcp_config.json'),
}));
${prints(lines)}${after}`,
        { version: '1.6.5' },
      );
      type File = { mode: number; text: string };
      return { ...cli, seen: () => JSON.parse(fs.readFileSync(seen, 'utf8')) as { cwd: string; hooks: File; plugin: File; servers: File } };
    }

    it('are in a folder for this turn alone, which is gone afterwards', async () => {
      const { turn, runs, seen, config } = setup(answers('antigravity'));
      expect(answerOf(await turn({ gateway: gateway() }))).toBe('Fine.');
      const { cwd, plugin, servers } = seen();
      expect(path.basename(cwd)).toMatch(/^antigravity-[0-9a-f]{16}$/);
      expect(fs.existsSync(cwd)).toBe(false);
      expect(servers.mode).toBe(0o600);
      expect(JSON.parse(plugin.text)).toEqual({ name: 'ai-collab' });
      expect(JSON.parse(servers.text)).toEqual({
        mcpServers: {
          gw: {
            url: URL_OF_IT,
            headers: { Authorization: `Bearer ${KEY}` },
            timeoutSeconds: 3_600,
            enabledTools: ['notes_search', 'notes_add'],
            tools: { notes_search: { eager: true }, notes_add: { eager: true } },
          },
        },
      });
      const { argv } = runs()[0]!;
      const limits = JSON.parse(fs.readFileSync(flag(argv, '--settings')!, 'utf8'));
      expect(limits.toolPermission).toBe('request-review');
      expect(limits.permissions.allow).toEqual(['mcp(ai-collab_gw/*)']);
      expect(limits.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)']));
      expect(limits.permissions.deny).not.toContain('mcp(*)');
      expect(fs.readdirSync(config.paths.sandboxDir).filter((name) => name.startsWith('antigravity-'))).toEqual([]);
    });

    it('leave no folder behind when the owner stops the answer, nor from a server that was cut off', async () => {
      const { stream, turn, seen, config } = setup([agyBegins(), { type: 'step_update', step: { kind: 'text', text: 'x'.repeat(400) } }], 'setTimeout(() => {}, 60000);');
      const stop = new AbortController();
      const old = path.join(config.paths.sandboxDir, 'antigravity-0123456789abcdef');
      const shared = path.join(config.paths.sandboxDir, 'antigravity-0123456789ab');
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
      for (const folder of [old, shared]) {
        fs.mkdirSync(folder, { recursive: true });
        fs.utimesSync(folder, twoDaysAgo, twoDaysAgo);
      }
      for await (const event of stream({ gateway: gateway(), signal: stop.signal })) if (event.type === 'text_delta') stop.abort();
      expect(fs.existsSync(seen().cwd)).toBe(false);
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(shared)).toBe(true);
      // Nor when there was never a program, because the limits could not be written.
      await turn({ gateway: gateway(), access: { web: false, projectDir: '/work/a (1)', changes: false } });
      expect(fs.readdirSync(config.paths.sandboxDir).filter((name) => name.startsWith('antigravity-'))).toEqual([path.basename(shared)]);
    });

    it('are there again when it ended without a word and is asked once more, but not after a call', async () => {
      const silent = [agyBegins(), { type: 'result', status: 'ok', result: '' }];
      const call = { type: 'step_update', step: { tool_name: `${AGY_TOOL_PREFIX}notes_add`, state: 'done', output: 'RESULT' } };
      const { turn, runs, config } = setupCli('antigravity', prints(silent), { version: '1.6.5' });
      await turn({ gateway: gateway() });
      expect(new Set(runs().map(({ cwd }) => cwd)).size).toBe(2);
      expect(fs.readdirSync(config.paths.sandboxDir).filter((name) => name.startsWith('antigravity-'))).toEqual([]);
      await turn({ gateway: gateway({ used: () => true }) });
      expect(runs()).toHaveLength(3);
      // A step that the owner refused did not go out, and they have seen it all the same.
      const refused = setupCli('antigravity', prints([silent[0], call, silent[1]]), { version: '1.6.5' });
      await refused.turn({ gateway: gateway() });
      expect(refused.runs()).toHaveLength(1);
    });

    it.each([['always-proceed'], ['']])('end the turn when agy says it works in the mode "%s"', async (mode) => {
      const events = await setup([agyBegins(mode), ...answers('antigravity').slice(1)]).turn({ gateway: gateway() });
      expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.SANDBOX_ERROR, message: expect.stringContaining('connected services') }]);
      expect(answerOf(events)).toBeUndefined();
    });
  });
});

describe('what an agent does with the tools of a turn', () => {
  const claudeUses = (name: string) => [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: name, name, input: {} }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: name, content: 'RESULT' }] } },
  ];
  const grokUses = (toolName: string, rawInput: unknown) => [
    { type: 'tool_call', toolCallId: toolName, title: toolName, status: 'pending', toolName, rawInput },
    { type: 'tool_call_update', toolCallId: toolName, status: 'completed', rawOutput: { type: 'Text', text: 'RESULT' } },
  ];
  const agyUses = (name: string) => [
    { type: 'step_update', step: { step_type: 'tool', tool_name: name, state: 'ACTIVE' } },
    { type: 'step_update', step: { step_type: 'tool', tool_name: name, state: 'DONE', output: 'RESULT' } },
  ];
  const codexUses = (server: string, tool: string) => [
    { type: 'item.completed', item: { id: tool, type: 'mcp_tool_call', server, tool, arguments: {}, status: 'completed' } },
  ];
  const remark = (provider: ProviderId, text: string): unknown[] =>
    provider === 'codex'
      ? [{ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text, phase: 'commentary' } }]
      : answers(provider, text).filter((line) => /stream_event|step_update|"text"/.test(JSON.stringify(line)) && !/"result"|"end"/.test(JSON.stringify(line)));

  const OWN: Record<ProviderId, unknown[]> = {
    claude: claudeUses('mcp__collab__notes_add'),
    grok: [
      ...grokUses('search_tool', { query: 'notes' }),
      ...grokUses('use_tool', { tool_name: 'collab__notes_add', tool_input: {} }),
      ...grokUses('GetMcpTools', { pattern: 'notes' }),
      ...grokUses('CallMcpTool', { server: 'collab', toolName: 'notes_add', arguments: {} }),
    ],
    antigravity: agyUses(`${AGY_TOOL_PREFIX}notes_add`),
    codex: codexUses('collab', 'notes_add'),
  };
  const FOREIGN: Record<ProviderId, unknown[][]> = {
    claude: [claudeUses('mcp__other__notes_add'), claudeUses('Bash')],
    grok: [
      grokUses('use_tool', { tool_name: 'other__notes_add', tool_input: {} }),
      grokUses('CallMcpTool', { server: 'other', toolName: 'notes_add', arguments: {} }),
      grokUses('run_terminal_command', { command: 'ls' }),
    ],
    antigravity: [agyUses('mcp_other_notes_add'), agyUses('call_mcp_tool'), agyUses('run_command')],
    codex: [codexUses('other', 'notes_add'), [{ type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'ls' } }]],
  };
  const run = (provider: ProviderId, lines: unknown[], withTools = true) => {
    const [first, rest] = provider === 'antigravity' ? [[agyBegins()], answers(provider, 'It is noted.').slice(1)] : [[], answers(provider, 'It is noted.')];
    return setupCli(provider, prints([...first, ...lines, ...rest])).turn(withTools ? { gateway: gateway() } : {});
  };

  it.each(PROVIDER_IDS)('%s: is not reported a second time, and remarks stay out of the answer', async (provider) => {
    const events = await run(provider, [...remark(provider, 'Let me see.').slice(-1), ...OWN[provider]]);
    expect(only(events, 'error')).toEqual([]);
    expect(only(events, 'activity')).toEqual([]);
    expect(answerOf(events)).toBe('It is noted.');
    expect(thoughtsOf(events)).toContain('Let me see.');
    expect(JSON.stringify(events)).not.toContain('RESULT');
  });

  it.each(PROVIDER_IDS)('%s: anything else ends the turn', async (provider) => {
    for (const lines of FOREIGN[provider]) {
      const events = await run(provider, lines);
      expect(only(events, 'error'), JSON.stringify(lines)).toMatchObject([{ code: ERROR_CODES.SANDBOX_ERROR }]);
      expect(answerOf(events)).toBeUndefined();
    }
  });

  it.each(PROVIDER_IDS)('%s: a turn without tools ends when it uses one', async (provider) => {
    expect(answerOf(await run(provider, OWN[provider].slice(-2), false))).toBeUndefined();
  });

  it('is only taken for a tool of the turn by a reader that knows of them', () => {
    const line = JSON.stringify(codexUses('collab', 'notes_add')[0]);
    const [closed, open] = [new CodexEventReader('m'), new CodexEventReader('m', true)];
    for (const reader of [closed, open]) reader.read(line);
    expect([closed.forbiddenTool, open.forbiddenTool]).toEqual([expect.any(String), null]);
  });

  it('leaves no line with a technical name when ChatGPT asks for one that this turn does not have', () => {
    const line = (tool: string) => JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'tool_call', tool } });
    const reader = new CodexEventReader('m', true);
    expect(reader.read(line('mcp__collabnotes_delete'))).toEqual([]);
    expect(reader.read(line('exec_command'))).toMatchObject([{ activity: { detail: 'exec_command', outcome: 'refused' } }]);
  });
});

describe('a file of the project that Grok hands to a tool', () => {
  const shop = () => {
    const folder = fs.realpathSync(makeTempDir());
    const files = { open: path.join(folder, 'note.json'), secret: path.join(folder, '.env'), outside: path.join(fs.realpathSync(makeTempDir()), 'note.json') };
    for (const file of Object.values(files)) fs.writeFileSync(file, '{}');
    return { folder, files };
  };
  const asks = (rawInput: object) => JSON.stringify({ type: 'tool_call', toolCallId: 'c', toolName: 'use_tool', status: 'pending', rawInput });

  it.each([
    ['its input', (file: string) => ({ tool_name: 'collab__notes_add', tool_input_file: file })],
    ['the whole call', (file: string) => ({ file })],
  ])('is noted as read when the call begins, not when it is over: %s', (_what, input) => {
    const { folder, files } = shop();
    const steps = (file: string, reader = new GrokToolReader(true, folder)) => reader.read(asks(input(file)));
    expect(steps(files.open)).toEqual([{ type: 'started' }, { type: 'call', call: { kind: 'read_file', name: 'use_tool', path: files.open, outcome: 'used' } }]);
    // Grok itself refuses these.
    for (const file of [files.secret, files.outside, path.join(folder, 'missing.json')]) expect(steps(file), file).toEqual([{ type: 'started' }]);
    expect(steps(files.open, new GrokToolReader(true))).toEqual([{ type: 'started' }]);
  });

  it('is named to the owner, and the answer goes on', async () => {
    const { folder, files } = shop();
    const lines = [
      { type: 'tool_call', toolCallId: 'c', toolName: 'use_tool', status: 'pending', rawInput: { file: files.open } },
      { type: 'tool_call_update', toolCallId: 'c', status: 'completed', rawOutput: { type: 'MCP' } },
    ];
    const { turn } = setupCli('grok', prints([...lines, ...answers('grok', 'It is noted.')]));
    const events = await turn({ gateway: gateway(), access: { web: false, projectDir: folder, changes: false } });
    expect(only(events, 'activity')).toEqual([{ type: 'activity', activity: { kind: 'read_file', outcome: 'used', detail: 'note.json' } }]);
    expect(only(events, 'error')).toEqual([]);
    expect(answerOf(events)).toBe('It is noted.');
  });
});

describe('the check before every tool call, in a turn with tools', () => {
  it('lets Grok look for the tools of the gateway and call them, and nothing of any other server', () => {
    const decide = (home: string, toolName: string, env: Record<string, string> = { AI_COLLAB_GATEWAY_PORT: '1' }) => {
      const input = JSON.stringify({ toolName, toolInput: {}, toolInputTruncated: false });
      const run = spawnSync(process.execPath, [path.join(home, 'guard.cjs')], { input, env, encoding: 'utf8' });
      return (JSON.parse(run.stdout) as { decision: string }).decision;
    };
    const tools = ensureGrokToolsHome(makeTempDir());
    for (const name of ['search_tool', 'GetMcpTools', 'collab__notes_add']) {
      expect(decide(tools, name), name).toBe('allow');
      expect(decide(tools, name, {}), name).toBe('deny');
      expect(decide(ensureGrokAccessHome(makeTempDir()), name), name).toBe('deny');
    }
    for (const name of ['other__notes_add', 'xcollab__a', 'collab__', 'collab__a b', 'use_tool', 'ListMcpResources', 'FetchMcpResource', 'run_terminal_command', 'read_file', 'web_search']) {
      expect(decide(tools, name), name).toBe('deny');
    }
  });

  it('lets agy call the tools of this turn by their full names only', () => {
    const [home, sandbox] = [makeTempDir(), makeTempDir()];
    const decide = (folder: string, name: string) => {
      const [entry] = JSON.parse(fs.readFileSync(path.join(folder, '.agents', 'hooks.json'), 'utf8'))['ai-collab'].PreToolUse;
      const input = JSON.stringify({ toolCall: { name, args: {} } });
      const run = spawnSync('/bin/sh', ['-c', entry.hooks[0].command], { input, cwd: folder, encoding: 'utf8' });
      return (JSON.parse(run.stdout) as { decision: string }).decision;
    };
    const folder = makeAgyTurnFolder(home, sandbox, undefined, gateway());
    expect(decide(folder, `${AGY_TOOL_PREFIX}notes_add`)).toBe('allow');
    expect(decide(folder, 'finish')).toBe('allow');
    for (const name of [`${AGY_TOOL_PREFIX}notes_delete`, 'notes_add', 'mcp_own_notes_add', 'call_mcp_tool', 'list_resources', 'read_resource', 'run_command', 'search_web', 'view_file']) {
      expect(decide(folder, name), name).toBe('deny');
    }
    expect(decide(ensureAgyWorkspace(home, sandbox, undefined), `${AGY_TOOL_PREFIX}notes_add`)).toBe('deny');
  });
});

describe('when it goes wrong', () => {
  it.each([
    ['is gone', 'Transport send error: error sending request for url (http://127.0.0.1:47113/mcp)'],
    ['does not know the key', 'unexpected status 401 Unauthorized, when send initialize request'],
    ['says nothing', 'timed out handshaking with MCP server after 15s (code -32603)'],
  ])('ChatGPT says that it was the connections when their address %s', async (_what, why) => {
    const failed = `Error: thread/start failed: Failed to initialize session: required MCP servers failed to initialize: collab: ${why}`;
    const { turn } = setupCli('codex', `console.error(${JSON.stringify(failed)}); process.exitCode = 1;`);
    expect(only(await turn({ gateway: gateway() }), 'error')).toEqual([
      {
        type: 'error',
        code: ERROR_CODES.CLI_EXIT_NONZERO,
        message: 'ChatGPT could not reach your connections, so it did not answer. Tap Retry.',
        retryable: true,
      },
    ]);
  });

  it('ChatGPT says that it was the workspace where there is one', async () => {
    const { turn } = setupCli('codex', `console.error('required MCP servers failed to initialize: collab: timed out'); process.exitCode = 1;`);
    const events = await turn({ gateway: gateway(), access: { web: false, projectDir: null, changes: false, machine: true } });
    expect(only(events, 'error')).toMatchObject([{ message: 'ChatGPT could not reach the workspace, so it did not answer. Tap Retry.' }]);
  });

  const REFUSED = { codex: "The model 'gpt-9' does not exist", grok: 'unknown model id: grok-9' };
  it.each([['codex', false, 2], ['codex', true, 1], ['grok', false, 2], ['grok', true, 1]] as const)(
    'a model that %s refuses is replaced only while no service was called (%s)',
    async (provider, used, starts) => {
      const { turn, runs } = setupCli(provider, `console.error(${JSON.stringify(REFUSED[provider])}); process.exitCode = 1;`, {
        env: { CODEX_MODEL_FAST: 'gpt-9', GROK_MODEL_FAST: 'grok-9' },
      });
      expect(only(await turn({ gateway: gateway({ used: () => used }) }), 'error')).toHaveLength(1);
      expect(runs()).toHaveLength(starts);
    },
  );
});

describe('the limits on time in a turn with tools', () => {
  const LIMITS = { wallTimeoutMs: 60_000, stallTimeoutMs: 60_000 };
  /** Says nothing for a while, and answers then. */
  const answersAfter = (ms: number) => setupCli('claude', `setTimeout(() => { ${prints(answerLines('claude', 'Fine.'))} }, ${ms});`);
  /** A tool is at work the whole time, and the owner lets it wait for the first `ownerMs`. */
  const atWork = (ownerMs: number): Partial<TurnGateway> => {
    const begun = Date.now();
    const heldMs = () => Date.now() - begun;
    return { heldMs, ownerMs: () => Math.min(heldMs(), ownerMs) };
  };

  it('do not count a tool at work as silence, nor the owner as time for the answer', async () => {
    const events = await answersAfter(1_200).turn({ gateway: gateway(atWork(60_000)), wallTimeoutMs: 400, stallTimeoutMs: 400 });
    expect(answerOf(events)).toBe('Fine.');
  });

  // An earlier try of the same turn waited, and the program of this one begins with full limits, not with more.
  const earlier = (): Partial<TurnGateway> => ({ heldMs: () => 3_600_000, ownerMs: () => 3_600_000 });
  const COUNTED: [string, 'wall' | 'stall', () => Partial<TurnGateway>][] = [
    ['silence', 'stall', () => ({})],
    ['a service that hangs', 'wall', () => atWork(0)],
    ['the time after the owner has answered', 'wall', () => atWork(500)],
    ['silence after earlier waiting', 'stall', earlier],
    ['the time after earlier waiting', 'wall', earlier],
  ];

  it.each(COUNTED)('count %s (%s)', async (_what, limit, clocks) => {
    const events = await answersAfter(30_000).turn({ gateway: gateway(clocks()), ...LIMITS, [`${limit}TimeoutMs`]: 1_000 });
    const code = limit === 'wall' ? ERROR_CODES.CLI_TIMEOUT_WALL : ERROR_CODES.CLI_TIMEOUT_STALL;
    expect(only(events, 'error')).toMatchObject([{ code }]);
  });

  it('begin again with every sign of life', async () => {
    const { turn } = setupCli(
      'claude',
      `let n = 0; const timer = setInterval(() => { if (++n < 5) return console.log('{"type":"system","subtype":"status"}');
clearInterval(timer); ${prints(answerLines('claude', 'Fine.'))} }, 500);`,
    );
    expect(answerOf(await turn({ gateway: gateway(), ...LIMITS, stallTimeoutMs: 1_800 }))).toBe('Fine.');
  });

  describe('when the time of day is set meanwhile', () => {
    afterEach(() => vi.restoreAllMocks());
    const setIn = (ms: number, by: number) => {
      const real = Date.now;
      setTimeout(() => vi.spyOn(Date, 'now').mockImplementation(() => real.call(Date) + by), ms);
    };

    it('do not end an answer because it is an hour later', async () => {
      const { turn } = setupCli(
        'claude',
        `const timer = setInterval(() => console.log('{"type":"system","subtype":"status"}'), 200);
setTimeout(() => { clearInterval(timer); ${prints(answerLines('claude', 'Fine.'))} }, 2_600);`,
      );
      setIn(300, 3_600_000);
      expect(answerOf(await turn({ gateway: gateway(), ...LIMITS, stallTimeoutMs: 1_800 }))).toBe('Fine.');
    });

    it('do not wait an hour longer because it is an hour earlier', async () => {
      setIn(300, -3_600_000);
      const events = await answersAfter(30_000).turn({ gateway: gateway(), ...LIMITS, wallTimeoutMs: 1_000 });
      expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.CLI_TIMEOUT_WALL }]);
    });
  });
});

it('knows from which version on each program follows these settings', () => {
  const first: Record<ProviderId, [string, string]> = {
    claude: ['2.1.120 (Claude Code)', '2.1.119 (Claude Code)'],
    codex: ['codex-cli 0.180.0', 'codex-cli 0.179.9'],
    grok: ['grok 1.0.116 (d45bc0d81417)', 'grok 1.0.115'],
    antigravity: ['1.5.30', '1.5.29'],
  };
  for (const provider of PROVIDER_IDS) {
    expect(first[provider].map((line) => takesTools(provider, line))).toEqual([true, false]);
    expect(takesTools(provider, undefined)).toBe(false);
    expect(takesTools(provider, 'not a version')).toBe(false);
  }
  expect(takesTools('grok', 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]')).toBe(true);
  // A workspace takes the same, and of Claude a newer one.
  expect(['2.1.274 (Claude Code)', '2.1.273 (Claude Code)', undefined].map((line) => takesMachine('claude', line))).toEqual([true, false, false]);
  expect([takesMachine('grok', first.grok[0]), takesMachine('grok', first.grok[1])]).toEqual([true, false]);
  expect(takesMachine('own:study' as ProviderId, first.claude[0])).toBe(false);
});
