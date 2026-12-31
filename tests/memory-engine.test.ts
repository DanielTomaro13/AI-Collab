import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { Logger } from '../src/server/logger.js';
import { REMEMBER_PARAGRAPH, REMEMBER_PROMPT_HASH } from '../src/server/memory/block.js';
import type { Memory } from '../src/server/memory/memory.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import { MEMORY_LIMITS } from '../src/shared/memory.js';
import type { LinkedId, ProviderId, RunMode, RunRecord } from '../src/shared/types.js';
import { bootChanges } from './changes-engine.js';
import { AGENTS, bootEngine, closeAll, type Call } from './engine-harness.js';
import { CLOUD, STUDY, type LinkedInput } from './linked-harness.js';

/** One AI may point at a sentence of the owner that is worth remembering, and only when the owner allows that. */

afterEach(() => {
  vi.restoreAllMocks();
  return closeAll();
});

type App = Awaited<ReturnType<typeof bootEngine>>;
type Input = Parameters<App['start']>[2];

const WORDS = 'From now on use euros.';
const QUESTION = `${WORDS} What does the ferry cost?`;
const BLOCK = `\`\`\`ai-collab-remember\n${JSON.stringify({ words: WORDS })}\n\`\`\``;

/** Boots with suggestions switched on, and writes down what the engine hands over. */
async function boot(opts: Parameters<typeof bootEngine>[0] = {}, start: (opts: Parameters<typeof bootEngine>[0]) => Promise<App> = bootEngine) {
  const t = await start(opts);
  const store = new MemoryStore(t.server.repo.db);
  store.setSuggests(true);
  const found: { runId: string; words: string }[] = [];
  const { memory, logger } = t.server.engine as unknown as { memory: Memory; logger: Logger };
  const warned = vi.spyOn(logger, 'warn');
  const suggest = vi.spyOn(memory, 'suggest').mockImplementation((one) => found.push(one) > 0);
  const told: string[] = [];
  const { eventBus } = t.server;
  const publish = eventBus.publish.bind(eventBus);
  eventBus.publish = (event) => {
    if (event.type === 'memory.updated') told.push(event.threadId);
    return publish(event);
  };
  const ask = async (input: Input = {}, mode: RunMode = 'parallel', threadId = t.thread().id): Promise<RunRecord> =>
    t.finish((await t.start(threadId, mode, { content: QUESTION, typed: true, selectedAgents: ['claude'], ...input })).id);
  return { t, store, found, suggest, told, warned, ask };
}

const isAsked = ({ system }: Call) => system.includes('ai-collab-remember');
/** Which of all that were asked anything got the paragraph. */
const whoWasAsked = (t: App): ProviderId[] => t.calls.filter(isAsked).map(({ agent }) => agent);
const sized = (id: LinkedId, context: number): LinkedInput => ({ ...STUDY, id, name: id.slice(4), settings: { ...STUDY.settings, context } });

describe('the paragraph about remembering', () => {
  it('goes to nobody while suggestions are off, and the run is the same as before', async () => {
    const { t, store, ask } = await boot();
    const on = await ask();
    store.setSuggests(false);
    const off = await ask();
    expect(off.configSnapshot).not.toHaveProperty('remember');
    expect(Object.keys(on.configSnapshot).filter((key) => key !== 'remember')).toEqual(Object.keys(off.configSnapshot));
    const [withIt, without] = t.of('direct', 'claude');
    expect(without!.system).not.toContain('remember');
    expect(withIt!.system).toBe(`${without!.system}\n\n${REMEMBER_PARAGRAPH}`);
    expect(withIt!.prompt).toBe(without!.prompt);
  });

  it('goes to the first of the four that are asked, at the very end', async () => {
    const { t, store, ask } = await boot({ linked: [CLOUD] });
    store.save('line-0001', { text: 'Keep it short.', agent: null, basedOn: null });
    const run = await ask({ selectedAgents: [CLOUD.id!, 'grok', 'claude', 'antigravity'] });
    expect(whoWasAsked(t)).toEqual(['grok']);
    expect(run.configSnapshot.remember).toEqual({ agent: 'grok', promptHash: REMEMBER_PROMPT_HASH });
    const { system } = t.of('direct', 'grok')[0]!;
    expect(system.endsWith(`\n\n${REMEMBER_PARAGRAPH}`)).toBe(true);
    expect(system).toContain('Keep it short.');
  });

  it('goes to the first linked AI with enough room when none of the four is asked', async () => {
    const [small, wide] = [sized('own:small00001', 8_192), sized('own:wide000001', 16_384)];
    const { t, ask } = await boot({ linked: [small, wide], onlyLinked: true });
    const both = await ask({ selectedAgents: [small.id!, wide.id!] });
    expect(whoWasAsked(t)).toEqual([wide.id]);
    expect(both.configSnapshot.remember).toMatchObject({ agent: wide.id });
    t.calls.length = 0;
    const alone = await ask({ selectedAgents: [small.id!] });
    expect(whoWasAsked(t)).toEqual([]);
    expect(alone.configSnapshot).not.toHaveProperty('remember');
  });

  const NOT_ASKED: [what: string, input: Input, mode?: RunMode][] = [
    ['the text of a button, a task or a workflow', { typed: false }],
    ['a council', { selectedAgents: AGENTS }, 'council'],
    ['a relay', { selectedAgents: AGENTS }, 'relay'],
    ['a team', { selectedAgents: AGENTS }, 'collaborate'],
    ['a question that is too long to have been typed', { content: `${QUESTION} `.padEnd(MEMORY_LIMITS.question + 1, 'x') }],
  ];
  it.each(NOT_ASKED)('goes to nobody in %s', async (_, input, mode) => {
    const { t, ask } = await boot();
    const run = await ask(input, mode, t.thread({ planCheck: 'never' }).id);
    expect(run.status).toBe('completed');
    expect(run.configSnapshot).not.toHaveProperty('remember');
    expect(whoWasAsked(t)).toEqual([]);
  });

  it('goes to nobody where what is known about the owner stays out', async () => {
    const { t, ask } = await boot();
    const run = await ask({}, 'parallel', t.thread({ useUserProfile: false }).id);
    expect(run.configSnapshot).not.toHaveProperty('remember');
    expect(whoWasAsked(t)).toEqual([]);
  });

  it('goes to nobody where files may be changed, for such an answer ends with blocks already', async () => {
    const { t, ask } = await boot({}, async (opts) => bootChanges(opts));
    const [project] = t.server.repo.listProjects();
    const inFolder = (changeFiles: boolean) => t.thread({ workspaceId: project!.id, changeFiles }).id;
    expect((await ask({}, 'parallel', inFolder(true))).configSnapshot).not.toHaveProperty('remember');
    expect(whoWasAsked(t)).toEqual([]);
    expect((await ask({}, 'parallel', inFolder(false))).configSnapshot).toHaveProperty('remember');
    expect(whoWasAsked(t)).toEqual(['claude']);
  });

  it('goes to nobody who is asked again or as well', async () => {
    const { t, ask } = await boot();
    const run = await ask();
    t.calls.length = 0;
    t.h.script = () => `Again.\n\n${BLOCK}`;
    await t.retry(t.messages(run.id, 'reply')[0]!.id);
    const { id } = await t.server.engine.addMissingAgent(run.id, 'grok');
    await t.waitFor(() => t.server.repo.getMessage(id)?.status === 'completed', 'the answer');
    expect(t.calls.map(({ agent }) => agent)).toEqual(['claude', 'grok']);
    expect(whoWasAsked(t)).toEqual([]);
  });

  it('goes to who answers in place of an AI at its limit', async () => {
    const { t, ask, found } = await boot();
    (t.server.adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({ failWithCode: ERROR_CODES.CLI_SUBSCRIPTION_CAP });
    t.h.script = () => `Fixed.\n\n${BLOCK}`;
    const content = `${WORDS} Fix this TypeScript function.`;
    const run = await ask({ mode: undefined, selectedAgents: undefined, routing: 'auto', content });
    expect(run).toMatchObject({ status: 'completed', selectedAgents: ['codex'] });
    expect(run.configSnapshot.remember).toEqual({ agent: 'codex', promptHash: REMEMBER_PROMPT_HASH });
    expect(whoWasAsked(t)).toEqual(['claude', 'codex']);
    expect(found).toEqual([{ runId: run.id, words: WORDS }]);
  });

  it('is left out when suggestions were switched off while the AI waited for a free place', async () => {
    const { t, store, ask, found } = await boot({ env: { MAX_CONCURRENT_PER_PROVIDER: '1' } });
    let free = () => {};
    const held = new Promise<void>((resolve) => (free = resolve));
    t.h.before = () => (t.calls.length === 1 ? held : undefined);
    t.h.script = () => `Twelve euros.\n\n${BLOCK}`;
    const first = ask({ typed: false });
    await t.waitFor(() => t.calls.length === 1, 'the first answer');
    const thread = t.thread();
    const second = ask({}, 'parallel', thread.id);
    const waits = () => t.events(t.server.repo.getActiveRun(thread.id)?.id ?? '', 'message.place').length > 0;
    await t.waitFor(waits, 'the second one to wait');
    store.setSuggests(false);
    free();
    await first;
    const run = await second;
    expect(run.configSnapshot).toHaveProperty('remember');
    expect(t.calls).toHaveLength(2);
    expect(whoWasAsked(t)).toEqual([]);
    expect(found).toEqual([]);
  });
});

describe('what an AI pointed at', () => {
  const answered = (t: App, run: RunRecord, agent: ProviderId = 'claude') => t.messages(run.id, 'reply').find(({ agentId }) => agentId === agent)!;

  it('is taken out of the answer and handed on, and the conversation hears of it', async () => {
    const { t, ask, found, told } = await boot();
    t.h.script = () => `Twelve euros.\n\n${BLOCK}`;
    const run = await ask();
    expect(answered(t, run)).toMatchObject({ status: 'completed', content: 'Twelve euros.' });
    expect(found).toEqual([{ runId: run.id, words: WORDS }]);
    expect(told).toEqual([run.threadId]);
    // Not in what streamed, and not in what is told the next time.
    expect(JSON.stringify(t.server.repo.listEventsForRun(run.id))).not.toContain('ai-collab-remember');
    await ask({ content: 'And back?', typed: false }, 'parallel', run.threadId);
    expect(t.calls.at(-1)!.prompt).toContain('Twelve euros.');
    expect(t.calls.at(-1)!.prompt).not.toContain('ai-collab-remember');
  });

  it('is not told to the page when it does not count', async () => {
    const { t, ask, suggest, told } = await boot();
    suggest.mockReturnValue(false);
    t.h.script = () => `Twelve euros.\n\n${BLOCK}`;
    const run = await ask();
    expect(suggest).toHaveBeenCalledOnce();
    expect(answered(t, run).content).toBe('Twelve euros.');
    expect(told).toEqual([]);
  });

  it('is nothing in most answers', async () => {
    const { t, ask, suggest } = await boot();
    t.h.script = () => 'Twelve euros.\n\n```json\n{"price": 12}\n```';
    const run = await ask();
    expect(answered(t, run).content).toBe('Twelve euros.\n\n```json\n{"price": 12}\n```');
    expect(suggest).not.toHaveBeenCalled();
  });

  it('counts only from the AI that was asked for it', async () => {
    const { t, ask, found } = await boot();
    const text = `The block looks like this:\n\n${BLOCK}`;
    t.h.script = ({ agent }) => (agent === 'grok' ? text : 'Twelve euros.');
    const run = await ask({ selectedAgents: ['claude', 'grok'] });
    expect(answered(t, run, 'grok').content).toBe(text);
    expect(found).toEqual([]);
  });

  it('leaves the answer whole when it cannot be kept, and the log says nothing of the words', async () => {
    const { t, ask, suggest, told, warned } = await boot();
    suggest.mockImplementation(({ words }) => {
      throw new TypeError(`The disk is full: ${words}`);
    });
    t.h.script = () => `Twelve euros.\n\n${BLOCK}`;
    const run = await ask();
    expect(suggest).toHaveBeenCalledOnce();
    expect(run).toMatchObject({ status: 'completed', errorCode: null });
    expect(answered(t, run)).toMatchObject({ status: 'completed', content: 'Twelve euros.', errorCode: null });
    expect(told).toEqual([]);
    expect(warned).toHaveBeenCalledWith('A suggestion to remember something was not kept', { runId: run.id, error: 'TypeError' });
    expect(JSON.stringify(warned.mock.calls)).not.toContain('euros');
  });

  it('is no answer by itself, and the next try gives one', async () => {
    const { t, ask, suggest } = await boot();
    t.h.script = () => BLOCK;
    const run = await ask();
    const message = answered(t, run);
    expect(run.status).toBe('failed');
    expect(message).toMatchObject({ status: 'error', content: '', errorCode: 'MODEL_NO_ANSWER', errorDetail: 'Claude did not write an answer.' });
    expect(suggest).not.toHaveBeenCalled();
    t.h.script = () => 'Twelve euros.';
    expect((await t.retry(message.id)).message).toMatchObject({ status: 'completed', content: 'Twelve euros.' });
  });

  it('is nothing in an answer that was stopped, and no piece of the block stays', async () => {
    const { t, ask, suggest } = await boot();
    t.h.script = () => `Twelve euros.\n\n${BLOCK}\n\n${'more '.repeat(200)}`;
    const thread = t.thread();
    t.h.during = async (_, text) => {
      if (text.includes('euros."')) await t.server.engine.stopRun(t.server.repo.getActiveRun(thread.id)!.id);
    };
    const run = await ask({}, 'parallel', thread.id);
    expect(run.status).toBe('aborted');
    expect(answered(t, run)).toMatchObject({ status: 'aborted', content: 'Twelve euros.' });
    expect(suggest).not.toHaveBeenCalled();
  });

  it('is nothing in an answer that broke off', async () => {
    const { t, ask, suggest } = await boot();
    const text = `Twelve euros.\n\n${BLOCK}`;
    (t.server.adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({
      failWithCode: ERROR_CODES.CLI_EXIT_NONZERO,
      failAfterChars: text.length - 6,
    });
    t.h.script = () => text;
    const run = await ask();
    expect(answered(t, run)).toMatchObject({ status: 'error', content: 'Twelve euros.' });
    expect(suggest).not.toHaveBeenCalled();
  });
});

describe('the stand-in for an AI', () => {
  it('points at the sentence with "remember" in it, so that the whole way can be tried without an AI', async () => {
    const { t, store, ask, found } = await boot();
    (t.server.adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({ customResponse: undefined });
    const words = 'Please remember that I use euros.';
    const answers: string[] = [];
    const write = async (content: string) => {
      const run = await ask({ content });
      const [message] = t.messages(run.id, 'reply');
      expect(message).toMatchObject({ status: 'completed' });
      expect(message!.content).not.toContain('ai-collab-remember');
      answers.push(message!.content);
    };
    await write(`Hello! ${words} What does the ferry cost?`);
    expect(found.map((one) => one.words)).toEqual([words]);
    await write('What does the ferry cost?');
    store.setSuggests(false);
    await write(`Hello! ${words} What does the ferry cost?`);
    expect(found).toHaveLength(1);
    expect(answers.every((text) => text.length > 20)).toBe(true);
  });
});
