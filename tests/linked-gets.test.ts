import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { TurnText } from '../src/shared/library.js';
import { readRunLinked, type MessageStage } from '../src/shared/linked.js';
import type { RunExtras } from '../src/shared/run-extras.js';
import type { AdapterEvent, AdapterTurnRequest, LinkedId, ProviderId, RunMode } from '../src/shared/types.js';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { tokensOf } from '../src/server/linked/fit.js';
import { bootChanges } from './changes-engine.js';
import { bootEngine, closeAll, type Call } from './engine-harness.js';
import { CLOUD, STUDY, type LinkedInput } from './linked-harness.js';

/** What a linked AI gets in a run, what was left out for it, and that nobody else notices. */

afterEach(closeAll);

const sized = (name: string, context: number, id: LinkedId): LinkedInput => ({
  ...STUDY,
  id,
  name,
  settings: { ...STUDY.settings, context },
});
const TINY = sized('Tiny', 4_096, 'own:tiny000001');
const EIGHT = sized('Eight', 8_192, 'own:eight00001');

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const sizeOf = ({ system, prompt }: Call): number => tokensOf(system) + tokensOf(prompt);
/** Without the random word that marks the blocks of one turn. */
const plain = (text: string): string => text.replace(/[0-9a-f]{32}/g, 'NONCE');

/** Asks and waits. Every answer says so much that a small room is full after a few of them. */
async function ask(t: Engine, threadId: string, mode: RunMode, agents: ProviderId[], content = 'USER_PROMPT and more') {
  const run = await t.start(threadId, mode, { selectedAgents: agents, content });
  return t.finish(run.id);
}

const stagesIn = (t: Engine, runId: string): MessageStage[] =>
  t.events(runId, 'message.stage').map(({ payload }) => payload as unknown as MessageStage);

/** Lets the adapter of a linked AI answer with these events, once for every question. */
function answerWith(t: Engine, id: LinkedId, answer: (req: AdapterTurnRequest) => AsyncGenerator<AdapterEvent>): void {
  (t.server.adapters.getAdapter(id) as MockProviderAdapter).streamTurn = answer;
}

const done = (fullText: string, thinking = ''): AdapterEvent => ({ type: 'done', fullText, thinking, durationMs: 1 });

describe('the prompt', () => {
  it('of the four is the same whether or not a linked AI takes part', async () => {
    const promptsWith = async (agents: ProviderId[]) => {
      const t = await bootEngine({ linked: [TINY], env: { CONTEXT_BUDGET_TOKENS: '4000' } });
      t.h.script = (call) => (call.phase === 'direct' ? `ANSWER ${'word '.repeat(900)}` : undefined);
      const thread = t.thread({ briefMd: 'BRIEF_TEXT '.repeat(200) });
      for (let i = 0; i < 4; i += 1) await ask(t, thread.id, 'parallel', ['claude'], `Question ${i}`);
      const before = t.calls.length;
      // A text of the library that only the linked AI gets takes nothing of the others' room.
      const only = { kind: 'skill' as const, name: 'Long', short: 'Short', text: 'SKILL '.repeat(1500), only: TINY.id as LinkedId };
      const run = await t.start(thread.id, 'parallel', { selectedAgents: agents, extras: { texts: [only] } });
      await t.finish(run.id);
      const answers = t.calls.slice(before).filter(({ agent, phase, prompt }) => phase === 'direct' && prompt.includes('USER_PROMPT') && agent !== TINY.id);
      return answers.map(({ agent, prompt }) => [agent, plain(prompt)]);
    };
    const alone = await promptsWith(['claude', 'grok']);
    expect(alone).toHaveLength(2);
    // The limit of the app counts here.
    expect(alone[0]![1]).toContain('Question 3');
    expect(alone[0]![1]).not.toContain('Question 0');
    expect(await promptsWith(['claude', 'grok', TINY.id!])).toEqual(alone);
  });

  it('of a final answer that Antigravity may take over gives nothing of its room to a text of a linked AI', async () => {
    const t = await bootEngine({ linked: [EIGHT], env: { CONTEXT_BUDGET_TOKENS: '60000' } });
    const { adapters } = t.server;
    const configured = adapters.getConfiguredTransport.bind(adapters);
    // Its prompt has to fit into one command.
    adapters.getConfiguredTransport = (id) => (id === 'antigravity' ? 'cli-oneshot' : configured(id));
    t.h.script = ({ phase }) => (phase === 'synthesis' ? undefined : '\u20ac'.repeat(30_000));
    const promptWith = async (texts: TurnText[]) => {
      const run = await t.start(t.thread().id, 'council', {
        selectedAgents: ['claude', 'antigravity', EIGHT.id!],
        councilConfig: { anonymizePeers: false },
        extras: { texts },
      });
      expect((await t.finish(run.id)).status).toBe('completed');
      return plain(t.of('synthesis').at(-1)!.prompt);
    };
    const usual = await promptWith([]);
    expect(await promptWith([{ kind: 'skill', name: 'Long', short: 'Short', text: 'SKILL '.repeat(900), only: EIGHT.id! }])).toBe(usual);
  });

  it.each([
    ['parallel', TINY],
    ['relay', TINY],
    ['council', EIGHT],
    ['collaborate', EIGHT],
  ] as const)('of a linked AI fits into its room (%s)', async (mode, small) => {
    const t = await bootEngine({ linked: [small, { ...STUDY, settings: { ...small.settings } }], onlyLinked: true });
    const ids = t.linked.map(({ id }) => id);
    const thread = t.thread({ briefMd: 'BRIEF_TEXT '.repeat(500) });
    t.h.script = ({ phase }) => (['plan', 'review'].includes(phase) ? undefined : `${phase} ${'word, '.repeat(500)}`);
    for (let i = 0; i < 3; i += 1) await ask(t, thread.id, 'parallel', [ids[0]!], `Question ${i}`);
    const run = await ask(t, thread.id, mode, ids);
    expect(run.status).toMatch(/^completed/);
    for (const call of t.calls) {
      expect(sizeOf(call)).toBeLessThanOrEqual(t.server.adapters.roomOf(call.agent, 'fast')!);
      expect(call.prompt).toContain('BRIEF_TEXT');
      expect(`${call.system}${call.prompt}`).not.toContain('own:');
    }
  });

  it('holds the rules for changes behind the conversation, and nothing goes beside it', async () => {
    const t = await bootChanges({ linked: [STUDY] });
    t.limit(STUDY.id!);
    const thread = t.conversation();
    await ask(t, thread.id, 'parallel', [STUDY.id!], 'First question about src/cart.js');
    await ask(t, thread.id, 'parallel', [STUDY.id!], 'Second question about src/cart.js');
    const { req, system, prompt } = t.calls.at(-1)!;
    expect(req.projectText).toBeUndefined();
    expect(req.changeRules).toBeUndefined();
    expect(system).not.toMatch(/@@\w{6}/);
    const places = ['First question', 'CART_TEXT', '@@', '<current_prompt'].map((part) => prompt.indexOf(part));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places[0]).toBeGreaterThan(0);
    // The beginning is the one of the question before, so its server does not read it again.
    expect(t.calls.at(-2)!.system).toBe(system);
  });

  it('takes suggested changes from the answer as before', async () => {
    const t = await bootChanges({ linked: [STUDY] });
    t.limit(STUDY.id!);
    t.h.script = ({ prompt }) => {
      const mark = /@@\w{6}/.exec(prompt)?.[0];
      return mark && `Here.\n${mark} ABOUT note.txt: A note.\n${mark} NEW note.txt\nhello\n${mark} END`;
    };
    const run = await ask(t, t.conversation().id, 'parallel', [STUDY.id!]);
    expect(t.answers(run.id)[0]!.content).toBe('Here.');
    expect(t.server.changes.list(run.threadId)[0]!.files.map(({ path }) => path)).toEqual(['note.txt']);
  });

  it('is built again in less room when its server counts more, until nothing is left that can go', async () => {
    const t = await bootEngine({ linked: [EIGHT] });
    const id = EIGHT.id as LinkedId;
    t.h.script = () => `ANSWER ${'word, '.repeat(700)}`;
    const thread = t.thread({ briefMd: 'BRIEF_TEXT '.repeat(500) });
    for (let i = 0; i < 4; i += 1) await ask(t, thread.id, 'parallel', [id], `Question ${i}`);
    const sizes: number[] = [];
    let last = '';
    answerWith(t, id, async function* (req): AsyncGenerator<AdapterEvent> {
      for (let next: { systemPrompt: string; prompt: string } | null = req; next; next = req.shorter!(1e6)) {
        sizes.push(tokensOf(next.systemPrompt) + tokensOf(next.prompt));
        last = next.prompt;
      }
      yield { type: 'error', code: ERROR_CODES.CONTEXT_BUDGET_EXCEEDED, message: 'This is too long for Eight.', retryable: false };
    });
    const run = await ask(t, thread.id, 'parallel', [id], 'LAST_QUESTION');
    // Its server is asked again four times, and at last with the question by itself.
    expect(sizes).toHaveLength(5);
    sizes.slice(1).forEach((size, i) => expect(size).toBeLessThan(sizes[i]! * 0.75 + 1));
    expect(last).toBe('<current_prompt>\nLAST_QUESTION\n</current_prompt>');
    expect(t.messages(run.id, 'reply')[0]).toMatchObject({ status: 'error', errorDetail: 'This is too long for Eight.' });
    expect(readRunLinked(run)[id]?.missed?.sort()).toEqual(['notes', 'older']);
  });

  it('keeps something of the texts it is about, however often it is built again', async () => {
    const t = await bootEngine({ linked: [EIGHT, STUDY], onlyLinked: true });
    const id = EIGHT.id as LinkedId;
    t.h.script = () => `ANSWER ${'word, '.repeat(3000)}`;
    const sizes: number[] = [];
    answerWith(t, id, async function* (req): AsyncGenerator<AdapterEvent> {
      for (let next: { prompt: string } | null = req; next && sizes.length < 5; next = req.shorter!(1e6)) {
        if (req.prompt.includes('ANSWER')) sizes.push(next.prompt.length);
        else break;
      }
      yield done('ANSWER');
    });
    await ask(t, t.thread().id, 'relay', [STUDY.id!, id]);
    expect(sizes).toHaveLength(5);
    for (const [i, size] of sizes.slice(1).entries()) {
      expect(size).toBeGreaterThan(sizes[i]! / 2);
      expect(size).toBeLessThan(sizes[i]! * 0.8);
    }
  });

  it('is not built again when a hook has written it, for that would undo it', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const threadId = t.thread().id;
    await ask(t, threadId, 'parallel', [STUDY.id!]);
    expect(t.calls[0]!.req.shorter).toBeTypeOf('function');
    t.server.hooks.onBeforeAdapterCall('example', ({ request }) => ({
      action: 'allow',
      request: { prompt: request.prompt.replace('USER_PROMPT', 'REDACTED') },
    }));
    await ask(t, threadId, 'parallel', [STUDY.id!]);
    expect(t.calls[1]!.prompt).toContain('REDACTED');
    expect(t.calls[1]!.req.shorter).toBeUndefined();
  });

  it('goes before those of tasks when the owner waits for it', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const asked = vi.spyOn(t.server.adapters, 'streamTurn');
    const start = async (extras?: RunExtras) => {
      const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY.id!], ...(extras ? { extras } : {}) });
      await t.finish(run.id);
    };
    await start();
    await start({ unattended: true });
    expect(asked.mock.calls.map(([{ goesFirst }]) => goesFirst)).toEqual([true, false]);
  });

  it('names a skill that is too long for it', async () => {
    const t = await bootEngine({ linked: [TINY] });
    answerWith(t, TINY.id as LinkedId, async function* () {
      yield { type: 'error', code: ERROR_CODES.CONTEXT_BUDGET_EXCEEDED, message: 'This is too long for Tiny.', retryable: false };
    });
    const skill = { kind: 'skill' as const, name: 'Contracts', short: 'Contracts', text: 'Check the clause. '.repeat(900) };
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [TINY.id!], extras: { texts: [skill] } });
    await t.finish(run.id);
    expect(t.messages(run.id, 'reply')[0]!.errorDetail).toBe('The skill “Contracts” is too long for Tiny.');
  });
});

describe('what was left out', () => {
  it('is kept in the run and told to the page', async () => {
    const t = await bootEngine({ linked: [TINY, CLOUD] });
    const thread = t.thread({ briefMd: 'BRIEF_TEXT '.repeat(500) });
    const run = await ask(t, thread.id, 'parallel', ['claude', TINY.id!, CLOUD.id!]);
    const [message] = t.messages(run.id, 'reply').filter(({ agentId }) => agentId === TINY.id);
    expect(run.configSnapshot.linked).toEqual({
      [TINY.id!]: { name: 'Tiny', short: 'tiny', place: 'this-mac', placeName: 'Ollama', model: 'small:8b', missed: ['notes'] },
      [CLOUD.id!]: {
        name: 'Cloud Example',
        short: 'cloud-example',
        place: 'company',
        placeName: 'Cloud Example (api.example.com)',
        model: 'cloud-fast',
      },
    });
    expect(stagesIn(t, run.id)).toEqual([{ messageId: message!.id, missed: ['notes'] }]);
  });

  it('is nothing to write down in a run of the four', async () => {
    const t = await bootEngine({ linked: [TINY] });
    const run = await ask(t, t.thread().id, 'parallel', ['claude']);
    expect(run.configSnapshot).not.toHaveProperty('linked');
  });

  it('is known of somebody who joins later as well', async () => {
    const t = await bootEngine({ linked: [TINY] });
    const run = await ask(t, t.thread().id, 'parallel', ['claude']);
    const { id } = await t.server.engine.addMissingAgent(run.id, TINY.id!);
    await t.waitFor(() => t.server.repo.getMessage(id)?.status === 'completed', 'the answer');
    expect(readRunLinked(t.server.repo.getRun(run.id))[TINY.id!]).toMatchObject({ name: 'Tiny', placeName: 'Ollama' });
  });
});

describe('before the first word', () => {
  it('a page is told what a linked AI does, and loading is no work', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const id = STUDY.id as LinkedId;
    const seen: unknown[] = [];
    const thread = t.thread();
    answerWith(t, id, async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: 'init', provider: id, model: 'small:8b', transport: 'linked' };
      yield { type: 'stage', stage: 'loading' };
      yield { type: 'stage', stage: 'loading' };
      seen.push(Object.values(t.server.engine.stagesOf(thread.id)), t.server.engine.stagesOf('another'));
      await new Promise((resolve) => setTimeout(resolve, 300));
      yield { type: 'stage', stage: 'reading' };
      seen.push(Object.values(t.server.engine.stagesOf(thread.id)));
      yield { type: 'text_delta', text: 'Hello' };
      seen.push(t.server.engine.stagesOf(thread.id));
      yield done('Hello');
    });
    const run = await ask(t, thread.id, 'parallel', [id]);
    expect(seen).toEqual([['loading'], {}, ['reading'], {}]);
    const [message] = t.messages(run.id, 'reply');
    expect(stagesIn(t, run.id).map(({ stage }) => stage)).toEqual(['loading', 'reading']);
    expect(message!.latencyMs).toBeLessThan(250);
  });
});

describe('the answer', () => {
  it('may get shorter at its end, when only then it is clear what was a thought', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const id = STUDY.id as LinkedId;
    const answer = async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: 'init', provider: id, model: 'small:8b', transport: 'linked' };
      yield { type: 'text_delta', text: 'Let me think. </think> The answer.' };
      yield done('The answer.', 'Let me think.');
    };
    answerWith(t, id, answer);
    const run = await ask(t, t.thread().id, 'parallel', [id]);
    expect(t.messages(run.id, 'reply')[0]).toMatchObject({ content: 'The answer.', thinking: 'Let me think.' });
  });

  it('shows no price that was only assumed, but counts it', async () => {
    const t = await bootEngine({ linked: [CLOUD] });
    const id = CLOUD.id as LinkedId;
    let isAssumed = true;
    const limits: Array<number | undefined> = [];
    answerWith(t, id, async function* (req): AsyncGenerator<AdapterEvent> {
      limits.push(req.maxBudgetUsd);
      yield { type: 'init', provider: id, model: 'cloud-fast', transport: 'linked' };
      yield { type: 'text_delta', text: 'Yes' };
      yield { type: 'usage', usage: { costUsd: 0.25, ...(isAssumed ? { costIsAssumed: true } : {}) } };
      yield done('Yes');
    });
    const { maxDailyCostUsd, maxRunCostUsd } = t.server.config;
    const first = await ask(t, t.thread().id, 'parallel', [id]);
    expect(t.messages(first.id, 'reply')[0]!.estimatedCostUsd).toBeNull();
    expect(t.server.repo.getDailySpend().costUsd).toBeCloseTo(0.25);
    isAssumed = false;
    const second = await ask(t, t.thread().id, 'parallel', [id]);
    expect(t.messages(second.id, 'reply')[0]!.estimatedCostUsd).toBeCloseTo(0.25);
    // Never more than what the run and the day still allow.
    expect(limits[0]).toBe(Math.min(maxRunCostUsd, maxDailyCostUsd));
    t.server.config.maxDailyCostUsd = 0.6;
    await ask(t, t.thread().id, 'parallel', [id]);
    expect(limits[2]).toBeCloseTo(0.1);
    Object.assign(t.server.config, { maxDailyCostUsd: 0, maxRunCostUsd: 0 });
    await ask(t, t.thread().id, 'parallel', [id]);
    expect(limits[3]).toBeUndefined();
  });

  describe('of a company is counted while it is written', () => {
    const id = CLOUD.id as LinkedId;
    afterEach(() => vi.useRealTimers());

    /** Says what it has cost up to now, each time so many seconds later, and at the end once more. */
    async function bootPaid(costs: Array<[afterSeconds: number, costUsd: number]>, onCost: (t: Engine, nth: number, runId: string) => Promise<void> | void, endUsd?: number) {
      const t = await bootEngine({ linked: [CLOUD] });
      vi.useFakeTimers({ toFake: ['Date'] });
      answerWith(t, id, async function* (req): AsyncGenerator<AdapterEvent> {
        yield { type: 'init', provider: id, model: 'cloud-fast', transport: 'linked' };
        yield { type: 'text_delta', text: 'Yes' };
        for (const [nth, [afterSeconds, costUsd]] of costs.entries()) {
          vi.setSystemTime(Date.now() + afterSeconds * 1000);
          yield { type: 'usage', usage: { costUsd } };
          await onCost(t, nth, req.runId);
          if (!req.signal.aborted) continue;
          yield { type: 'error', code: ERROR_CODES.RUN_ABORTED, message: 'Stopped', retryable: false };
          return;
        }
        if (endUsd !== undefined) yield { type: 'usage', usage: { costUsd: endUsd } };
        yield done('Yes');
      });
      t.server.repo.addSpend(1);
      return t;
    }
    const spent = (t: Engine) => t.server.repo.getDailySpend().costUsd;

    it('every ten seconds at most, and at the end it is what the whole answer costs', async () => {
      const seen: number[] = [];
      const t = await bootPaid([[0, 0.1], [4, 0.2], [5, 0.3], [1, 0.4], [9, 0.5]], (t) => void seen.push(spent(t)), 0.6);
      const run = await ask(t, t.thread().id, 'parallel', [id]);
      expect(run.status).toBe('completed');
      expect(seen.map((sum) => Number(sum.toFixed(6)))).toEqual([1.1, 1.1, 1.1, 1.4, 1.4]);
      expect(spent(t)).toBeCloseTo(1.6);
      expect(t.messages(run.id, 'reply')[0]!.estimatedCostUsd).toBeCloseTo(0.6);
      // The app counts high while it writes, and the service can say less at the end.
      const less = await bootPaid([[0, 0.5]], () => undefined, 0.2);
      await ask(less, less.thread().id, 'parallel', [id]);
      expect(spent(less)).toBeCloseTo(1.2);
    });

    it('also when the owner stops it', async () => {
      const t = await bootPaid([[0, 0.1], [3, 0.25]], async (t, nth, runId) => {
        if (nth === 1) await t.api(`/api/runs/${runId}/stop`, 'POST', {});
      });
      const run = await ask(t, t.thread().id, 'parallel', [id]);
      expect(t.messages(run.id, 'reply')[0]!.status).toBe('aborted');
      expect(spent(t)).toBeCloseTo(1.25);
    });

    it('and what the first round of an answer has cost is gone for the next one', async () => {
      const limits = { ['MAX_RUN_COST_USD']: '1', ['MAX_DAILY_COST_USD']: '3' };
      for (const [before, left] of [[0, [1, 0.6]], [2.2, [0.8, 0.4]]] as const) {
        const t = await bootChanges({ linked: [CLOUD], env: limits });
        t.limit(id);
        const given: number[] = [];
        answerWith(t, id, async function* (req): AsyncGenerator<AdapterEvent> {
          given.push(req.maxBudgetUsd!);
          yield { type: 'init', provider: id, model: 'cloud-fast', transport: 'linked' };
          yield { type: 'usage', usage: { costUsd: 0.1 } };
          yield { type: 'usage', usage: { costUsd: 0.4 } };
          yield done(given.length === 1 ? `Let me look.\n${/@@\w{6}/.exec(req.prompt)![0]} OPEN src/cart.js` : 'That is all.');
        });
        t.server.repo.addSpend(before);
        const run = await ask(t, t.conversation().id, 'parallel', [id]);
        expect(run.status).toBe('completed');
        expect(given.map((sum) => Number(sum.toFixed(6)))).toEqual(left);
        expect(spent(t)).toBeCloseTo(before + 0.8);
      }
    });

    it('so after a crash only the last seconds are missing, and nothing counts twice', async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-crash-')));
      try {
        // What is on the disk in the middle of an answer is what a crash leaves behind.
        const t = await bootPaid([[0, 0.1], [12, 0.3], [3, 0.35]], (t, nth) => {
          if (nth === 2) fs.cpSync(t.server.config.dataDir, path.join(root, 'app/data'), { recursive: true });
        });
        await ask(t, t.thread().id, 'parallel', [id]);
        expect(spent(t)).toBeCloseTo(1.35);
        const after = await bootEngine({ root });
        expect(spent(after)).toBeCloseTo(1.3);
      } finally {
        await closeAll();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
