import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterEvent, AdapterTurnRequest, ProviderHealth, ProviderId, RouteDecision, RunRecord } from '../src/shared/types.js';
import { loadConfig } from '../src/server/config.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { classifyHeuristic, classifyTaskClass } from '../src/server/orchestrator/router.js';
import { AUTO_PROMPTS, type ExpectedRoute, type LabelledPrompt } from './router-auto-prompts.js';
import { AUTO_PROMPTS_FINAL_CHECK, AUTO_PROMPTS_HELD_OUT } from './router-auto-prompts.heldout.js';
import { AUTO_PROMPTS_SECOND_CHECK } from './router-auto-prompts.second-check.js';
import {
  ORDINARY_WORDINGS,
  OTHER_LANGUAGES,
  REQUEST_AFTER_MATERIAL,
  SMALL_BUILDS,
  SUPPLIED_TEXT,
  TEAM_WORDINGS,
  type WordingCase,
} from './router-auto-prompts.wording.js';

const HEALTHY: ProviderId[] = ['antigravity', 'claude', 'grok'];

function route(prompt: string, last?: ProviderId) {
  const { decision, confident } = classifyHeuristic({
    prompt,
    healthy: HEALTHY,
    healthById: new Map<ProviderId, ProviderHealth>(),
    quality: 'fast',
    lastRun: last ? ({ selectedAgents: [last], status: 'completed' } as RunRecord) : null,
  });
  return {
    actual: decision.outcome === 'team' ? decision.resolvedMode : 'single',
    confident,
    decision,
  };
}

function matches(expected: ExpectedRoute, prompt: string, last?: ProviderId): boolean {
  const { actual, confident } = route(prompt, last);
  if (expected === 'ask') return actual === 'single' && !confident;
  if (expected === 'team') return actual !== 'single';
  return actual === expected;
}

function misses(set: ReadonlyArray<LabelledPrompt | WordingCase>): string[] {
  return set
    .filter((item) => !matches(item.expect, item.prompt, item.last))
    .map((item) => {
      const { actual, confident } = route(item.prompt, item.last);
      return `want ${item.expect}, got ${actual}${confident ? '' : ' (unsure)'}: ${item.prompt.slice(0, 80)}`;
    });
}

function unwantedTeams(set: readonly LabelledPrompt[]): string[] {
  return set
    .filter((item) => item.expect === 'single' || item.expect === 'ask')
    .filter((item) => route(item.prompt, item.last).actual !== 'single')
    .map((item) => item.prompt.slice(0, 80));
}

describe('Auto routing on labelled prompts', () => {
  it('has enough prompts in each group for the accuracy figures to mean something', () => {
    expect(AUTO_PROMPTS.length + AUTO_PROMPTS_HELD_OUT.length).toBeGreaterThanOrEqual(80);
    expect(AUTO_PROMPTS_HELD_OUT.length).toBeGreaterThanOrEqual(25);
    const tuned = new Set(AUTO_PROMPTS.map((item) => item.prompt));
    expect(AUTO_PROMPTS_HELD_OUT.filter((item) => tuned.has(item.prompt))).toEqual([]);
  });

  it.each([...new Set(AUTO_PROMPTS.map((item) => item.group))])('routes the %s prompts as labelled', (group) => {
    expect(misses(AUTO_PROMPTS.filter((item) => item.group === group))).toEqual([]);
  });

  it.each([
    { name: 'held-out', set: AUTO_PROMPTS_HELD_OUT },
    { name: 'final-check', set: AUTO_PROMPTS_FINAL_CHECK },
  ])('still routes the $name prompts as labelled', ({ set }) => {
    expect(misses(set)).toEqual([]);
  });

  it('starts no unwanted team on the second-check prompts and misses only the known requests', () => {
    expect(unwantedTeams(AUTO_PROMPTS_SECOND_CHECK)).toEqual([]);
    expect(misses(AUTO_PROMPTS_SECOND_CHECK)).toEqual([
      expect.stringContaining('team effort please'),
      expect.stringContaining('Use all of your heads'),
      expect.stringContaining('please debate, is it rude'),
    ]);
  });

  it('answers most ordinary prompts without asking the classifier', () => {
    const ordinary = [...AUTO_PROMPTS, ...AUTO_PROMPTS_HELD_OUT, ...AUTO_PROMPTS_FINAL_CHECK].filter((item) => item.expect === 'single');
    const asked = ordinary.filter((item) => !route(item.prompt, item.last).confident);
    expect(asked.length / ordinary.length).toBeLessThan(0.25);
  });
});

describe('Auto wording boundaries', () => {
  it.each([
    { name: 'starts a team for each way of asking the group', set: TEAM_WORDINGS },
    { name: 'answers ordinary sentences that use the same words with one model', set: ORDINARY_WORDINGS },
    { name: 'does not take a group addressed in supplied text for the agents', set: SUPPLIED_TEXT },
    { name: 'still reads a request to the agents that follows the material', set: REQUEST_AFTER_MATERIAL },
    { name: 'answers a small build with one model', set: SMALL_BUILDS },
    { name: 'asks the classifier about the other models in other languages', set: OTHER_LANGUAGES },
  ])('$name', ({ set }) => {
    expect(misses(set)).toEqual([]);
  });

  const cases: Array<[ExpectedRoute, string, ProviderId?]> = [
    // The same word as a topic and as a request
    ['single', 'Run a debate club: what do I need?'],
    ['single', 'I want a debate topic for 8th graders'],
    ['single', 'Have a debate with me about free will'],
    ['council', 'Debate the pros and cons of buying or renting in Manchester'],
    ['single', 'I want a council house, how do I apply?'],
    ['single', 'I need the council to approve my loft extension, what do they look at?'],
    ['council', 'Here is my plan: sell the car, buy an e-bike.\n\nAs a council, tell me if this is dumb.'],
    ['single', 'As a team, we keep missing deadlines. How do we fix that?'],
    ['collaborate', 'Answer this as a team'],
    ['single', 'How can I get my team to work together on a shared roadmap?'],
    ['collaborate', 'please collaborate on a one page strategy for a local gym'],
    ['single', 'Compare Postgres and MySQL side by side'],
    ['parallel', 'compare your answers side by side'],
    ['single', 'I want everyone to get along at Christmas. Any tips?'],
    ['council', 'I want everyone to weigh in'],
    // Typographic apostrophes from phone keyboards
    ['council', 'I’d like a second opinion on that', 'claude'],
    ['council', 'let’s get everyone’s take on this', 'claude'],
    // Picking from what the last answer offered is not calling the agents
    ['single', 'All three, please', 'claude'],
    ['single', 'show me the other two', 'grok'],
    ['council', 'ask the other two what they think', 'claude'],
    // Material the prompt quotes or passes along
    ['single', 'I got this from my boss: "All of you: please work together on the Q3 deck." How do I reply?'],
    ['single', 'Is this message ok to send?\n\nHi team, please work together on the launch list and debate it on Monday.\n\nThanks'],
    [
      'single',
      'check my essay for logic errors:\n\nMany people debate whether zoos should exist. Everyone should review the evidence.\n\nAs a council, we voted.',
    ],
    ['single', 'split this up between the two paragraphs', 'claude'],
    // One deliverable, however many parts it mentions
    ['single', 'Design a database schema for a booking app with users, payments, notifications and an audit log'],
    ['single', 'Create tests for the auth API, the database layer, the queue worker and logging'],
    ['single', 'Implement the retry policy we discussed for the queue worker and update tests and docs'],
    ['single', 'How would you design and implement a notification service?'],
    ['collaborate', 'Build a Postgres schema, a REST API, a React UI, login and a deployment script for a gym'],
    ['single', 'create an api client in typescript with retries, caching, auth headers and logging'],
    ['relay', 'Draft, then critique: a two paragraph apology to a customer whose order was lost'],
    ['parallel', 'I want three separate answers, one from each of you: how would you spend a free day in Rome?'],
    ['council', 'Before I sign, I want the council to weigh in: is a 24 month lease reasonable for a food truck?'],
    // Naming agents or joining in is a hint for the classifier, not a team by itself
    ['ask', 'Have Claude write it and Grok review it', 'claude'],
    ['ask', "Let's work together on my resume"],
    ['ask', 'Can we have a debate on renting vs buying?'],
    ['ask', 'What would Grok say?', 'claude'],
    ['ask', 'Ask the team for feedback: what questions should I use?'],
    // A group addressed inside supplied text is only a hint
    ['ask', 'What should I reply?\n\nCan everyone review it by Monday?'],
    ['single', 'Write an email to staff. Everyone review it by Friday. Keep it short.'],
    // "Each of your" is not "each of you", and a heading is not a call
    ['single', 'Ask each of your friends to bring a dish: is that rude on an invite?'],
    ['single', 'Council: Leeds City\nBand: D\nhow much is the tax'],
    // A quotation can hold several sentences
    ['single', 'I got this from my boss: "Thanks for today. All of you: please work together on the Q3 deck." What now?'],
    // A pasted letter runs to the end of the prompt
    ['single', 'My note to the department, too long I think.\n\nHi all,\n\nWe are over budget.\n\nAll of you: please review the numbers.'],
    // A question mark is not enough to be sure in a script the checks cannot read
    ['ask', 'Стоит ли мне учить Rust?'],
    // Too long for a follow-up, although it has no spaces
    ['ask', '来週の出張の予定を立てたいので、東京から大阪までの新幹線の時間と料金、それから駅の近くの静かなホテルも教えてください', 'grok'],
  ];

  it.each(cases)('%s: %s', (expected, prompt, last) => {
    const { actual, confident, decision } = route(prompt, last);
    expect(matches(expected, prompt, last), `got ${actual}, confident=${confident}, ${decision.reason}`).toBe(true);
  });

  it('keeps an unclear follow-up with the previous model when nothing else decides', () => {
    const { decision, confident } = route('これについて全員で議論してください', 'grok');
    expect(confident).toBe(false);
    expect(decision.provider).toBe('grok');
  });

  it('does not call text in other scripts small talk', () => {
    expect(classifyTaskClass('请大家一起讨论并设计一个支付系统的架构')).toBe('other');
    expect(classifyTaskClass('Сравни эти два варианта')).toBe('other');
    expect(classifyTaskClass('ok thanks')).toBe('chat');
  });

  it('stays fast on maximum-length prompts of blanks and repeated words', () => {
    const started = performance.now();
    route(`a${' '.repeat(99_998)}b`);
    route(`a\n${'\t'.repeat(99_997)}b`);
    route('кажд'.repeat(25_000));
    route('work together '.repeat(7_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function boot(env: Record<string, string> = {}): Promise<{
  server: RunningServer;
  classifierRequests: AdapterTurnRequest[];
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-router-auto-'));
  tempDirs.push(root);
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(root, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
      ROUTER_TIMEOUT_MS: '400',
      ...env,
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
    mockOptions: {
      antigravity: { delayMs: 2, chunkSize: 48 },
      claude: { delayMs: 2, chunkSize: 48 },
      grok: { delayMs: 2, chunkSize: 48 },
      codex: { ready: false },
    },
  });
  const classifierRequests: AdapterTurnRequest[] = [];
  for (const id of HEALTHY) {
    const adapter = server.adapters.getAdapter(id);
    const original = adapter.streamTurn.bind(adapter);
    adapter.streamTurn = async function* (req) {
      if (/routing classifier/i.test(req.systemPrompt)) classifierRequests.push(req);
      yield* original(req);
    };
  }
  return { server, classifierRequests };
}

/** Sends the messages one after another in a new thread and returns the last run. */
async function sendAuto(server: RunningServer, ...messages: string[]): Promise<{ run: RunRecord; routing: RouteDecision }> {
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${server.baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await res.json()) as Record<string, unknown>;
  };
  const { thread } = (await post('/api/threads', { title: 'Auto' })) as { thread: { id: string } };
  let run!: RunRecord;
  for (const content of messages) {
    ({ run } = (await post(`/api/threads/${thread.id}/runs`, { content, routing: 'auto' })) as { run: RunRecord });
    await server.engine.waitForIdle();
  }
  return { run, routing: run.configSnapshot.routing as RouteDecision };
}

const LONG_BRIEF =
  'I am planning a neighbourhood repair cafe and need the whole thing thought through before I ask for a hall. ' +
  'Volunteers will fix lamps, bikes, and clothes on the first Saturday of each month. Cover safety checks for electrical ' +
  'items, what tools to buy first, how to handle items we cannot fix, how to thank volunteers, and how to keep the cost ' +
  'per visitor low enough that we never have to charge at the door.';

describe('Auto routing over HTTP', () => {
  it('starts a council when a short follow-up asks for the agents', async () => {
    const { server, classifierRequests } = await boot();
    try {
      for (const followUp of ['have the agents debate this', 'second opinion please']) {
        const { run } = await sendAuto(server, 'Should I rent or buy?', followUp);
        expect(run.mode, followUp).toBe('council');
        expect(run.selectedAgents, followUp).toHaveLength(3);
      }
      expect(classifierRequests).toHaveLength(0);
    } finally {
      await server.shutdown();
    }
  });

  it('answers with one model when "everyone" is the public or the reader of a pasted message', async () => {
    const { server } = await boot({ ROUTER_LLM_ENABLED: 'false' });
    try {
      for (const prompt of [
        'Can everyone take ibuprofen?',
        'As a council tenant can I keep a dog?',
        'What should I reply?\n\nCan everyone review the slides and give feedback by Monday?',
      ]) {
        const { run } = await sendAuto(server, prompt);
        expect(run.selectedAgents, prompt).toHaveLength(1);
      }
    } finally {
      await server.shutdown();
    }
  });

  it('answers an everyday question with one model and no classifier call', async () => {
    const { server, classifierRequests } = await boot();
    try {
      const { run } = await sendAuto(server, 'How much council tax would I pay on a band D house in Leeds?');
      expect(run.selectedAgents).toHaveLength(1);
      expect(run.mode).toBe('parallel');
      expect(classifierRequests).toHaveLength(0);
    } finally {
      await server.shutdown();
    }
  });

  it('uses one model for an uncertain prompt when the classifier is off or times out', async () => {
    const off = await boot({ ROUTER_LLM_ENABLED: 'false' });
    try {
      const { run, routing } = await sendAuto(off.server, LONG_BRIEF);
      expect(run.selectedAgents).toHaveLength(1);
      expect(routing.source).toBe('heuristic');
      expect(off.classifierRequests).toHaveLength(0);
    } finally {
      await off.server.shutdown();
    }

    const slow = await boot();
    try {
      const { run, routing } = await sendAuto(slow.server, `ROUTER_TIMEOUT ${LONG_BRIEF}`);
      expect(run.selectedAgents).toHaveLength(1);
      expect(routing.source).toBe('heuristic_fallback');
      expect(slow.classifierRequests).toHaveLength(1);
    } finally {
      await slow.server.shutdown();
    }
  });

  it('waits long enough by default for a CLI that needs three seconds to answer', async () => {
    const { routerTimeoutMs } = loadConfig({}, { envFilePath: null, baseEnv: {} });
    const { server } = await boot({ ROUTER_TIMEOUT_MS: String(routerTimeoutMs) });
    for (const id of HEALTHY) {
      const adapter = server.adapters.getAdapter(id);
      const original = adapter.streamTurn.bind(adapter);
      adapter.streamTurn = async function* (req) {
        if (/routing classifier/i.test(req.systemPrompt)) {
          await new Promise((resolve) => setTimeout(resolve, 3_000));
        }
        yield* original(req);
      };
    }
    try {
      const { routing } = await sendAuto(server, '请大家一起讨论并设计一个支付系统的架构');
      expect(routing.source).toBe('llm');
    } finally {
      await server.shutdown();
    }
  });

  it('asks the classifier about text in other scripts and tells it what a team run costs', async () => {
    const { server, classifierRequests } = await boot();
    try {
      const { routing } = await sendAuto(server, '请大家一起讨论并设计一个支付系统的架构');
      expect(routing.source).toBe('llm');
      expect(classifierRequests).toHaveLength(1);
      expect(classifierRequests[0]!.systemPrompt).toMatch(/when unsure, choose "single"/);
    } finally {
      await server.shutdown();
    }
  });

  it.each([
    [{ outcome: 'team', resolvedMode: 'parallel' }, 'parallel', 2],
    [{ outcome: 'team', resolvedMode: 'council' }, 'council', 2],
    [{ outcome: 'team' }, 'collaborate', 2],
    [{ outcome: 'single', resolvedMode: 'council' }, 'parallel', 1],
  ] as const)('works in the way that the classifier read from the question: %j', async (reply, mode, agents) => {
    const { server, classifierRequests } = await boot();
    const answer = { provider: 'claude', agents: ['claude', 'grok'], quality: 'fast', confidence: 0.9, taskClass: 'other', reason: 'x', ...reply };
    for (const id of HEALTHY) {
      const adapter = server.adapters.getAdapter(id);
      const original = adapter.streamTurn.bind(adapter);
      adapter.streamTurn = async function* (req): AsyncGenerator<AdapterEvent, void, void> {
        if (!/routing classifier/i.test(req.systemPrompt)) return yield* original(req);
        classifierRequests.push(req);
        yield { type: 'done', fullText: JSON.stringify(answer), thinking: '', durationMs: 1 };
      };
    }
    try {
      const { run, routing } = await sendAuto(server, '请克劳德和格罗克各自单独回答，我想把两个答案放在一起比较');
      expect(routing).toMatchObject({ source: 'llm', resolvedMode: mode });
      expect(run.mode).toBe(mode);
      expect(run.selectedAgents).toHaveLength(agents);
      if (mode === 'parallel') {
        expect(server.repo.listMessagesByRun(run.id).filter((m) => m.role === 'assistant')).toHaveLength(agents);
      }
      expect(classifierRequests[0]!.systemPrompt).toContain('a separate answer from each agent to compare (parallel)');
    } finally {
      await server.shutdown();
    }
  });

  it('sends the classifier the start and end of a very long prompt, not all of it', async () => {
    const { server, classifierRequests } = await boot();
    try {
      await sendAuto(server, `OPENING_LINE of the brief.\n\n${`${LONG_BRIEF}\n\n`.repeat(60)}CLOSING_LINE of the brief.`);
      expect(classifierRequests).toHaveLength(1);
      const sent = classifierRequests[0]!.prompt;
      expect(sent.length).toBeLessThan(5_000);
      expect(sent).toContain('OPENING_LINE');
      expect(sent).toContain('CLOSING_LINE');
    } finally {
      await server.shutdown();
    }
  });
});
