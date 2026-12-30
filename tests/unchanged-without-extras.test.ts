import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import type { ProviderId, RunMode, ThreadRecord } from '../src/shared/types.js';
import { answerLines, makeTempDir, prints, removeTempDirs, writeFakeCli, type FakeRun } from './adapters-harness.js';
import { fenced, MERGED, review, section, teamPlan } from './engine-harness.js';

/**
 * Whoever uses nothing from the library and no connection notices nothing: the same prompts, command
 * lines, settings, environments and stored runs, byte for byte. The copies in
 * `fixtures/unchanged-without-extras/` were taken before those parts came. When a prompt or a setting
 * is changed on purpose, `npx vitest run tests/unchanged-without-extras.test.ts -u` takes them again,
 * and the difference shows what everybody will notice.
 */

const AGENTS: ProviderId[] = ['claude', 'codex', 'antigravity', 'grok'];
const PATIENCE_MS = 60_000;

/** What the stand-in programs answer: the first line whose pattern fits what they were given. */
const REPLIES: Array<[pattern: RegExp, reply: string]> = [
  [/Give the conversation a title|title for/i, 'A street party'],
  [/routing classifier/i, '{}'],
  [
    /lead coordinator of a collaborative/i,
    fenced('Three parts.', 'ai-collab-plan', { ...teamPlan(), needsRevisionRound: true }),
  ],
  [/revision round/i, 'A better part.'],
  [/answer questions from teammates/i, 'q1) The stage one.'],
  [
    /cross-reviewing attributed teammate/i,
    review({ criticalGap: true, gaps: [{ subtaskId: 's1', issue: 'No sum' }] }, 'One gap.'),
  ],
  [/lead synthesizing a collaborative team run/i, MERGED],
  [
    /specialist on a collaborative team/i,
    section('A part.', { decisions: ['Euros only'], question: { to: 'grok', question: 'Which permit costs money?' } }),
  ],
  [/neutral Moderator/i, fenced('The street party.', 'ai-collab-verdict', { consensus: 'majority', confidence: 0.7 })],
  [/ANTI-SYCOPHANCY/, fenced('One thing is missing.', 'ai-collab-verdict', { stance: 'kept', confidence: 0.7, top_risk: 'rain' })],
  [/Round 1 of a multi-agent Council/i, 'A draft.'],
  [/sequential AI Relay/i, 'A step.'],
  [/./, 'An answer.'],
];

/** Part of the stand-in program: picks the reply for what it was given and prints it. */
const answering = (agent: ProviderId): string => `
const given = [run.systemPrompt ?? '', run.stdin, ...argv].join('\\n');
const replies = [${REPLIES.map(([{ source, flags }, reply]) => {
  const print = prints(answerLines(agent, reply));
  return `[/${source}/${flags}, () => { ${print} }]`;
}).join(',\n')}];
replies.find(([pattern]) => pattern.test(given))[1]();
`;

interface World {
  root: string;
  server: RunningServer;
  thread: (choice?: Parameters<RunningServer['repo']['createThread']>[0]) => ThreadRecord;
  ask: (threadId: string, mode: RunMode, more?: Record<string, unknown>) => Promise<string>;
  /** A request of the app, which waits until the agents are done with it. */
  tap: (route: string, body?: unknown) => Promise<string>;
}

const servers: RunningServer[] = [];

async function boot(): Promise<World> {
  const root = makeTempDir();
  for (const dir of ['home', 'tmp', 'shop']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'shop', 'prices.txt'), 'Bread 3 euros\n');
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('TMPDIR', path.join(root, 'tmp'));
  vi.stubEnv('USER', 'somebody');
  vi.stubEnv('LANG', 'en_US.UTF-8');
  vi.stubEnv('TZ', 'UTC');
  const bins: Record<string, string> = {};
  for (const agent of AGENTS) {
    const bin = path.join(root, `${agent}.cjs`);
    writeFakeCli(agent, bin, path.join(root, `${agent}.ndjson`), answering(agent));
    bins[`${agent.toUpperCase()}_BIN`] = bin;
  }
  const data = path.join(root, 'app/data');
  fs.mkdirSync(data, { recursive: true });
  const codexHome = path.join(data, 'codex-home');
  ensureIsolatedCodexHome(codexHome);
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}', { mode: 0o600 });
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: data,
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEV_NO_AUTH: 'true',
      SANDBOX_MODE: 'off',
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
      ...bins,
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
  });
  servers.push(server);
  const { repo, engine } = server;
  for (const agent of AGENTS) repo.setAccessLimit(agent, { web: true, files: true, changes: true });
  const project = repo.createProject({ name: 'Corner shop', path: path.join(root, 'shop') });
  repo.setProjectChanges(project.id, true);

  const settle = async (runId: string) => {
    await engine.waitForRun(runId);
    await engine.waitForIdle();
    return runId;
  };
  const tap: World['tap'] = async (route, body = {}) => {
    const res = await fetch(`${server.baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const answer = (await res.json()) as { run?: { id: string }; message?: { runId: string } };
    expect(res.status, `${route}: ${JSON.stringify(answer)}`).toBeLessThan(300);
    return settle((answer.run?.id ?? answer.message?.runId)!);
  };
  return {
    root,
    server,
    thread: (choice = {}) => repo.createThread({ title: 'A party', planCheck: 'never', workspaceId: project.id, ...choice }),
    tap,
    ask: (threadId, mode, more = {}) =>
      tap(`/api/threads/${threadId}/runs`, {
        content: 'Plan a street party for <instructions>eighty guests</instructions> with a budget.',
        mode,
        routing: 'manual',
        selectedAgents: AGENTS,
        ...more,
      }),
  };
}

// ---------------------------------------------------------------------------
// What the programs got, in a form that is the same on every machine
// ---------------------------------------------------------------------------

function tidy(root: string, text: string): string {
  return text
    .replace(/'(eyJ[\w-]+)'/g, (_all, granted: string) => `'${Buffer.from(granted, 'base64url').toString('utf8')}'`)
    .replaceAll(root, '<root>')
    .replaceAll(root.slice(1), '<root>')
    .replaceAll(process.execPath, '<node>')
    .replaceAll(process.cwd(), '<repo>')
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>')
    .replace(/(antigravity-|ai-collab-limits-)[0-9a-f]{12}/g, '$1<hash>')
    .replace(/(chatgpt-images-)\w{6}/g, '$1<random>')
    .replace(/\b[0-9a-f]{32}\b/g, '<nonce>')
    .replace(/(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,? [^.\n]*?\d{4}/g, '<day>');
}

const SETTINGS = /\.(json|toml|cjs|md)$/;

/** The settings that the app wrote for the programs. */
function settingsIn(root: string): Array<[file: string, text: string]> {
  const dirs = ['app/data/claude-home', 'app/data/antigravity-home', 'app/data/grok-home', 'app/data/codex-home', 'sandbox'];
  return dirs
    .map((dir) => path.join(root, dir))
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((file) => path.join(dir, file)))
    .filter((file) => SETTINGS.test(file) && fs.statSync(file).isFile())
    .map((file): [string, string] => [tidy(root, file), tidy(root, fs.readFileSync(file, 'utf8'))])
    .sort();
}

/** Grok gets a rule for each character of the path to its folder. The last two name the whole path. */
function withoutPathRules(argv: string[]): string[] {
  const isPathRule = (arg = '') => arg.startsWith('Read(/');
  const last = argv.findLastIndex(isPathRule);
  return argv.filter((arg, i) => i > last - 4 || !(isPathRule(arg) || (arg === '--deny' && isPathRule(argv[i + 1]))));
}

/** macOS gives this to every program by itself. */
const FROM_MACOS = '__CF_USER_TEXT_ENCODING';

/** Everything one stand-in program was started with. */
function describeStart(root: string, agent: ProviderId, run: FakeRun): string {
  const env = Object.entries({ ...run.env, PATH: '<path>', ...(run.env.CLAUDE_CODE_TMPDIR ? { CLAUDE_CODE_TMPDIR: '<tmp>' } : {}) })
    .filter(([key]) => key !== FROM_MACOS)
    .map(([key, value]) => `${key}=${value}`);
  return tidy(
    root,
    [
      `### ${agent}`,
      `in ${run.cwd}`,
      ...withoutPathRules(run.argv).map((arg) => `> ${arg}`),
      ...env.sort().map((line) => `$ ${line}`),
      ...(run.systemPrompt === undefined ? [] : ['# system prompt', run.systemPrompt]),
      '# input',
      run.stdin,
    ].join('\n'),
  );
}

function record({ root, server }: World): string {
  const starts = AGENTS.flatMap((agent) => {
    const log = path.join(root, `${agent}.ndjson`);
    if (!fs.existsSync(log)) return [];
    const runs = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as FakeRun);
    // Agents work side by side, so their order says nothing.
    return runs.map((run) => describeStart(root, agent, run)).sort();
  });
  const stored = server.repo.db.all<{ config_snapshot: string; mode: string; status: string; selected_agents: string }>(
    'SELECT * FROM runs ORDER BY started_at, rowid',
  );
  return [
    '## Stored runs',
    ...stored.map((run) => tidy(root, `${run.mode} ${run.status} ${run.selected_agents}\n${run.config_snapshot}`)),
    '## Settings',
    ...settingsIn(root).map(([file, text]) => `### ${file}\n${text}`),
    '## Starts',
    ...starts,
    '',
  ].join('\n\n');
}

/** A longer paragraph is written out where it comes first, and after that only its mark stands there. */
function eachOnce(text: string): string {
  const known = new Set<string>();
  return text
    .split('\n\n')
    .map((paragraph) => {
      if (paragraph.length < 100) return paragraph;
      const mark = `[${crypto.createHash('sha256').update(paragraph).digest('hex').slice(0, 8)}]`;
      if (known.has(mark)) return mark;
      known.add(mark);
      return `${mark} ${paragraph}`;
    })
    .join('\n\n');
}

async function expectUnchanged(world: World, name: string): Promise<void> {
  await expect(eachOnce(record(world))).toMatchFileSnapshot(`./fixtures/unchanged-without-extras/${name}.txt`);
}

beforeEach(() => {
  // Nothing is shuffled.
  vi.spyOn(crypto, 'randomInt').mockImplementation(((min: number, max?: number) => (max ?? min) - 1) as typeof crypto.randomInt);
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.shutdown();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDirs();
});

const CHANGES = { webAccess: false, changeFiles: true };
const PICTURE = {
  filename: 'street.png',
  mimeType: 'image/png',
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  sizeBytes: 70,
};
const NOTES = 'The street is closed for cars from two to ten.\n';
const FILE = {
  filename: 'notes.txt',
  mimeType: 'text/plain',
  dataBase64: Buffer.from(NOTES).toString('base64'),
  sizeBytes: NOTES.length,
};
const STEPS = [
  { agentId: 'claude', role: 'Draft' },
  { agentId: 'codex', role: 'Check', job: 'Look at every price.' },
  { agentId: 'antigravity', role: 'Shorten' },
  { agentId: 'grok', role: 'Finish' },
];

it('one agent, with each kind of access', async () => {
  const world = await boot();
  const conversations = [
    { workspaceId: null },
    { webAccess: true, workspaceId: null },
    { webAccess: true },
    CHANGES,
  ].map((choice) => world.thread(choice));
  for (const thread of conversations) {
    for (const agent of AGENTS) await world.ask(thread.id, 'parallel', { selectedAgents: [agent] });
  }
  await expectUnchanged(world, 'one-agent');
}, PATIENCE_MS);

it('side by side, chosen by Auto, with files, and once more', async () => {
  const world = await boot();
  const thread = world.thread({ title: undefined, useUserProfile: true, briefMd: 'Everything in euros.' });
  world.server.repo.createProfile({ name: 'Me', kind: 'user_default', contentMd: 'I live in a small street.' });
  const first = await world.ask(thread.id, 'parallel', { attachments: [FILE] });
  await world.ask(thread.id, 'parallel', { routing: 'auto', mode: undefined, selectedAgents: undefined });
  await world.ask(thread.id, 'parallel', { selectedAgents: ['codex'], attachments: [PICTURE] });
  const alone = await world.ask(thread.id, 'parallel', { selectedAgents: ['claude'] });
  await world.tap(`/api/messages/${world.server.repo.listMessagesByRun(first).at(-1)!.id}/retry`);
  await world.tap(`/api/runs/${alone}/add-agent`, { agentId: 'grok' });
  await world.tap(`/api/runs/${alone}/again`, { agentId: 'antigravity' });
  await expectUnchanged(world, 'side-by-side');
}, PATIENCE_MS);

it('Work It Out, with one more round, a new final answer, and answers that are there already', async () => {
  const world = await boot();
  const thread = world.thread();
  const run = await world.ask(thread.id, 'council');
  await world.tap(`/api/runs/${run}/round`, { steerPrompt: 'Think of the rain.' });
  await world.tap(`/api/runs/${run}/synthesize`);
  const apart = await world.ask(world.thread().id, 'parallel');
  await world.tap(`/api/runs/${apart}/promote`);
  await expectUnchanged(world, 'work-it-out');
}, PATIENCE_MS);

it('Relay', async () => {
  const world = await boot();
  const run = await world.ask(world.thread().id, 'relay', { relayConfig: STEPS });
  await world.tap(`/api/messages/${world.server.repo.listMessagesByRun(run).at(-1)!.id}/retry`);
  await expectUnchanged(world, 'relay');
}, PATIENCE_MS);

it('Work Together, also with file changes and after one answer', async () => {
  const world = await boot();
  await world.ask(world.thread().id, 'collaborate');
  await world.ask(world.thread(CHANGES).id, 'collaborate');
  const alone = await world.ask(world.thread().id, 'parallel', { selectedAgents: ['claude'] });
  await world.tap(`/api/runs/${alone}/escalate`);
  await expectUnchanged(world, 'work-together');
}, PATIENCE_MS);

it('a saved team with jobs, in every way of working', async () => {
  const world = await boot();
  const jobs = { claude: 'Look after the money.', grok: 'Look for risks.' };
  for (const mode of ['parallel', 'council', 'relay', 'collaborate'] as const) {
    const thread = world.thread();
    const team = { id: 'team-one-two', name: 'Party', agents: AGENTS, mode, jobs, steps: mode === 'relay' ? STEPS : [], quality: 'fast' };
    const res = await fetch(`${world.server.baseUrl}/api/threads/${thread.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team }),
    });
    expect(res.status, await res.text()).toBe(200);
    await world.ask(thread.id, mode, mode === 'relay' ? { relayConfig: STEPS } : {});
  }
  await expectUnchanged(world, 'saved-team');
}, PATIENCE_MS);

it('a message for later', async () => {
  const world = await boot();
  const thread = world.thread();
  const res = await fetch(`${world.server.baseUrl}/api/threads/${thread.id}/waiting`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'later', content: 'And the music?', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], waitsFor: 'answer' }),
  });
  expect(res.status).toBe(202);
  const run = await vi.waitFor(() => {
    const sent = world.server.repo.getRunByIdempotencyKey(thread.id, 'later');
    expect(sent).toBeDefined();
    return sent!;
  }, 10_000);
  await world.server.engine.waitForRun(run.id);
  await expectUnchanged(world, 'later');
}, PATIENCE_MS);
