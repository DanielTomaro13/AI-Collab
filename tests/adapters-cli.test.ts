import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changeRulesFor, createBlockFilter, newMark, parseBlocks } from '../src/server/changes/blocks.js';
import { getLoginCommand, ERROR_CODES } from '../src/shared/errors.js';
import { PROVIDER_IDS, type AdapterEvent, type ProviderId } from '../src/shared/types.js';
import { answerLines, answerOf, hasEnded, makeTempDir, only, prints, removeTempDirs, setupCli, thoughtsOf } from './adapters-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  removeTempDirs();
});

const fine = (provider: ProviderId) => prints(answerLines(provider, 'Fine.'));

// =============================================================================
// How each CLI is started
// =============================================================================

describe('The start of each CLI', () => {
  const PATHS = expect.stringMatching(/^\//);
  const expected: Record<ProviderId, (quality: 'fast' | 'deep') => unknown[]> = {
    claude: (quality) => [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--no-session-persistence', '--no-chrome', '--disable-slash-commands', '--strict-mcp-config',
      '--setting-sources', '', '--tools', '', '--settings', '{"permissions":{"deny":["Read(//**)"]}}', '--system-prompt-file', PATHS,
      '--model', quality === 'deep' ? 'opus' : 'sonnet', '--effort', quality === 'deep' ? 'high' : 'low',
      '--fallback-model', 'haiku',
    ],
    antigravity: (quality) => [
      '--output-format', 'stream-json', '--disable-slash-commands', '--print-timeout', '10s',
      '--model', quality === 'deep' ? 'gemini-4-hydrogen-high' : 'gemini-4-hydrogen-low',
      '--settings', PATHS,
      '--print=<system_instructions>\nAnswer briefly.\n</system_instructions>\n\nhello',
    ],
    grok: (quality) => [
      '-p', '--model', quality === 'deep' ? 'grok-4.6' : 'grok-4.5', '--output-format', 'streaming-json',
      '--permission-mode', 'dontAsk', '--deny', '*', '--tools', 'todo_write',
      '--disallowed-tools', 'todo_write,search_tool,use_tool', '--disable-web-search',
      '--no-alt-screen', '--no-auto-update', '--cwd', PATHS,
    ],
    codex: (quality) => [
      'exec', '--json', '--ephemeral', '--strict-config', '--ignore-rules', '--skip-git-repo-check',
      '--no-subagents', '--sandbox', 'read-only', '--web-search', 'disabled',
      '--reasoning-summary', 'auto', '--effort', quality === 'deep' ? 'high' : 'low',
    ],
  };

  for (const provider of PROVIDER_IDS) {
    it(`${provider}: has exactly these arguments, and reads the prompt from the right place`, async () => {
      const { turn, runs } = setupCli(provider, fine(provider));
      expect(answerOf(await turn())).toBe('Fine.');
      expect(answerOf(await turn({ quality: 'deep' }))).toBe('Fine.');
      const [fast, deep] = runs();
      expect(fast!.argv).toEqual(expected[provider]('fast'));
      expect(deep!.argv).toEqual(expected[provider]('deep'));
      // Antigravity has no documented way to read a prompt from stdin.
      expect(fast!.stdin.includes('hello')).toBe(provider !== 'antigravity');
      expect(fast!.argv.join(' ').includes('hello')).toBe(provider === 'antigravity');
      if (provider === 'claude') expect(fast!.systemPrompt).toContain('Answer briefly.');
    });
  }
});

describe('Texts from the project folder', () => {
  const FILE = [
    'const cost = "$& $1 $$" + \'\\n \\u0041\' + `${x}`;  ', '\t@media print { @import "./a.css"; }', '<b>&amp;</b> --- %s 你好 😀 é', '', '```', '',
  ].join('\n');

  for (const provider of PROVIDER_IDS) {
    it(`${provider}: reach the CLI as they are, and its blocks come back as they were written`, async () => {
      const mark = newMark();
      const answer = `One file.\n${mark} NEW a.js\n${FILE}${mark} END\nThat is all.`;
      const { turn, runs } = setupCli(provider, prints(answerLines(provider, answer)));
      const changeRules = changeRulesFor({ mark, changes: true, asText: provider === 'codex' });
      const events = await turn({ projectText: FILE.repeat(400), changeRules });

      const [{ argv, stdin, systemPrompt = '' }] = runs() as [ReturnType<typeof runs>[number]];
      const received = [systemPrompt, stdin, ...argv].join('\n');
      expect(received).toContain(changeRules);
      expect(received).toContain(`${FILE.repeat(400)}\n\nhello`);

      const fullText = answerOf(events)!;
      expect(parseBlocks(fullText, { mark, copyDir: '' })).toMatchObject({
        shown: 'One file.\n\nThat is all.',
        blocks: [{ kind: 'new', path: 'a.js', text: FILE }],
        broken: [],
      });
      const filter = createBlockFilter(mark);
      const shown = only(events, 'text_delta').map(({ text }) => filter.push(text)).join('') + filter.end();
      expect(shown.trim()).toBe('One file.\n\nThat is all.');
    });
  }
});

describe('The environment of each CLI', () => {
  const NETWORK = {
    HTTPS_PROXY: 'http://proxy.example.com:8080',
    no_proxy: 'localhost,.example.com',
    NODE_EXTRA_CA_CERTS: '/etc/company-ca.pem',
    SSL_CERT_FILE: '/etc/company-bundle.pem',
  };
  const SECRETS = {
    ANTHROPIC_API_KEY: 'placeholder-a',
    GEMINI_API_KEY: 'placeholder-b',
    XAI_API_KEY: 'placeholder-c',
    OPENAI_API_KEY: 'placeholder-d',
    AWS_SECRET_ACCESS_KEY: 'placeholder-e',
    GH_TOKEN: 'placeholder-f',
  };
  const WEAKENING = { NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_OPTIONS: '--no-warnings' };

  for (const provider of PROVIDER_IDS) {
    it(`${provider}: gets the proxy and certificates of .env, and no key of anyone`, async () => {
      for (const [key, value] of Object.entries({ ...SECRETS, ...WEAKENING })) vi.stubEnv(key, value);
      const { turn, runs, registry } = setupCli(provider, fine(provider), {
        env: { ...NETWORK, ...SECRETS, ...WEAKENING, CLAUDE_CODE_OAUTH_TOKEN: 'placeholder-token' },
      });
      await turn();
      const { env } = runs()[0]!;
      expect(env).toMatchObject(NETWORK);
      for (const key of Object.keys({ ...SECRETS, ...WEAKENING })) expect(env, key).not.toHaveProperty(key);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(provider === 'claude' ? 'placeholder-token' : undefined);
      expect((await registry.getHealth(provider)).ready).toBe(true);
    });
  }

  it('is also used for the check whether somebody is signed in', async () => {
    const { registry, root } = setupCli('claude', '', {
      env: NETWORK,
      side: `if (argv[0] === 'auth') { fs.writeFileSync(__dirname + '/env.json', JSON.stringify(process.env)); console.log('{"loggedIn":true}'); process.exit(0); }`,
    });
    await registry.getHealth('claude');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'env.json'), 'utf8'))).toMatchObject(NETWORK);
  });
});

// =============================================================================
// What each CLI says when it fails
// =============================================================================

interface Failure {
  what: string;
  body: string;
  code: string;
  retryable: boolean;
  /** State of the provider after one such turn. */
  circuit: string;
  message?: RegExp;
}
const exits = (code: number, stderr: string) => `process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${code};`;
const claudeError = (error: string, text: string) =>
  prints([
    answerLines('claude', '')[0],
    { type: 'assistant', error, message: { role: 'assistant', content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', is_error: true, result: text },
  ]) + 'process.exitCode = 1;';

const FAILURES: Record<ProviderId, Failure[]> = {
  claude: [
    {
      what: 'a used-up plan',
      body: claudeError('rate_limit', "You've hit your limit · resets 3pm"),
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false, circuit: 'open_quota', message: /resets 3pm/,
    },
    {
      what: 'an ended sign-in',
      body: claudeError('authentication_failed', 'Your session has ended. Please run /login'),
      code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false, circuit: 'open_auth', message: /session has ended/,
    },
    {
      what: 'a used-up plan in words nobody has seen before',
      body: claudeError('rate_limit', 'Come back on Monday'),
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false, circuit: 'open_quota', message: /Monday/,
    },
    {
      what: 'no credit',
      body: claudeError('billing_error', 'Credit balance is too low'),
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false, circuit: 'open_quota',
    },
    {
      what: 'an unknown model',
      body: claudeError('model_not_found', 'There is an issue with the selected model (sonnet-9).'),
      code: ERROR_CODES.CLI_MODEL_UNAVAILABLE, retryable: false, circuit: 'closed', message: /sonnet-9/,
    },
    {
      what: 'a prompt that is too long',
      body: claudeError('invalid_request', 'Prompt is too long'),
      code: ERROR_CODES.VALIDATION_ERROR, retryable: false, circuit: 'closed', message: /too long/,
    },
    {
      what: 'too much traffic',
      body: claudeError('server_error', 'API Error: 529 Overloaded'),
      code: ERROR_CODES.CLI_EXIT_NONZERO, retryable: true, circuit: 'closed', message: /overloaded right now/,
    },
    {
      what: 'a crash',
      body: exits(134, 'Segmentation fault'),
      code: ERROR_CODES.CLI_EXIT_NONZERO, retryable: true, circuit: 'closed', message: /Segmentation fault/,
    },
  ],
  antigravity: [
    {
      what: 'a used-up plan',
      body: prints([{ event: 'result', status: 'error', error: 'RESOURCE_EXHAUSTED: quota reached' }]) + 'process.exitCode = 1;',
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false, circuit: 'open_quota',
    },
    {
      what: 'an ended sign-in',
      body: exits(1, 'Error: not logged in. Run agy login.'),
      code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false, circuit: 'open_auth',
    },
    {
      what: 'nobody signed in, in other words',
      body: exits(1, 'Error: Please sign in to view available models.'),
      code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false, circuit: 'open_auth',
    },
    {
      what: 'an argument it does not know',
      body: exits(2, 'unknown flag: --settings'),
      code: ERROR_CODES.SANDBOX_ERROR, retryable: false, circuit: 'closed', message: /agy/,
    },
  ],
  grok: [
    {
      what: 'a used-up plan',
      body: prints([{ type: 'error', message: 'You have reached your usage limit' }]) + 'process.exitCode = 1;',
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false, circuit: 'open_quota',
    },
    {
      what: 'an ended sign-in',
      body: exits(1, 'Error: Not signed in. Run `grok login`.'),
      code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false, circuit: 'open_auth',
    },
    {
      what: 'a crash',
      body: exits(101, "thread 'main' panicked"),
      code: ERROR_CODES.CLI_EXIT_NONZERO, retryable: true, circuit: 'closed', message: /panicked/,
    },
  ],
  codex: [
    {
      what: 'a used-up plan',
      body: prints([{ type: 'turn.failed', error: { message: "You've hit your usage limit. try again at 6:34 AM." } }]) + 'process.exitCode = 1;',
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false, circuit: 'open_quota',
    },
    {
      what: 'a crash',
      body: exits(101, "thread 'main' panicked"),
      code: ERROR_CODES.CLI_EXIT_NONZERO, retryable: true, circuit: 'closed',
    },
  ],
};

describe('A CLI that fails', () => {
  for (const provider of PROVIDER_IDS) {
    it.each(FAILURES[provider].map((f) => [f.what, f] as const))(`${provider}: %s`, async (_what, failure) => {
      const { turn, registry } = setupCli(provider, failure.body);
      const events = await turn();
      expect(only(events, 'done')).toEqual([]);
      expect(only(events, 'error')).toHaveLength(1);
      const [error] = only(events, 'error');
      expect(error).toMatchObject({ code: failure.code, retryable: failure.retryable });
      if (failure.message) expect(error!.message).toMatch(failure.message);
      expect(registry.peekCircuit(provider).state).toBe(failure.circuit);
    });

    it(`${provider}: may think in silence for as long as its program needs`, async () => {
      const isLong = provider === 'antigravity' || provider === 'codex';
      const quiet = setupCli(provider, 'setTimeout(() => {}, 60000);');
      const startedAt = Date.now();
      expect(only(await quiet.turn({ stallTimeoutMs: 700 }), 'error')).toMatchObject([{ code: ERROR_CODES.CLI_TIMEOUT_STALL }]);
      expect(Date.now() - startedAt).toBeGreaterThan(isLong ? 2_000 : 650);
    });

    it(`${provider}: silence and the limit for a whole answer`, async () => {
      const stuck = setupCli(provider, 'setTimeout(() => {}, 60000);');
      expect(only(await stuck.turn({ stallTimeoutMs: 100 }), 'error')).toMatchObject([
        { code: ERROR_CODES.CLI_TIMEOUT_STALL, retryable: true },
      ]);
      const chatty = setupCli(provider, `setInterval(() => { ${prints([{ type: 'system' }])} }, 50);`);
      expect(only(await chatty.turn({ wallTimeoutMs: 1_500, stallTimeoutMs: 1_200 }), 'error')).toMatchObject([
        { code: ERROR_CODES.CLI_TIMEOUT_WALL, retryable: true },
      ]);
    });
  }
});

// =============================================================================
// Claude
// =============================================================================

describe('Claude', () => {
  const init = { type: 'system', subtype: 'init', model: 'claude-opus-5-6' };
  const text = (t: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
  const result = (extra: object = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'Fine.', ...extra });

  it('says that it tries again, and that another model took over', async () => {
    const { turn } = setupCli(
      'claude',
      prints([
        init,
        { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500 },
        { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 900 },
        { type: 'system', subtype: 'model_fallback', original_model: 'claude-opus-5-6', fallback_model: 'claude-sonnet-5-6' },
        { ...init, model: 'claude-sonnet-5-6' },
        text('Fine.'),
        result(),
      ]),
    );
    const events = await turn();
    expect(only(events, 'init').map((e) => e.model)).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6']);
    expect(thoughtsOf(events)).not.toContain('1 of 10');
    expect(thoughtsOf(events)).toContain('2 of 10');
    expect(thoughtsOf(events)).toContain('claude-sonnet-5-6 answers instead');
    expect(answerOf(events)).toBe('Fine.');
  });

  it('does not wait for more tries when the login was refused', async () => {
    const retry = (attempt: number) => ({
      type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 500, error_status: 401, error: 'authentication_failed',
    });
    const { turn, rows, root } = setupCli(
      'claude',
      `fs.writeFileSync(__dirname + '/pid', String(process.pid));
       ${prints([init, retry(1), retry(2), retry(3), retry(4)])}
       setTimeout(() => {}, 60_000);`,
    );
    const events = await turn();
    expect(only(events, 'error')).toEqual([
      { type: 'error', code: ERROR_CODES.CLI_AUTH_EXPIRED, message: expect.stringMatching(/login/), retryable: false },
    ]);
    expect(rows.get('claude')?.state).toBe('open_auth');
    expect(await hasEnded(Number(fs.readFileSync(path.join(root, 'pid'), 'utf8')))).toBe(true);
  });

  it('answers with the structured output alone when a format was asked for', async () => {
    const { turn, runs } = setupCli(
      'claude',
      prints([init, text('Here you go: '), text('{"ok":'), result({ structured_output: { ok: true } })]),
    );
    const jsonSchema = { type: 'object' };
    expect(answerOf(await turn({ jsonSchema }))).toBe('{"ok":true}');
    expect(runs()[0]!.argv.slice(-2)).toEqual(['--json-schema', JSON.stringify(jsonSchema)]);
    expect(answerOf(await turn())).toBe('Here you go: {"ok":');
  });
});

// =============================================================================
// Signed in or not
// =============================================================================

describe('The check whether a CLI is signed in', () => {
  const says = (command: string, output: string, code = 0) =>
    `if (argv[0] === '${command}') { fs.appendFileSync(__dirname + '/asked', 'x'); console.log(${JSON.stringify(output)}); process.exit(${code}); }`;
  const asked = (root: string) => (fs.existsSync(path.join(root, 'asked')) ? fs.readFileSync(path.join(root, 'asked'), 'utf8').length : 0);

  it.each([
    ['claude', says('auth', '{"loggedIn": false, "authMethod": "none"}', 1)],
    ['grok', says('models', 'You are not authenticated.\n\nDefault model: grok-4.6')],
    ['antigravity', says('login', 'Not signed in', 1)],
    ['antigravity', says('login', '', 1)],
  ] as const)('%s: a signed-out CLI is not ready, and says what to do', async (provider, side) => {
    const { registry, root } = setupCli(provider, '', { side });
    const health = await registry.getHealth(provider, true);
    expect(health).toMatchObject({ ready: false, authStatus: 'expired', circuitState: 'open_auth' });
    expect(health.detail).toContain(getLoginCommand(provider));
    // Asked again each time, so that a login counts at once.
    await registry.getHealth(provider, true);
    expect(asked(root)).toBe(2);
    // A prompt sent to it is still tried.
    expect((await registry.isUsable(provider)).ok).toBe(true);
  });

  it.each([
    ['claude', says('auth', '{"loggedIn": true, "authMethod": "claude.ai"}')],
    ['grok', says('models', 'You are logged in with grok.com.')],
    ['antigravity', says('login', 'Signed in')],
  ] as const)('%s: a good answer is kept for a while', async (provider, side) => {
    const { registry, root } = setupCli(provider, '', { side });
    for (let i = 0; i < 3; i++) {
      expect(await registry.getHealth(provider, true)).toMatchObject({ ready: true, authStatus: 'ok', circuitState: 'closed' });
    }
    expect(asked(root)).toBe(1);
  });

  it.each([
    ['claude', says('auth', 'error: unknown command', 1)],
    ['grok', says('models', 'Could not reach the server', 1)],
    ['antigravity', says('login', 'unknown command', 2)],
    ['antigravity', says('login', 'Could not reach the login server', 1)],
  ] as const)('%s: no clear answer counts as unknown, and the CLI stays usable', async (provider, side) => {
    const { registry, root } = setupCli(provider, '', { side });
    for (let i = 0; i < 2; i++) {
      expect(await registry.getHealth(provider, true)).toMatchObject({ ready: true, authStatus: 'unknown' });
    }
    expect(asked(root)).toBe(1);
  });

  it.each(['1.5.27', 'agy (unknown version)'])('antigravity: %s is not asked, because it could try to sign in', async (version) => {
    const { registry, root } = setupCli('antigravity', '', { side: says('login', 'Opening your browser', 1), version });
    expect(await registry.getHealth('antigravity', true)).toMatchObject({ ready: true, authStatus: 'unknown' });
    expect(asked(root)).toBe(0);
  });

  it('antigravity: 1.5.28 is asked with the words of its changelog', async () => {
    const { registry, root } = setupCli('antigravity', '', {
      side: `if (argv[0] === 'login') { fs.writeFileSync(__dirname + '/asked', argv.join(' ')); process.exit(1); }`,
      version: 'agy 1.5.28',
    });
    expect((await registry.getHealth('antigravity', true)).authStatus).toBe('expired');
    expect(fs.readFileSync(path.join(root, 'asked'), 'utf8')).toBe('login --status');
  });
});

// =============================================================================
// Antigravity
// =============================================================================

describe('Antigravity that ends well without a word', () => {
  const SILENT = [{ type: 'init', model: 'gemini-4-hydrogen-low', permission_mode: 'request-review' }, { type: 'result', status: 'ok', result: '' }];
  const run = (lines: unknown[], after = '') => `${prints(lines)} ${after}`;
  /** Does the first the first time, and the second from then on. */
  const inTurn = (first: string, second: string) =>
    `if (fs.readFileSync(__dirname + '/runs.ndjson', 'utf8').trim().split('\\n').length === 1) { ${first} } else { ${second} }`;

  it('is asked once more by itself, and nobody hears of it', async () => {
    const { turn, runs, logs } = setupCli('antigravity', inTurn(run(SILENT), fine('antigravity')));
    const events = await turn();
    expect(events.map(({ type }) => type)).toEqual(['init', 'text_delta', 'done']);
    expect(answerOf(events)).toBe('Fine.');
    const [first, second] = runs();
    expect(second!.argv).toEqual(first!.argv);
    expect(logs.map(({ event }) => event).filter((event) => /silent|without_text/.test(event))).toEqual(['antigravity_silent']);
  });

  it('is an error with Retry the second time', async () => {
    const { turn, runs } = setupCli('antigravity', run(SILENT));
    const events = await turn();
    expect(runs()).toHaveLength(2);
    expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.CLI_PARSE_ERROR, retryable: true }]);
    expect(only(events, 'init')).toHaveLength(1);
    expect(answerOf(events)).toBeUndefined();
  });

  it.each<[string, unknown[], { after?: string; code?: string }]>([
    ['has shown what it thinks', [{ type: 'step_update', step: { kind: 'thinking', text: 'First the numbers.' } }, SILENT[1]], {}],
    ['has used a tool', [{ type: 'step_update', step: { tool_name: 'search_web', state: 'done', output: 'Sunny' } }, SILENT[1]], {}],
    ['was not allowed to use one', [{ ...SILENT[1], denied_actions: ['command(ls)'] }], {}],
    ['has ended with an error', [SILENT[1]], { after: 'process.exitCode = 1;', code: ERROR_CODES.CLI_EXIT_NONZERO }],
  ])('is not asked again when it %s', async (_when, lines, { after, code = ERROR_CODES.CLI_PARSE_ERROR }) => {
    const { turn, runs } = setupCli('antigravity', run([SILENT[0], ...lines], after));
    const events = await turn({ access: { web: true, projectDir: null, changes: false } });
    expect(runs()).toHaveLength(1);
    expect(only(events, 'error')).toMatchObject([{ code }]);
  });

  it('gets no more time than one answer may take', async () => {
    const WALL = 3_000;
    const { turn, runs } = setupCli('antigravity', inTurn(`setTimeout(() => { ${run(SILENT)} }, 1_500);`, 'setTimeout(() => {}, 60_000);'));
    const startedAt = Date.now();
    const events = await turn({ wallTimeoutMs: WALL });
    expect(Date.now() - startedAt).toBeLessThan(WALL + 1_400);
    expect(runs()).toHaveLength(2);
    expect(only(events, 'error')).toMatchObject([
      { code: ERROR_CODES.CLI_TIMEOUT_WALL, message: 'Antigravity was stopped after 3 seconds, the longest an answer may take.' },
    ]);
  });

  it('is not asked again once the owner has stopped the answer', async () => {
    const stop = new AbortController();
    const { stream, runs } = setupCli('antigravity', run(SILENT, 'setTimeout(() => {}, 60_000);'));
    const events: AdapterEvent[] = [];
    for await (const event of stream({ signal: stop.signal })) {
      events.push(event);
      if (event.type === 'init') stop.abort();
    }
    expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.RUN_ABORTED }]);
    expect(runs()).toHaveLength(1);
  });
});

// =============================================================================
// Grok
// =============================================================================

describe('Grok', () => {
  const writesSession = (after: string) => `
const dir = process.env.GROK_HOME + '/sessions/%2Fsandbox/' + process.pid;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(dir + '/chat_history.jsonl', 'a copy of the prompt');
fs.writeFileSync(process.env.GROK_HOME + '/sessions/session_search.sqlite', 'and another');
for (const name of ['sessions/1/session.sqlite', 'projects/sandbox/agent-transcripts/1.jsonl', 'data.sqlite']) {
  const file = process.env.GROK_HOME + '/agent-host/' + name;
  fs.mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true });
  fs.writeFileSync(file, 'x');
}
${after}`;
  /** Where Grok 1 and Grok 2 write what was said. */
  const sessions = (home: string) =>
    [home, path.join(home, 'access')]
      .flatMap((dir) => ['sessions', 'agent-host/sessions', 'agent-host/projects'].map((name) => path.join(dir, name)))
      .filter((dir) => fs.existsSync(dir));

  it('leaves no copy of the conversation behind, also after a failed turn or one with access', async () => {
    for (const body of [fine('grok'), 'process.exitCode = 1;']) {
      const { turn, config } = setupCli('grok', writesSession(body));
      const home = config.paths.grokHomeDir;
      await turn();
      expect(sessions(home)).toEqual([]);
      await turn({ access: { web: true, projectDir: null, changes: false } });
      expect(sessions(home)).toEqual([]);
      expect(fs.existsSync(path.join(home, 'config.toml'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'agent-host', 'data.sqlite'))).toBe(true);
    }
  });

  it("leaves the owner's own Grok chats alone when the setting names that folder", async () => {
    const own = fs.realpathSync(makeTempDir());
    vi.stubEnv('HOME', own);
    const chats = ['sessions', 'agent-host/sessions', 'agent-host/projects'].map((name) => path.join(own, '.grok', name));
    for (const dir of chats) fs.mkdirSync(dir, { recursive: true });
    const { turn } = setupCli('grok', fine('grok'), {
      env: { AI_COLLAB_GROK_HOME_DIR: path.join(own, '.grok') },
    });
    await turn();
    expect(chats.filter((dir) => !fs.existsSync(dir))).toEqual([]);
  });

  it('keeps the folder while another answer still uses it', async () => {
    const { turn, stream, config } = setupCli(
      'grok',
      writesSession(
        `${fine('grok')} if (argv.includes('grok-4.6')) setTimeout(() => {}, 1200);`,
      ),
    );
    const home = config.paths.grokHomeDir;
    const slow = (async () => {
      const events: AdapterEvent[] = [];
      for await (const ev of stream({ quality: 'deep' })) events.push(ev);
      return events;
    })();
    await vi.waitFor(() => expect(sessions(home)).toHaveLength(3), { timeout: 5_000 });
    await turn();
    expect(sessions(home)).toHaveLength(3);
    await slow;
    expect(sessions(home)).toEqual([]);
  });
});
