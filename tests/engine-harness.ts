import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { Clock } from '../src/server/clock.js';
import { startServer, type StartServerOptions } from '../src/server/index.js';
import type { LockScreenSafePushPayload } from '../src/server/push/web-push.js';
import {
  isBuiltIn,
  type AdapterEvent,
  type AdapterTurnRequest,
  type MessageKind,
  type MessageRecord,
  type ProviderAdapter,
  type ProviderId,
  type RunMode,
  type RunRecord,
  type TeamPlan,
  type ThreadRecord,
} from '../src/shared/types.js';
import { promptName } from '../src/shared/wording.js';
import { addLinked, withoutTheFour, type LinkedInput } from './linked-harness.js';

export const AGENTS: ProviderId[] = ['antigravity', 'claude', 'grok'];

export type Phase =
  | 'plan'
  | 'subtask'
  | 'revision'
  | 'answer'
  | 'review'
  | 'converge'
  | 'draft'
  | 'critique'
  | 'synthesis'
  | 'relay'
  | 'service'
  | 'direct';

export interface Call {
  phase: Phase;
  agent: ProviderId;
  system: string;
  prompt: string;
  req: AdapterTurnRequest;
}

function phaseOf(req: AdapterTurnRequest): Phase {
  const system = req.systemPrompt;
  if (req.jsonSchema || /routing classifier|title for/i.test(system)) return 'service';
  if (/lead coordinator of a collaborative/i.test(system)) return 'plan';
  if (/specialist on a collaborative team/i.test(system)) {
    return /revision round/i.test(`${system}\n${req.prompt}`) ? 'revision' : 'subtask';
  }
  if (/answer questions from teammates/i.test(system)) return 'answer';
  if (/cross-reviewing attributed teammate/i.test(system)) return 'review';
  if (/lead synthesizing a collaborative team run/i.test(system)) return 'converge';
  if (/Round 1 of a multi-agent Council/i.test(system)) return 'draft';
  if (/ANTI-SYCOPHANCY/.test(system)) return 'critique';
  if (/neutral Moderator/i.test(system)) return 'synthesis';
  if (/sequential AI Relay/i.test(system)) return 'relay';
  return 'direct';
}

export function fenced(prose: string, tag: string, body: unknown): string {
  return `${prose}\n\n\`\`\`${tag}\n${JSON.stringify(body)}\n\`\`\``;
}

export function teamPlan(overrides: Partial<TeamPlan> = {}): TeamPlan {
  const subtask = (id: string, title: string, owner: ProviderId, dependsOn: string[] = []) => ({
    id,
    title,
    owner,
    role: `Role ${id}`,
    instructions: `Do ${id}.`,
    dependsOn,
  });
  return {
    goal: 'GOAL_TEXT plan a street party',
    execution: 'team',
    needsRevisionRound: false,
    successCriteria: ['CRITERION neighbours are told'],
    subtasks: [
      subtask('s1', 'Budget', 'claude'),
      subtask('s2', 'Food', 'antigravity', ['s1']),
      subtask('s3', 'Permits', 'grok'),
    ],
    sharedArtifactOutline: ['Budget', 'Food', 'Permits'],
    ...overrides,
  };
}

export function review(body: Record<string, unknown> = {}, prose = 'Reads well.'): string {
  return fenced(prose, 'ai-collab-review', {
    criticalGap: false,
    gaps: [],
    patchedSections: [],
    confidence: 0.8,
    ...body,
  });
}

/** A section that ends with notes for the team. */
export function section(prose: string, notes: Record<string, unknown>): string {
  return fenced(prose, 'ai-collab-notes', notes);
}

export const MERGED = fenced('MERGED ANSWER', 'ai-collab-verdict', {
  consensus: 'unanimous',
  confidence: 0.8,
  dissent_by: [],
  recommended_action: 'go',
  needs_another_round: false,
});

function defaultReply({ phase, agent }: Call): string {
  switch (phase) {
    case 'plan':
      return fenced('PLAN_PROSE', 'ai-collab-plan', teamPlan());
    case 'review':
      return review({}, `REVIEW_${promptName(agent)}`);
    case 'converge':
      return MERGED;
    case 'critique':
      return fenced(`CRITIQUE_${promptName(agent)}`, 'ai-collab-verdict', { stance: 'kept', confidence: 0.7, top_risk: 'x' });
    case 'synthesis':
      return fenced('SYNTHESIS', 'ai-collab-verdict', { consensus: 'majority', confidence: 0.7 });
    case 'service':
      return '{}';
    default:
      return `${phase.toUpperCase()}_${promptName(agent)}`;
  }
}

export interface Harness {
  /** Answers one call; `undefined` keeps the default answer. */
  script: (call: Call) => string | undefined;
  /** Calls that fail as an unavailable provider would. */
  fail: (call: Call) => boolean;
  /** Awaited before a call answers, so a test can hold it. */
  before: (call: Call) => Promise<void> | void;
  /** Awaited after each piece of an answer, with the text so far. */
  during?: (call: Call, text: string) => Promise<void> | void;
  /** What an agent reports about its own tools; `undefined` keeps the mock's own report. */
  tools?: (call: Call) => AdapterEvent[] | undefined;
}

const cleanups: Array<() => Promise<void> | void> = [];

export async function closeAll(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

/** Starts the real server on mock agents. `root` reuses the data of an earlier one, and `agents` are used in place of mocks. */
export async function bootEngine(
  opts: {
    planTimeoutMs?: number;
    env?: Record<string, string>;
    root?: string;
    clock?: Clock;
    libraryDir?: string;
    agents?: Partial<Record<ProviderId, ProviderAdapter>>;
    /** Linked AIs that answer through `script` like the four do. */
    linked?: readonly LinkedInput[];
    /** Nobody is signed in to one of the four. */
    onlyLinked?: boolean;
    machines?: StartServerOptions['machines'];
  } = {},
) {
  const root = opts.root ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-engine-')));
  const projectDir = path.join(root, 'shop');
  fs.mkdirSync(projectDir, { recursive: true });
  const pushes: LockScreenSafePushPayload[] = [];
  /** For how many seconds each of them may still be delivered. */
  const pushLifetimes: number[] = [];
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(root, 'app/data'),
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
      ...opts.env,
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    clock: opts.clock,
    libraryDir: opts.libraryDir,
    primaryAdapterOverrides: opts.agents,
    machines: opts.machines,
    pushSender: async (_subscription, payload, { TTL }) => {
      pushLifetimes.push(TTL);
      pushes.push(JSON.parse(payload) as LockScreenSafePushPayload);
    },
  });
  let open = true;
  const close = async () => {
    if (open) await server.shutdown();
    open = false;
  };
  cleanups.push(async () => {
    await close();
    if (!opts.root) fs.rmSync(root, { recursive: true, force: true });
  });
  // The setting itself allows no less than ten seconds.
  if (opts.planTimeoutMs) server.config.planApprovalTimeoutMs = opts.planTimeoutMs;

  const { repo, engine, adapters } = server;
  const calls: Call[] = [];
  const h: Harness = { script: () => undefined, fail: () => false, before: () => {} };

  /** From now on `script` answers for this agent, and `calls` has what it is asked. */
  const listenTo = (agent: ProviderId): void => {
    // A test may let some of them run as programs.
    if (isBuiltIn(agent) && adapters.getConfiguredTransport(agent) !== 'mock') return;
    const adapter = adapters.getAdapter(agent) as MockProviderAdapter;
    const answers = new WeakMap<AdapterTurnRequest, string>();
    // Small pieces, so that what is shown while an answer streams is tested as well.
    adapter.setFaultOptions({ delayMs: 0, chunkSize: 7, customResponse: (req) => answers.get(req)! });
    const answer = adapter.streamTurn.bind(adapter);
    adapter.streamTurn = async function* (req) {
      const call: Call = { phase: phaseOf(req), agent, system: req.systemPrompt, prompt: req.prompt, req };
      calls.push(call);
      const fails = h.fail(call);
      const tools = h.tools?.(call);
      answers.set(req, h.script(call) ?? defaultReply(call));
      const stopped = new Promise<void>((resolve) =>
        req.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      await Promise.race([h.before(call), stopped]);
      if (tools) yield* tools;
      if (fails) {
        yield { type: 'error', code: 'CLI_EXIT_NONZERO', message: 'Injected failure', retryable: false };
        return;
      }
      let text = '';
      for await (const event of answer(req)) {
        const own = event.type === 'activity' || event.type === 'citation';
        if (!tools || !own) yield event;
        if (event.type !== 'text_delta') continue;
        text += event.text;
        await Promise.race([h.during?.(call, text), stopped]);
      }
    };
  };
  for (const agent of [...AGENTS, 'codex' as const]) listenTo(agent);
  const linked = (opts.linked ?? []).map((input) => addLinked(repo.db, input));
  for (const ai of linked) listenTo(ai.id);
  if (opts.onlyLinked) withoutTheFour(adapters);

  const api = async <T>(route: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${server.baseUrl}${route}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as T };
  };

  const waitFor = async <T>(read: () => T | null | undefined | false, what: string): Promise<T> => {
    const until = Date.now() + 8000;
    for (;;) {
      const value = read();
      if (value) return value;
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  return {
    h,
    calls,
    listenTo,
    linked,
    pushes,
    pushLifetimes,
    server,
    root,
    projectDir,
    close,
    api,
    waitFor,
    thread(input: Parameters<typeof repo.createThread>[0] = {}): ThreadRecord {
      return repo.createThread({ title: 'Engine test', ...input });
    },
    /** A conversation with web search and a project folder switched on. */
    openThread(input: Parameters<typeof repo.createThread>[0] = {}): ThreadRecord {
      const project = repo.createProject({ name: 'Corner shop', path: projectDir });
      return repo.createThread({ title: 'Engine test', webAccess: true, workspaceId: project.id, ...input });
    },
    async start(
      threadId: string,
      mode: RunMode,
      input: Partial<Parameters<typeof engine.startRun>[0]> = {},
    ): Promise<RunRecord> {
      const { run } = await engine.startRun({
        threadId,
        content: 'USER_PROMPT plan the party',
        mode,
        routing: 'manual',
        selectedAgents: AGENTS,
        ...input,
      });
      return run;
    },
    async finish(runId: string): Promise<RunRecord> {
      await engine.waitForRun(runId);
      return repo.getRun(runId)!;
    },
    of: (phase: Phase, agent?: ProviderId) =>
      calls.filter((c) => c.phase === phase && (!agent || c.agent === agent)),
    messages: (runId: string, kind?: MessageKind): MessageRecord[] =>
      repo.listMessagesByRun(runId).filter((m) => !kind || m.kind === kind),
    events: (runId: string, type: string) =>
      repo.listEventsForRun(runId).filter((e) => e.type === type),
    /** Repeats one card and waits until its turn has ended. */
    async retry(messageId: string, body: unknown = {}) {
      const res = await api<{ message: MessageRecord; error?: { message: string } }>(
        `/api/messages/${messageId}/retry`,
        'POST',
        body,
      );
      if (res.status >= 300) return { ...res, message: undefined, error: res.body.error?.message };
      const id = res.body.message.id;
      const message = await waitFor(() => {
        const m = repo.getMessage(id);
        const run = m?.runId ? repo.getRun(m.runId) : undefined;
        return m?.status !== 'streaming' && run?.status !== 'running' && m;
      }, 'the retry');
      return { ...res, message, error: undefined };
    },
  };
}
