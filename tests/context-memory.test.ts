import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  MessageRecord,
  ProviderId,
  RunRecord,
  ThreadRecord,
} from '../src/shared/types.js';
import { PROVIDER_IDS } from '../src/shared/types.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import {
  PREFERRED_NOTE,
  THREAD_SUMMARY_MAX_CHARS,
  assembleThreadContext,
  buildCarryoverTurns,
} from '../src/server/orchestrator/context-budget.js';

const DEFAULT_BUDGET = 24_000;

// =============================================================================
// Fixtures
// =============================================================================

/** Ten functions of about 500 characters each. */
const FUNCTIONS = Array.from({ length: 10 }, (_, i) => {
  const n = i + 1;
  const lines = Array.from({ length: 9 }, (_l, l) => `  total += step${n}_${l}(input, ${n * 10 + l}); // stage ${l} of fn_${n}`);
  return `function fn_${n}(input) {\n  let total = 0;\n${lines.join('\n')}\n  return total;\n}`;
});
const FUNCTION_REPLY = FUNCTIONS.join('\n\n');
const FN_7 = FUNCTIONS[6]!;

const THREAD = {
  id: 'thread-1',
  briefMd: '',
  profileId: null,
  useUserProfile: false,
} as unknown as ThreadRecord;

type TurnInput = {
  prompt?: string;
  replies: Array<{ agentId?: ProviderId; content: string; kind?: MessageRecord['kind']; starred?: boolean }>;
  mode?: RunRecord['mode'];
};

function history(turns: TurnInput[]): { runs: RunRecord[]; messages: MessageRecord[] } {
  const runs: RunRecord[] = [];
  const messages: MessageRecord[] = [];
  turns.forEach((turn, i) => {
    const runId = `run-${i}`;
    runs.push({
      id: runId,
      threadId: THREAD.id,
      triggerMsgId: `${runId}-prompt`,
      mode: turn.mode ?? 'parallel',
      status: 'completed',
      startedAt: 1000 + i,
      artifactMd: null,
    } as unknown as RunRecord);
    const add = (id: string, fields: Partial<MessageRecord>) =>
      messages.push({
        id,
        threadId: THREAD.id,
        runId,
        status: 'completed',
        starred: false,
        stepRoleLabel: null,
        createdAt: 1000 + i,
        ...fields,
      } as MessageRecord);
    add(`${runId}-prompt`, {
      role: 'user',
      kind: 'prompt',
      agentId: null,
      content: turn.prompt ?? `Question ${i}`,
    });
    turn.replies.forEach((reply, r) =>
      add(`${runId}-reply-${r}`, {
        role: 'assistant',
        kind: reply.kind ?? 'reply',
        agentId: reply.agentId ?? 'claude',
        content: reply.content,
        starred: reply.starred ?? false,
      }),
    );
  });
  return { runs, messages };
}

function assemble(turns: TurnInput[], budgetTokens = DEFAULT_BUDGET, currentPrompt = 'fix the bug in fn_7') {
  return assembleThreadContext({ thread: THREAD, ...history(turns), currentPrompt, budgetTokens });
}

const filler = (label: string, chars: number) => `${label}-BEGIN ${'lorem ipsum '.repeat(Math.ceil(chars / 12)).slice(0, chars)} ${label}-END`;

// =============================================================================
// Context assembly
// =============================================================================

describe('carrying recent turns', () => {
  it('carries a 5,000-character reply whole into the next turn', () => {
    expect(FUNCTION_REPLY.length).toBeGreaterThan(5000);
    const { prompt } = assemble([{ prompt: 'Write ten functions', replies: [{ content: FUNCTION_REPLY }] }]);
    expect(prompt).toContain(FN_7);
    expect(prompt).toContain(FUNCTION_REPLY);
    expect(prompt).not.toContain('truncated');
  });

  it('keeps that reply whole behind a long history of older turns', () => {
    const older = Array.from({ length: 40 }, (_, i) => ({ replies: [{ content: filler(`OLD${i}`, 6000) }] }));
    const { prompt, estimatedTokens, needsCompaction } = assemble([
      ...older,
      { prompt: 'Write ten functions', replies: [{ content: FUNCTION_REPLY }] },
      { prompt: 'Thanks', replies: [{ content: 'You are welcome.' }] },
    ]);
    expect(prompt).toContain(FN_7);
    expect(estimatedTokens).toBeLessThanOrEqual(DEFAULT_BUDGET);
    expect(needsCompaction).toBe(true);
  });

  it('keeps that reply whole with a budget only just large enough', () => {
    const { prompt, estimatedTokens } = assemble(
      [
        { replies: [{ content: filler('OLDER', 9000) }] },
        { prompt: 'Write ten functions', replies: [{ content: FUNCTION_REPLY }] },
      ],
      1700,
    );
    expect(prompt).toContain(FUNCTION_REPLY);
    expect(estimatedTokens).toBeLessThanOrEqual(1700);
  });

  it('carries long pasted prompts, council syntheses, team answers, and relay results whole', () => {
    const paste = filler('PASTE', 9000);
    const council = filler('COUNCIL', 9000);
    const team = filler('TEAM', 9000);
    const relay = filler('RELAY', 9000);
    const { prompt } = assemble([
      { prompt: paste, replies: [{ content: 'Noted.' }] },
      { mode: 'council', replies: [{ content: 'draft' }, { kind: 'synthesis', content: council }] },
      { mode: 'collaborate', replies: [{ kind: 'team_converge', content: team }] },
      { mode: 'relay', replies: [{ kind: 'relay_step', content: relay }] },
    ]);
    for (const text of [paste, council, team, relay]) expect(prompt).toContain(text);
  });

  it('shortens the oldest turns first and keeps the newest whole', () => {
    const turns = Array.from({ length: 5 }, (_, i) => filler(`TURN${i}`, 12_000));
    const { prompt, estimatedTokens } = assemble(
      turns.map((content) => ({ replies: [{ content }] })),
      8000,
    );
    expect(estimatedTokens).toBeLessThanOrEqual(8000);
    expect(prompt).toContain(turns[4]);
    expect(prompt).toContain(turns[3]);
    expect(prompt).not.toContain(turns[0]);
    // The turn that no longer fits keeps its start and its end.
    expect(prompt).toContain('TURN2-BEGIN');
    expect(prompt).toContain('TURN2-END');
    expect(prompt).toMatch(/\[\.\.\.truncated \d+ chars\.\.\.\]/);
  });

  it('shortens an oversized newest turn and still leaves room for the turns before it', () => {
    const { prompt, estimatedTokens } = assemble(
      [
        { prompt: 'Name the project Heron', replies: [{ content: 'Heron it is.' }] },
        { prompt: 'Summarise this', replies: [{ content: filler('HUGE', 150_000) }] },
      ],
      6000,
    );
    expect(estimatedTokens).toBeLessThanOrEqual(6000);
    expect(prompt).toContain('Name the project Heron');
    expect(prompt).toContain('Heron it is.');
    expect(prompt).toContain('Summarise this');
    expect(prompt).toContain('HUGE-BEGIN');
    expect(prompt).toContain('HUGE-END');
    expect(prompt.length).toBeGreaterThan(20_000);
  });

  it('shortens only the long part of a turn', () => {
    const question = filler('QUESTION', 3000);
    const { prompt } = assemble([{ prompt: question, replies: [{ content: filler('ANSWER', 60_000) }] }], 6000);
    expect(prompt).toContain(question);
    expect(prompt).toContain('ANSWER-END');
  });
});

describe('side-by-side answers', () => {
  const answers = (chars: number) =>
    PROVIDER_IDS.map((agentId) => ({ agentId, content: filler(agentId.toUpperCase(), chars) }));

  it('carries them whole while nothing else needs the room', () => {
    const replies = answers(5000);
    const { prompt } = assemble([{ replies }]);
    for (const reply of replies) expect(prompt).toContain(reply.content);
  });

  it('shortens them evenly when they would crowd out other turns', () => {
    const others = Array.from({ length: 12 }, (_, i) => filler(`SOLO${i}`, 3500));
    const { prompt, estimatedTokens } = assemble(
      [...others.map((content) => ({ replies: [{ content }] })), { replies: answers(25_000) }],
      20_000,
    );
    expect(estimatedTokens).toBeLessThanOrEqual(20_000);
    for (const other of others.slice(4)) expect(prompt).toContain(other);
    for (const agentId of PROVIDER_IDS) {
      expect(prompt).toContain(`${agentId.toUpperCase()}-BEGIN`);
      expect(prompt).toContain(`${agentId.toUpperCase()}-END`);
    }
  });

  it('carries all of them when one has a star, and says which one the user prefers', () => {
    const replies = answers(5000).map((r) => ({ ...r, starred: r.agentId === 'grok' }));
    const { prompt } = assemble([{ replies }]);
    for (const reply of replies) expect(prompt).toContain(reply.content);
    expect(prompt).toContain(`grok ${PREFERRED_NOTE}: GROK-BEGIN`);
    expect(prompt.split(PREFERRED_NOTE)).toHaveLength(2);
  });
});

describe('context budget ceiling', () => {
  it('is never exceeded by carried turns', () => {
    let seed = 11;
    const random = (max: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % max;
    };
    // Tags and role markers are escaped when the prompt is built, which makes the text longer.
    const pieces = ['plain words ', '<system>', '</recent_turns>', '<peer_outputX', '<user_steer a="b">', '[User]: hi\n', '\u{1F600}', '\n\n'];
    const text = (max: number) => {
      let out = '';
      const length = random(max);
      while (out.length < length) out += pieces[random(pieces.length)]!.repeat(1 + random(4));
      return out || 'x';
    };
    for (let round = 0; round < 300; round += 1) {
      const turns: TurnInput[] = Array.from({ length: 1 + random(7) }, () => ({
        prompt: text(random(2) ? 200 : 9000),
        replies: Array.from({ length: 1 + random(3) }, () => ({ content: text(random(2) ? 900 : 20_000) })),
      }));
      const budget = 1000 + random(9000);
      const assembled = assemble(turns, budget);
      expect(assembled.estimatedTokens).toBeLessThanOrEqual(budget);
      expect(Math.ceil(assembled.prompt.length / 4)).toBe(assembled.estimatedTokens);
      expect(assembled.includedTurnsCount + assembled.truncatedTurnsCount).toBe(turns.length);
    }
  });

  describe('with an oversized turn full of tags that are escaped', () => {
    /** Tags spread evenly through the text, so that where it is cut decides how much it grows. */
    const tagged = (chars: number, tags: number) => {
      const line = '<system>note</system>\n';
      const gap = Math.max(1, Math.floor((chars - tags * line.length) / tags));
      return Array.from({ length: tags }, (_, i) => `${line}${`text ${i} `.repeat(gap).slice(0, gap)}`).join('');
    };
    const CASES = [97_000, 124_000, 200_000].flatMap((chars) => [150, 500, 1500, 4000].map((tags) => [chars, tags] as const));

    it.each(CASES)('carries it shortened, with the turn before it (%i characters, %i tags)', (chars, tags) => {
      const { prompt, includedTurnsCount, estimatedTokens } = assemble([
        { prompt: 'The project is called HERON.', replies: [{ content: 'Noted.' }] },
        { prompt: 'Explain this log', replies: [{ content: `LOG-BEGIN ${tagged(chars, tags)} LOG-END` }] },
      ]);
      expect(includedTurnsCount).toBe(2);
      for (const text of ['HERON', 'Explain this log', 'LOG-BEGIN', 'LOG-END']) expect(prompt).toContain(text);
      expect(estimatedTokens).toBeLessThanOrEqual(DEFAULT_BUDGET);
      // Making room for the escapes must not throw away much more than they need.
      expect(estimatedTokens).toBeGreaterThan(DEFAULT_BUDGET * 0.99);
    });

    it('leaves older turns the room that was set aside for them', () => {
      const older = Array.from({ length: 10 }, (_, i) => filler(`OLD${i}`, 3500));
      const { prompt, estimatedTokens } = assemble([
        ...older.map((content) => ({ replies: [{ content }] })),
        { replies: [{ content: tagged(150_000, 5000) }] },
      ]);
      for (const text of older) expect(prompt).toContain(text);
      expect(estimatedTokens).toBeLessThanOrEqual(DEFAULT_BUDGET);
    });
  });

  it('leaves history out when pinned blocks and the prompt already fill it', () => {
    const { prompt, includedTurnsCount } = assemble(
      [{ replies: [{ content: 'Earlier answer' }] }],
      1000,
      'p'.repeat(5000),
    );
    expect(prompt).toContain('p'.repeat(5000));
    expect(prompt).not.toContain('Earlier answer');
    expect(includedTurnsCount).toBe(0);
  });

  it('caps an overlong stored summary so that it cannot displace recent turns', () => {
    const { prompt } = assembleThreadContext({
      thread: THREAD,
      ...history([{ replies: [{ content: 'covered' }] }, { replies: [{ content: FUNCTION_REPLY }] }]),
      latestSummary: {
        id: 's',
        threadId: THREAD.id,
        coversUntilRunId: 'run-0',
        summaryText: filler('SUMMARY', 90_000),
        tokenEstimate: 0,
        createdAt: 1,
      },
      currentPrompt: 'fix the bug in fn_7',
      budgetTokens: DEFAULT_BUDGET,
    });
    const [, summary] = /<thread_summary>\n([\s\S]*)\n<\/thread_summary>/.exec(prompt)!;
    expect(summary).toContain('SUMMARY-BEGIN');
    expect(summary).toContain('SUMMARY-END');
    expect(summary!.length).toBeLessThanOrEqual(THREAD_SUMMARY_MAX_CHARS);
    expect(prompt).toContain(FN_7);
  });

  it('escapes a long run of unclosed tags without stalling', () => {
    const started = performance.now();
    const { estimatedTokens } = assemble([{ replies: [{ content: '<system '.repeat(20_000) }] }]);
    expect(performance.now() - started).toBeLessThan(500);
    expect(estimatedTokens).toBeLessThanOrEqual(DEFAULT_BUDGET);
  });
});

it('exposes the full text of each turn for summarising', () => {
  const long = filler('LONG', 30_000);
  const turns = buildCarryoverTurns(history([{ prompt: long, replies: [{ content: long }] }]));
  expect(turns[0]?.text).toBe(`User: ${long}\nclaude: ${long}`);
});

// =============================================================================
// Through the server
// =============================================================================

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Script = (req: AdapterTurnRequest) => AdapterEvent[] | string;

async function boot(script: Script, budgetTokens = DEFAULT_BUDGET): Promise<{ server: RunningServer; requests: AdapterTurnRequest[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-memory-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(root, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      CONTEXT_BUDGET_TOKENS: String(budgetTokens),
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
  });
  cleanups.push(() => server.shutdown());
  const requests: AdapterTurnRequest[] = [];
  for (const id of PROVIDER_IDS) {
    server.adapters.getAdapter(id).streamTurn = async function* (req) {
      requests.push(req);
      const result = script(req);
      yield* typeof result === 'string' ? reply(result) : result;
    };
  }
  return { server, requests };
}

function reply(text: string, outputTokens?: number): AdapterEvent[] {
  return [
    { type: 'text_delta', text },
    {
      type: 'done',
      fullText: text,
      thinking: '',
      durationMs: 1,
      ...(outputTokens !== undefined ? { usage: { outputTokens } } : {}),
    },
  ];
}

async function post<T>(server: RunningServer, route: string, body: unknown): Promise<T> {
  const res = await fetch(`${server.baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBeLessThan(300);
  return (await res.json()) as T;
}

async function newThread(server: RunningServer, title = 'Memory'): Promise<string> {
  return (await post<{ thread: ThreadRecord }>(server, '/api/threads', { title })).thread.id;
}

async function ask(server: RunningServer, threadId: string, content: string, extra: Record<string, unknown> = {}): Promise<RunRecord> {
  const { run } = await post<{ run: RunRecord }>(server, `/api/threads/${threadId}/runs`, {
    content,
    mode: 'parallel',
    selectedAgents: ['claude'],
    ...extra,
  });
  await server.engine.waitForRun(run.id);
  await server.engine.waitForIdle();
  return server.repo.getRun(run.id)!;
}

const isSummary = (req: AdapterTurnRequest) => req.systemPrompt.includes('Summarize the prior conversation');
const isTitle = (req: AdapterTurnRequest) => req.systemPrompt.includes('title for this conversation');

describe('memory across real turns', () => {
  it('shows the model all of fn_7 when asked to fix it', async () => {
    const { server, requests } = await boot((req) =>
      req.prompt.includes('Write ten functions') && !req.prompt.includes('fn_7') ? FUNCTION_REPLY : 'Fixed.',
    );
    const threadId = await newThread(server);
    await ask(server, threadId, 'Write ten functions');
    await ask(server, threadId, 'fix the bug in the seventh function, fn_7');
    expect(requests.at(-1)!.prompt).toContain(FN_7);
  });
});

describe('rolling summary', () => {
  const GOOD = '## Facts\n- Heron\n## Decisions\n- Use WAL\n## Open Loops\n- None';
  /** Each answer hides a marker where head-and-tail trimming would remove it. */
  const answer = (n: number) => `${'a'.repeat(2600)} MIDDLE_${n} ${'b'.repeat(1200)}`;

  async function longThread(summary: (attempt: number) => AdapterEvent[] | string, turns: number, budget = 4000) {
    let attempt = 0;
    let turn = 0;
    const booted = await boot((req) => {
      if (isSummary(req)) return summary((attempt += 1));
      turn += 1;
      return answer(turn);
    }, budget);
    const threadId = await newThread(booted.server);
    for (let i = 1; i <= turns; i += 1) await ask(booted.server, threadId, `Question ${i}`);
    return { ...booted, threadId };
  }

  it('is written from the full text of the turns it covers', async () => {
    const { server, requests, threadId } = await longThread(() => GOOD, 5);
    const summary = server.repo.getLatestThreadSummary(threadId);
    expect(summary?.summaryText).toBe(GOOD);
    const first = requests.find(isSummary)!;
    expect(first.prompt).toContain(answer(1));
    expect(first.prompt).not.toContain('truncated');
  });

  it('leaves the recent turns that fit in half of the budget verbatim', async () => {
    const { server, requests, threadId } = await longThread(() => GOOD, 8, 8000);
    const covered = server.repo.getLatestThreadSummary(threadId)!.coversUntilRunId;
    const runIds = server.repo.listRuns(threadId, 50).map((r) => r.id).reverse();
    const kept = runIds.length - 1 - runIds.indexOf(covered!);
    expect(kept).toBeGreaterThanOrEqual(3);
    const before = requests.length;
    await ask(server, threadId, 'What next?');
    const { prompt } = requests[before]!;
    expect(prompt).toContain('## Decisions');
    for (let n = 8; n > 8 - kept; n -= 1) expect(prompt).toContain(`MIDDLE_${n}`);
  });

  const FAILURES: Array<[string, AdapterEvent[]]> = [
    [
      'the provider fails part way',
      [
        { type: 'text_delta', text: '## Facts\n- The us' },
        { type: 'error', code: 'INTERNAL_ERROR', message: 'exited 1', retryable: false },
      ],
    ],
    ['the stream ends without finishing', [{ type: 'text_delta', text: '## Facts\n- The us' }]],
    [
      'an error is reported after the end of the reply',
      [...reply('## Facts\n- The us'), { type: 'error', code: 'INTERNAL_ERROR', message: 'exited 1', retryable: false }],
    ],
    ['the summary is blank', reply('  \n ')],
    [
      'an API reply stops at its output limit',
      [{ type: 'init', provider: 'claude', transport: 'api', model: 'test' }, ...reply('## Facts\n- The us', 1_000_000)],
    ],
  ];

  it.each(FAILURES)('is not saved when %s, and the turns stay available', async (_name, failure) => {
    const { server, requests, threadId } = await longThread((attempt) => (attempt === 1 ? failure : GOOD), 5);
    expect(requests.filter(isSummary)).toHaveLength(1);
    expect(server.repo.getLatestThreadSummary(threadId)).toBeUndefined();
    server.adapters.resetCircuit('claude');

    await ask(server, threadId, 'Question 6');
    const next = requests.filter((r) => !isSummary(r)).at(-1)!;
    expect(next.prompt).not.toContain('thread_summary');
    expect(next.prompt).toContain('MIDDLE_5');
    const retried = requests.filter(isSummary).at(-1)!;
    expect(retried.prompt).toContain(answer(1));
    expect(server.repo.getLatestThreadSummary(threadId)?.summaryText).toBe(GOOD);
  });

  it('is not saved when it was stopped, even if the provider still finishes', async () => {
    let running: Set<AbortController>;
    const { server, requests, threadId } = await longThread((attempt) => {
      if (attempt === 1) for (const controller of running) controller.abort();
      return GOOD;
    }, 0);
    running = (server.engine as unknown as { backgroundControllers: Set<AbortController> }).backgroundControllers;
    for (let i = 1; requests.filter(isSummary).length === 0; i += 1) await ask(server, threadId, `Question ${i}`);
    expect(server.repo.getLatestThreadSummary(threadId)).toBeUndefined();
    await ask(server, threadId, 'One more');
    expect(server.repo.getLatestThreadSummary(threadId)?.summaryText).toBe(GOOD);
  });

  it('keeps the previous summary when a later one fails', async () => {
    const broken: AdapterEvent[] = [
      { type: 'text_delta', text: 'Partial' },
      { type: 'error', code: 'INTERNAL_ERROR', message: 'exited 1', retryable: true },
    ];
    const { server, requests, threadId } = await longThread((attempt) => (attempt === 1 ? GOOD : broken), 8);
    expect(requests.filter(isSummary).length).toBeGreaterThan(1);
    expect(server.repo.getLatestThreadSummary(threadId)?.summaryText).toBe(GOOD);
  });

  /** Adds finished turns directly, as an existing long thread would have them. */
  async function seed(server: RunningServer, threadId: string, contents: string[]) {
    for (const content of contents) {
      const { run } = server.repo.createRun({
        threadId,
        mode: 'parallel',
        quality: 'fast',
        selectedAgents: ['claude'],
        status: 'completed',
      } as Parameters<typeof server.repo.createRun>[0]);
      server.repo.createMessage({
        threadId,
        runId: run.id,
        role: 'assistant',
        kind: 'reply',
        agentId: 'claude',
        status: 'completed',
        content,
      });
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
  }

  it('works through a long backlog over several runs without trimming any turn', async () => {
    const { server, requests } = await boot((req) => (isSummary(req) ? GOOD : 'ok'), 4000);
    const threadId = await newThread(server);
    const parts = Array.from({ length: 6 }, (_, i) => filler(`PART${i}`, 50_000));
    await seed(server, threadId, parts);

    await ask(server, threadId, 'first');
    await ask(server, threadId, 'second');
    const summaries = requests.filter(isSummary);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.prompt).toContain(parts[0]);
    expect(summaries[0]!.prompt).toContain(parts[1]);
    expect(summaries[0]!.prompt).not.toContain('PART2');
    expect(summaries[1]!.prompt).toContain('previous_summary');
    expect(summaries[1]!.prompt).not.toContain('PART1');
    expect(summaries[1]!.prompt).toContain(parts[2]);
    expect(summaries[1]!.prompt).toContain(parts[3]);
  });

  it('spreads one oversized turn over several requests and saves only the finished result', async () => {
    let attempt = 0;
    const { server, requests } = await boot((req) => {
      if (!isSummary(req)) return 'ok';
      attempt += 1;
      if (attempt === 2) return [{ type: 'text_delta', text: 'Partial' }];
      return `${GOOD}\n- request ${attempt}`;
    }, 4000);
    const threadId = await newThread(server);
    await seed(server, threadId, [`${'x'.repeat(119_000)} CENTRE ${'y'.repeat(60_000)} LAST_WORDS`, 'short']);

    await ask(server, threadId, 'first');
    expect(attempt).toBe(2);
    expect(server.repo.getLatestThreadSummary(threadId)).toBeUndefined();

    await ask(server, threadId, 'second');
    const [firstPart, secondPart] = requests.filter(isSummary).slice(2);
    expect(firstPart!.prompt).toContain('CENTRE');
    expect(secondPart!.prompt).toContain('LAST_WORDS');
    expect(secondPart!.prompt).toContain('- request 3');
    expect(server.repo.getLatestThreadSummary(threadId)?.summaryText).toContain('- request 4');
  });

  it('uses the fallback title when title generation is cut off', async () => {
    const { server } = await boot((req) =>
      isTitle(req)
        ? [
            { type: 'text_delta', text: 'Desig' },
            { type: 'error', code: 'INTERNAL_ERROR', message: 'exited 1', retryable: false },
          ]
        : 'Sure.',
    );
    const threadId = await newThread(server, 'New Conversation');
    await ask(server, threadId, 'Design a rate limiter for uploads');
    expect(server.repo.getThread(threadId)?.title).toBe('Design a rate limiter for uploads');
  });
});

describe('council verdicts', () => {
  it('are counted and hidden from the text when optional fields are null', async () => {
    const { server } = await boot((req) => {
      if (/neutral Moderator/i.test(req.systemPrompt)) {
        return 'Use WAL.\n\n```ai-collab-verdict\n{"consensus":"Unanimous","dissent_note":null,"decision_card":null}\n```';
      }
      if (/Cross-Critique/i.test(req.systemPrompt)) {
        return 'I keep my view.\n\n```ai-collab-verdict\n{"stance":"kept","refuted_by":null,"confidence":85}\n```';
      }
      return 'Draft.';
    });
    const run = await ask(server, await newThread(server), 'WAL or not?', {
      mode: 'council',
      selectedAgents: ['claude', 'grok'],
    });
    expect(run.status).toBe('completed');
    const messages = server.repo.listMessagesByRun(run.id);
    const critiques = messages.filter((m) => m.kind === 'critique');
    expect(critiques.map((m) => m.content)).toEqual(['I keep my view.', 'I keep my view.']);
    for (const m of critiques) expect(JSON.parse(m.parsedVerdictJson!)).toEqual({ stance: 'kept', confidence: 0.85 });
    const synthesis = messages.find((m) => m.kind === 'synthesis')!;
    expect(synthesis.content).toBe('Use WAL.');
    expect(JSON.parse(synthesis.parsedVerdictJson!)).toEqual({ consensus: 'unanimous' });
  });
});

it('hides the trailer of a critique that was retried on its own', async () => {
  let failures = 1;
  const { server } = await boot((req) => {
    if (!/Cross-Critique/i.test(req.systemPrompt)) return 'Draft.';
    if (req.provider === 'grok' && failures-- > 0) {
      return [{ type: 'error', code: 'INTERNAL_ERROR', message: 'exited 1', retryable: true }];
    }
    return 'My critique.\n\n```ai-collab-verdict\n{"stance":"kept"}\n```';
  });
  const run = await ask(server, await newThread(server), 'WAL or not?', {
    mode: 'council',
    selectedAgents: ['claude', 'grok'],
  });
  const failed = server.repo.listMessagesByRun(run.id).find((m) => m.kind === 'critique' && m.status === 'error')!;
  const { message } = await post<{ message: MessageRecord }>(server, `/api/messages/${failed.id}/retry`, {});
  await server.engine.waitForIdle();
  expect(server.repo.getMessage(message.id)).toMatchObject({ status: 'completed', content: 'My critique.' });
});

it('hides the trailer of a synthesis that was stopped while writing it', async () => {
  let writing: (() => void) | undefined;
  const wroteTrailer = new Promise<void>((resolve) => (writing = resolve));
  const { server } = await boot(() => 'Draft.');
  const moderate = async function* (req: AdapterTurnRequest): AsyncGenerator<AdapterEvent> {
    yield { type: 'text_delta', text: 'Half answer.\n\n```ai-collab-verdict\n{"consensus":"maj' };
    writing!();
    await new Promise<void>((resolve) => req.signal.addEventListener('abort', () => resolve(), { once: true }));
    yield { type: 'error', code: 'RUN_ABORTED', message: 'Stopped', retryable: false };
  };
  for (const id of PROVIDER_IDS) {
    const adapter = server.adapters.getAdapter(id);
    const streamTurn = adapter.streamTurn.bind(adapter);
    adapter.streamTurn = (req) => (/neutral Moderator/i.test(req.systemPrompt) ? moderate(req) : streamTurn(req));
  }
  const { run } = await post<{ run: RunRecord }>(server, `/api/threads/${await newThread(server)}/runs`, {
    content: 'WAL or not?',
    mode: 'council',
    selectedAgents: ['claude', 'grok'],
  });
  await wroteTrailer;
  await post(server, `/api/runs/${run.id}/stop`, {});
  await server.engine.waitForIdle();
  const synthesis = server.repo.listMessagesByRun(run.id).find((m) => m.kind === 'synthesis');
  expect(synthesis).toMatchObject({ status: 'aborted', content: 'Half answer.' });
});

describe('stored plan and review messages', () => {
  const TEAM = { mode: 'collaborate', selectedAgents: ['claude', 'grok'] };
  const planJson = (owner: string) =>
    JSON.stringify({
      goal: 'G',
      execution: 'team',
      subtasks: ['claude', owner].map((o, i) => ({ id: `s${i}`, title: `T${i}`, owner: o, role: 'R', instructions: 'I' })),
    });

  async function team(plan: string, review: string) {
    const { server } = await boot((req) => {
      if (/lead coordinator of a collaborative/i.test(req.systemPrompt)) return plan;
      if (/cross-reviewing attributed teammate/i.test(req.systemPrompt)) return review;
      if (/lead synthesizing a collaborative/i.test(req.systemPrompt)) return 'Final answer.';
      return 'Slice done.';
    });
    const run = await ask(server, await newThread(server), 'Build it', TEAM);
    const messages = server.repo.listMessagesByRun(run.id);
    const texts = (kind: string) => messages.filter((m) => m.kind === kind).map((m) => m.content);
    return { server, run, plans: texts('team_plan'), reviews: texts('team_review') };
  }

  it('hold only the prose when the trailers are usable', async () => {
    const { run, plans, reviews } = await team(
      `The plan.\n\n\`\`\`ai-collab-plan\n${planJson('Grok')}\n\`\`\``,
      'The review.\n\n```ai-collab-review\n{"criticalGap":null,"gaps":["No tests"]}\n```',
    );
    expect(plans).toEqual(['The plan.']);
    expect(reviews).toEqual(['The review.', 'The review.']);
    expect(JSON.parse(run.planJson!)).toMatchObject({ goal: 'G', subtasks: [{ owner: 'claude' }, { owner: 'grok' }] });
    expect(run.status).toBe('completed');
  });

  it('report a fallback plan when no listed owner is a known agent', async () => {
    const plan = JSON.stringify({
      goal: 'G',
      execution: 'team',
      subtasks: ['Copilot', 'backend-team', 'claude-lead'].map((owner, i) => ({
        id: `s${i}`,
        title: `Part ${i}`,
        owner,
        role: 'R',
        instructions: 'I',
      })),
    });
    const { server, run, plans } = await team(`The plan.\n\n\`\`\`ai-collab-plan\n${plan}\n\`\`\``, 'Fine.');
    const event = server.repo.getEventsAfter(run.threadId, 0).find((e) => e.type === 'team.plan');
    const { fallback, workItems } = event!.payload as { fallback: boolean; workItems: Array<{ subtaskId: string }> };
    expect(fallback).toBe(true);
    expect(run.status).toBe('completed_degraded');
    const stored = JSON.parse(run.planJson!) as { subtasks: Array<{ id: string }> };
    expect(stored.subtasks.map((s) => s.id)).toEqual(workItems.map((w) => w.subtaskId));
    expect(plans).toEqual(['The plan.']);
  });

  it('hold only the prose when the trailers cannot be read', async () => {
    const { plans, reviews } = await team(
      'The plan.\n\n```ai-collab-plan\n{"goal": oops\n```',
      'The review.\n\n```ai-collab-review\n{"criticalGap": [}\n```',
    );
    expect(plans).toEqual(['The plan.']);
    expect(reviews).toEqual(['The review.', 'The review.']);
  });

  it('hold only the prose when the reply fails after writing a trailer', async () => {
    const { server } = await boot(() => [
      { type: 'text_delta', text: 'The plan.\n\n```ai-collab-plan\n{"goal":"G","execu' },
      { type: 'error', code: 'INTERNAL_ERROR', message: 'exited 1', retryable: false },
    ]);
    const run = await ask(server, await newThread(server), 'Build it', TEAM);
    const plan = server.repo.listMessagesByRun(run.id).find((m) => m.kind === 'team_plan');
    expect(plan?.status).toBe('error');
    expect(plan?.content).toBe('The plan.');
  });
});
