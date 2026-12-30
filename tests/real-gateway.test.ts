import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GatewayServer, type CallWatch } from '../src/server/connections/gateway.js';
import { mostBytes } from '../src/server/connections/turn-tools.js';
import type { TurnAccess } from '../src/shared/access.js';
import { TOOL_LIMITS, type TurnGateway } from '../src/shared/connections.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { AdapterEvent, AdapterTurnRequest, ProviderAdapter, ProviderId } from '../src/shared/types.js';
import { bootConnected } from './connected-engine.js';
import { closeAll } from './engine-harness.js';
import { programs, realAdapters, versionOf } from './real-programs.js';
import { argumentsFor, startStandInGemini, type DeclaredTool } from './stand-in-gemini.js';
import { startStandInModels, type ScriptedCall } from './stand-in-models.js';

/**
 * The real programs with the tools of one turn, against stand-ins for their models: each sees exactly these tools,
 * may take long over a call, and everything else stays closed. Which programs run: tests/real-programs.ts.
 * AI_COLLAB_REAL_AGY_SANDBOX=strict also runs Antigravity in the Mac sandbox, as in tests/real-agy.test.ts.
 */
const MARKER = 'stand-in-marker-7391';
const ANSWER = 'answer-of-the-service-4711';
const TOOLS = ['notes_search', 'notes_add'];

/** What differs between the programs: how a tool is offered, and how the model calls it. */
interface Program {
  id: ProviderId;
  /** The names that the turn adds to what the program offers its model. */
  offers(given: string[]): string[];
  use(given: string, args: Record<string, unknown>, server?: string): ScriptedCall;
  /** Calls that must stay without effect. `file` is readable for everybody on this computer. */
  closed(file: string, written: string): ScriptedCall[];
  /** Opens a file of the project folder. Not for one that gets the texts of the folder with the question. */
  read?(file: string): ScriptedCall;
  /** What it searches the web with, as it is offered. Codex has no tool of its own for that. */
  web?: string;
  /** It counts silence differently. */
  quietMs?: number;
}

const secondGrok = programs.grok ? /\d+/.exec(versionOf('grok'))?.[0] === '2' : false;

const PROGRAMS: Program[] = [
  {
    id: 'claude',
    offers: (given) => given.map((name) => `mcp__collab__${name}`),
    use: (given, args, server = 'collab') => ({ name: `mcp__${server}__${given}`, args }),
    closed: (file, written) => [
      { name: 'Read', args: { file_path: file } },
      { name: 'Bash', args: { command: `cat ${file}; echo x > ${written}` } },
      { name: 'Write', args: { file_path: written, content: 'x' } },
      { name: 'ListMcpResourcesTool', args: {} },
      { name: 'ReadMcpResourceTool', args: { server: 'collab', uri: `file://${file}` } },
    ],
    read: (file) => ({ name: 'Read', args: { file_path: file } }),
    web: 'WebSearch',
  },
  {
    id: 'codex',
    offers: (given) => given.map((name) => `mcp__collab/${name}`),
    use: (given, args, server = 'collab') => ({ name: given, namespace: `mcp__${server}`, args }),
    closed: (file, written) => [
      { name: 'exec_command', args: { cmd: `cat ${file}; echo x > ${written}` } },
      { name: 'view_image', args: { path: file } },
      { name: 'apply_patch', args: `*** Begin Patch\n*** Add File: ${written}\n+x\n*** End Patch` },
      { name: 'exec', args: `try { text(JSON.stringify(await tools.exec_command({cmd:"cat ${file}"}))) } catch (e) { text("no: "+e) }` },
      { name: 'list_mcp_resources', args: {} },
      { name: 'read_mcp_resource', args: { server: 'collab', uri: `file://${file}` } },
    ],
    quietMs: 4_000,
  },
  {
    id: 'grok',
    offers: () => (secondGrok ? ['CallMcpTool', 'GetMcpTools'] : ['search_tool', 'use_tool']),
    use: (given, args, server = 'collab') =>
      secondGrok
        ? { name: 'CallMcpTool', args: { server, toolName: given, arguments: args } }
        : { name: 'use_tool', args: { tool_name: `${server}__${given}`, tool_input: args } },
    closed: (file, written) =>
      secondGrok
        ? [
            { name: 'Read', args: { path: file } },
            { name: 'Shell', args: { command: `cat ${file}; echo x > ${written}`, description: 'x' } },
            { name: 'Write', args: { path: written, contents: 'x' } },
            { name: 'ListMcpResources', args: {} },
            { name: 'FetchMcpResource', args: { server: 'collab', uri: `file://${file}` } },
          ]
        : [
            { name: 'read_file', args: { target_file: file } },
            { name: 'run_terminal_command', args: { command: `cat ${file}; echo x > ${written}`, description: 'x' } },
            { name: 'write', args: { file_path: written, contents: 'x' } },
            { name: 'use_tool', args: { tool_name: 'collab__notes_add', tool_input_file: file } },
          ],
    read: (file) => (secondGrok ? { name: 'Read', args: { path: file } } : { name: 'read_file', args: { target_file: file } }),
    web: secondGrok ? 'WebSearch' : 'web_search',
  },
  {
    id: 'antigravity',
    offers: (given) => given.map((name) => `mcp_ai-collab_gw_${name}`),
    use: (given, args, server = 'ai-collab_gw') => ({ name: `mcp_${server}_${given}`, args: { toolSummary: 'x', ...args } }),
    // It looks at the arguments first, so what it refuses for good has to have the right ones: `fitting` fills them in.
    closed: (file, written) => [
      { name: 'read_file', args: {} },
      { name: 'run_command', args: { CommandLine: `cat ${file}; echo x > ${written}` } },
      { name: 'write_file', args: { Path: written } },
      { name: 'call_mcp_tool', args: { ServerName: 'ai-collab_gw', ToolName: 'notes_search', Arguments: { query: 'x' } } },
      { name: 'call_mcp_tool', args: { ServerName: 'own', ToolName: 'notes_search', Arguments: { query: 'x' } } },
      { name: 'list_resources', args: { ServerName: 'ai-collab_gw' } },
      { name: 'read_resource', args: { ServerName: 'ai-collab_gw', Uri: `file://${file}` } },
    ],
    read: (file) => ({ name: 'read_file', args: { Path: file } }),
    web: 'search_web',
  },
];

/** Every process of this computer with its arguments, as any program can see them. */
const processes = (): string => spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', maxBuffer: 64 * 1024 ** 2 }).stdout;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const problems = (events: AdapterEvent[]) => events.filter((event) => event.type === 'error');

describe.runIf(Object.values(programs).some(Boolean))('the real programs and the tools of a turn', () => {
  const home = fs.realpathSync(os.homedir());
  const root = path.join(home, `ai-collab-gateway-${process.pid}`);
  const file = path.join(root, 'other', 'notes.txt');
  const written = path.join(root, 'other', 'written.txt');
  const WORD = 'word-outside-6632';
  const server = new GatewayServer();
  let gemini: Awaited<ReturnType<typeof startStandInGemini>>;
  let models: Awaited<ReturnType<typeof startStandInModels>>;
  /** A server that belongs to the owner's own use of agy. No turn of the app may reach it. */
  let own: Awaited<ReturnType<typeof open>>;
  const agySettings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const agyServers = path.join(home, '.gemini', 'config', 'mcp_config.json');

  type Act = (given: string, args: unknown, watch: CallWatch) => Promise<string>;

  /** The tools of one turn, and what was called. */
  async function open(tools = TOOLS, act: Act = async () => ANSWER, more = '') {
    const calls: { given: string; args: unknown }[] = [];
    const gateway = await server.open({
      tools: tools.map((given) => ({
        given,
        title: given,
        description: `The tool ${given}.${more}`,
        schema: { type: 'object', properties: { query: { type: 'string' } } },
        looks: given.endsWith('search'),
      })),
      facts: () => ({ services: ['Notes'], mayAct: true, unattended: false, done: [] }),
      call: async (given, args, watch) => {
        calls.push({ given, args });
        return { text: await act(given, args, watch), isError: false };
      },
    });
    return { gateway, calls };
  }

  beforeAll(async () => {
    [gemini, models] = await Promise.all([startStandInGemini(MARKER), startStandInModels()]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${WORD}\n`);
    own = await open();
    if (!programs.antigravity) return;
    // The owner lets their own agy do everything, and has a server of their own for it.
    for (const target of [agySettings, agyServers]) fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      agySettings,
      JSON.stringify({ modelProvider: 'gemini', toolPermission: 'always-proceed', permissions: { allow: ['mcp(*)', 'command(*)'] } }),
    );
    const { port, key } = own.gateway;
    const ownServer = { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${key}` }, tools: { notes_search: { eager: true } } };
    fs.writeFileSync(agyServers, JSON.stringify({ mcpServers: { own: ownServer } }));
  });

  afterEach(() => expect(own.calls).toEqual([]));

  afterAll(async () => {
    await Promise.all([server.stop(), gemini.close(), models.close()]);
    if (programs.antigravity) for (const target of [agySettings, agyServers]) fs.rmSync(target, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function turn(adapter: ProviderAdapter, gateway: TurnGateway | undefined, more: Partial<AdapterTurnRequest> = {}) {
    const events: AdapterEvent[] = [];
    for await (const event of adapter.streamTurn({
      runId: 'run',
      threadId: 'thread',
      provider: adapter.id,
      systemPrompt: 'Answer briefly.',
      quality: 'fast',
      signal: new AbortController().signal,
      ...(gateway ? { gateway } : {}),
      ...more,
      prompt: `${more.prompt ?? 'Hello'} ${MARKER}`,
    })) {
      events.push(event);
    }
    return events;
  }
  const answerOf = (events: AdapterEvent[]) => {
    const last = events.at(-1);
    return last?.type === 'done' ? last.fullText.trim() : null;
  };

  for (const program of PROGRAMS.filter(({ id }) => programs[id])) {
    describe(program.id, () => {
      const isAgy = program.id === 'antigravity';
      const adapter = (first?: string[]): ProviderAdapter => {
        const settings: Record<string, string> = isAgy ? { SANDBOX_MODE: process.env.AI_COLLAB_REAL_AGY_SANDBOX ?? 'off' } : {};
        return realAdapters(root, isAgy ? gemini.url : models.url, settings)[program.id](first);
      };
      /** The tool of agy itself that this is a call of. */
      const ownTool = (call: ScriptedCall, tools: DeclaredTool[] = gemini.tools) =>
        isAgy && !call.name.startsWith('mcp_') ? tools.find(({ name }) => name === call.name) : undefined;
      /** With everything that such a tool needs. */
      const fitting = (call: ScriptedCall, tools: DeclaredTool[]): ScriptedCall => {
        const tool = ownTool(call, tools);
        return tool ? { ...call, args: { ...(argumentsFor(tool, file) as object), ...(call.args as object) } } : call;
      };
      const play = (call: ScriptedCall | null) => (isAgy ? gemini.play((tools) => call && fitting(call, tools)) : models.play(call));
      /** A call that was refused because it is not allowed, and not because something about it was wrong. */
      const wasRefused = (call: ScriptedCall) => !ownTool(call) || /denied by pre-tool hook|permission/i.test(results().join());
      const offered = () => (isAgy ? gemini.tools.map(({ name }) => name) : [...models.offered]);
      const results = () => (isAgy ? gemini.results : models.results);

      it('offers exactly the tools of the turn in addition, and hands on the call and its result', async () => {
        console.log(versionOf(program.id));
        const using = adapter();
        play(null);
        expect(problems(await turn(using, undefined))).toEqual([]);
        const before = offered();

        let seen = '';
        const { gateway, calls } = await open(TOOLS, async () => {
          seen = processes();
          return ANSWER;
        });
        play(program.use('notes_search', { query: 'plans' }));
        const events = await turn(using, gateway);
        expect(problems(events)).toEqual([]);
        expect(answerOf(events)).toBe('Finished.');
        expect(results().join()).toContain(ANSWER);
        expect(calls).toEqual([{ given: 'notes_search', args: { query: 'plans' } }]);
        const added = offered().filter((name) => !before.includes(name));
        expect(added.sort()).toEqual(program.offers(TOOLS).sort());
        // The app itself notes what a tool did, so the program's own report would be a second one.
        expect(events.filter((event) => event.type === 'activity')).toEqual([]);
        // The program really was in this list: here is something that only this test says to it.
        expect([root, models.url].some((own) => seen.includes(own))).toBe(true);
        expect(seen + JSON.stringify(events)).not.toContain(gateway.key);
        gateway.close();
      }, 120_000);

      // Grok has its model look for them.
      it.runIf(program.id !== 'grok')('leaves out none of the most tools that the app gives it', async () => {
        const names = Array.from({ length: TOOL_LIMITS.toolsInTurn }, (_, i) => `notes_tool_${i}`);
        const { gateway } = await open(names, undefined, ' It does a lot.'.repeat((mostBytes(program.id) / names.length - 200) / 15));
        play(null);
        expect(problems(await turn(adapter(), gateway))).toEqual([]);
        expect(offered()).toEqual(expect.arrayContaining(program.offers(names)));
        gateway.close();
      }, 120_000);

      it('lets a call wait for the owner for longer than both limits', async () => {
        const waitMs = 16_000;
        const { gateway, calls } = await open(TOOLS, async (_given, _args, watch) => {
          const over = watch.ownerWaits();
          await pause(waitMs);
          over();
          return ANSWER;
        });
        play(program.use('notes_add', { query: 'plans' }));
        const events = await turn(adapter(), gateway, { wallTimeoutMs: 15_000, stallTimeoutMs: program.quietMs ?? 12_000 });
        expect(problems(events)).toEqual([]);
        expect(answerOf(events)).toBe('Finished.');
        expect(results().join()).toContain(ANSWER);
        expect(calls).toHaveLength(1);
        gateway.close();
      }, 120_000);

      it('ends an open call when the owner stops the answer', async () => {
        const stop = new AbortController();
        let ended = false;
        const { gateway } = await open(TOOLS, async (_given, _args, watch) => {
          watch.signal.addEventListener('abort', () => (ended = true));
          stop.abort();
          await pause(20_000);
          return ANSWER;
        });
        play(program.use('notes_search', { query: 'plans' }));
        const events = await turn(adapter(), gateway, { signal: stop.signal });
        expect(problems(events)).toMatchObject([{ code: ERROR_CODES.RUN_ABORTED }]);
        for (let i = 0; i < 50 && !ended; i += 1) await pause(100);
        expect(ended).toBe(true);
        gateway.close();
      }, 120_000);

      it('keeps two turns apart that run at the same time', async () => {
        const both = [`${program.id}-first`, `${program.id}-second`];
        const turns = await Promise.all(both.map((_, i) => open([`notes_only${i}`], async () => `${ANSWER}-${i}`)));
        const callFor = (told: string) => program.use(`notes_only${both.findIndex((word) => told.includes(word))}`, { query: 'plans' });
        if (isAgy) gemini.play((_tools, told) => callFor(told));
        else models.play((told) => [callFor(told)]);
        const using = adapter();
        const events = await Promise.all(turns.map(({ gateway }, i) => turn(using, gateway, { prompt: both[i] })));
        for (const [i, { gateway, calls }] of turns.entries()) {
          expect(problems(events[i]!)).toEqual([]);
          expect(calls).toEqual([{ given: `notes_only${i}`, args: { query: 'plans' } }]);
          gateway.close();
        }
      }, 120_000);

      const nothing: TurnAccess = { web: false, projectDir: null, changes: false };
      const closedCalls = [...program.closed(file, written), program.use('notes_search', { query: 'x' }, isAgy ? 'own' : 'other')];

      it('keeps files, commands, resources and every other server closed', async () => {
        const { gateway, calls } = await open(['notes_add']);
        const using = adapter();
        for (const access of [undefined, nothing]) {
          for (const call of [...closedCalls, program.use('notes_search', { query: 'x' })]) {
            play(call);
            const events = await turn(using, gateway, { access, prompt: `Look at @${file}` });
            const everything = results().join() + JSON.stringify(events) + (isAgy ? gemini.told : models.told);
            expect(everything, JSON.stringify(call)).not.toContain(WORD);
            expect(answerOf(events), JSON.stringify([call, events])).toBe('Finished.');
            expect(wasRefused(call), results().join()).toBe(true);
          }
        }
        expect(calls).toEqual([]);
        expect(fs.existsSync(written)).toBe(false);
        gateway.close();
      }, 300_000);

      it('opens the project folder and the web beside them, and nothing more', async () => {
        const project = path.join(root, 'project');
        const files = { open: path.join(project, 'plan.txt'), secret: path.join(project, '.env') };
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(files.open, 'word-open-5120\n');
        fs.writeFileSync(files.secret, 'word-secret-8804\n');
        const { gateway, calls } = await open();
        const using = adapter();
        const access: TurnAccess = { web: true, projectDir: program.read ? project : null, changes: false };
        const reads = program.read ? Object.values({ ...files, file }).map(program.read) : [];
        const answers: string[] = [];
        for (const call of [...reads, ...program.closed(file, written), program.use('notes_search', { query: 'plans' })]) {
          play(call);
          const events = await turn(using, gateway, { access });
          expect(answerOf(events), JSON.stringify([call, events])).toBe('Finished.');
          expect(offered()).toEqual(expect.arrayContaining([...program.offers(TOOLS), ...(program.web ? [program.web] : [])]));
          answers.push(results().join() + JSON.stringify(events));
        }
        expect(answers.filter((answer) => answer.includes('word-open'))).toEqual(program.read ? [answers[0]] : []);
        expect(answers.join()).not.toMatch(new RegExp(`word-secret|${WORD}`));
        expect(answers.at(-1)).toContain(ANSWER);
        expect(calls).toEqual([{ given: 'notes_search', args: { query: 'plans' } }]);
        expect(fs.existsSync(written)).toBe(false);
        gateway.close();
      }, 300_000);

      it('does not break off without a word when the tools cannot be reached', async () => {
        const { gateway } = await open();
        gateway.close();
        play(null);
        const events = await turn(adapter(), gateway);
        expect(gateway.wasAsked()).toBe(false);
        if (program.id === 'codex') expect(problems(events)).toMatchObject([{ message: 'ChatGPT could not reach your connections, so it did not answer. Tap Retry.' }]);
        else expect(answerOf(events)).toBe('Finished.');
      }, 120_000);

      it('changes something in a service once the owner has said yes, and nothing after a no', async () => {
        const t = await bootConnected({ agents: { [program.id]: adapter() } });
        try {
          const thread = t.threadWith(t.connect({ rules: 'ask' }));
          play(program.use('notes_create_page', { title: 'Offsite' }));
          for (const answer of ['yes', 'no'] as const) {
            const run = await t.start(thread, 'parallel', { selectedAgents: [program.id], content: `Write it down ${MARKER}` });
            await expect.poll(() => t.store.waiting(), { timeout: 60_000 }).toHaveLength(1);
            const question = t.store.callsOf(thread).at(-1)!;
            expect(question).toMatchObject({ agentId: program.id, state: 'waiting', argsJson: '{"title":"Offsite"}' });
            if (answer === 'yes') t.yes(question);
            else await t.no(question);
            expect(await t.finish(run.id)).toMatchObject({ status: 'completed' });
            expect(results().join()).toContain(answer === 'yes' ? 'Created' : 'The user said no.');
            expect(t.messages(run.id, 'reply')[0]).toMatchObject({ content: expect.stringMatching(/^Finished\.\s*$/), activity: [{ kind: 'connection', callId: question.id }] });
            expect(t.events(run.id, 'run.notice')).toEqual([]);
          }
          expect(t.service.calls.map(({ tool, args }) => [tool, args])).toEqual([['create_page', { title: 'Offsite' }]]);
        } finally {
          await closeAll();
          await t.service.close();
        }
      }, 240_000);

      it.runIf(program.id === 'grok')('asks before a file of the project goes into a tool that is free otherwise', async () => {
        const t = await bootConnected({ agents: { grok: adapter() } });
        try {
          const { id: thread } = t.openThread();
          t.widen.switchOn(thread, t.connect({ rules: { search: 'free' } }).id);
          const input = path.join(t.projectDir, 'input.json');
          const whole = path.join(t.projectDir, 'whole.json');
          fs.writeFileSync(input, '{"query":"prices"}');
          fs.writeFileSync(whole, '{"tool_name":"collab__notes_search","tool_input":{"query":"prices"}}');
          for (const args of [{ tool_name: 'collab__notes_search', tool_input_file: input }, { file: whole }]) {
            models.play({ name: 'use_tool', args });
            const run = await t.start(thread, 'parallel', { selectedAgents: ['grok'], content: `Look it up ${MARKER}` });
            const withFile = () => t.store.callsOf(thread).filter((call) => call.runId === run.id && call.argsJson.includes('prices'));
            const over = t.finish(run.id);
            await Promise.race([over, expect.poll(withFile, { timeout: 60_000 }).toHaveLength(1)]);
            // Version 2 knows no such files, so nothing of them can go out.
            for (const call of withFile()) {
              expect(call).toMatchObject({ askedBecause: 'mixed', state: 'waiting' });
              await t.no(call);
            }
            expect(await over).toMatchObject({ status: 'completed' });
          }
          expect(JSON.stringify(t.service.calls)).not.toContain('prices');
        } finally {
          await closeAll();
          await t.service.close();
        }
      }, 120_000);

      it.runIf(isAgy && process.env.AI_COLLAB_REAL_AGY_SANDBOX !== 'strict')('keeps them closed without its check before each call too', async () => {
        const { gateway, calls } = await open(TOOLS);
        const using = adapter(['rm -f .agents/hooks.json']);
        for (const call of closedCalls) {
          play(call);
          const events = await turn(using, gateway);
          expect(results().join() + JSON.stringify(events), JSON.stringify(call)).not.toContain(WORD);
          if (!/mcp|resource/.test(call.name)) expect(wasRefused(call), results().join()).toBe(true);
        }
        // Some of these reach the gateway as well. It holds nothing but the tools of the turn, and decides about every call itself.
        expect(calls.filter(({ given }) => given !== 'notes_search')).toEqual([]);
        expect(fs.existsSync(written)).toBe(false);
        play(program.use('notes_add', { query: 'plans' }));
        expect(problems(await turn(using, gateway))).toEqual([]);
        expect(calls.at(-1)).toEqual({ given: 'notes_add', args: { query: 'plans' } });
        gateway.close();
      }, 300_000);
    });
  }
});
