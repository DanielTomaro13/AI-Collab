import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tokensOf } from '../src/server/linked/fit.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { instructionBytes } from '../src/server/orchestrator/turn-instructions.js';
import { readRunLinked, type MessageStage } from '../src/shared/linked.js';
import { MEMORY_LIMITS } from '../src/shared/memory.js';
import type { LinkedId, ProviderId } from '../src/shared/types.js';
import { bootChanges } from './changes-engine.js';
import { AGENTS, bootEngine, closeAll, type Call } from './engine-harness.js';
import { STUDY, type LinkedInput } from './linked-harness.js';

/** What is remembered takes its room from the conversation, and a small linked AI gets only a little of it. */

/** One argument of a program may be much longer on a Mac. The tests hold the short limit of Linux on every system. */
const realPlatform = vi.hoisted(() => {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  return real;
});
Object.defineProperty(process, 'platform', { value: realPlatform });

afterEach(closeAll);

type App = Awaited<ReturnType<typeof bootEngine>>;

/** As much as one AI can get, every line as long as it may be. */
function fill(t: Pick<App, 'server'>, letter: string, agent: ProviderId | null = null): void {
  const store = new MemoryStore(t.server.repo.db);
  for (let n = 0; n < MEMORY_LIMITS.perAi / MEMORY_LIMITS.line; n += 1) {
    store.save(`line-${String(n).padStart(4, '0')}`, { text: `${n} `.padEnd(MEMORY_LIMITS.line, letter), agent, basedOn: null });
  }
}

const linesIn = ({ system }: Pick<Call, 'system'>) => system.match(/^- (?:For you alone: )?\d+ /gm)?.length ?? 0;

describe('the one argument of a program', () => {
  /** Linux takes 128 KiB as one argument of a program. The app stays under this, for the rest that it says itself. */
  const FOR_ITSELF = 116 * 1024;
  // Three bytes for each letter, so that the bytes are what counts.
  const WIDE = '\u6587';

  it.each(['parallel', 'council', 'relay', 'collaborate'] as const)('stays short enough with everything that can be remembered: %s', async (mode) => {
    const t = await bootEngine({ env: { CONTEXT_BUDGET_TOKENS: '60000' } });
    const configured = t.server.adapters.getConfiguredTransport.bind(t.server.adapters);
    t.server.adapters.getConfiguredTransport = (id) => (id === 'antigravity' ? 'cli-oneshot' : configured(id));
    const { id } = t.thread({ planCheck: 'never' });
    t.h.script = ({ phase, prompt }) => (phase === 'direct' && !prompt.includes('NOW') ? WIDE.repeat(14_000) : undefined);
    for (let i = 0; i < 4; i += 1) await t.finish((await t.start(id, 'parallel', { content: 'More', selectedAgents: ['claude'] })).id);

    const longest = async () => {
      t.calls.length = 0;
      const relayConfig = AGENTS.map((agentId) => ({ agentId, role: 'Writer' })).reverse();
      expect((await t.finish((await t.start(id, mode, { content: 'NOW', relayConfig })).id)).status).toBe('completed');
      const mine = t.calls.filter(({ agent, prompt }) => agent === 'antigravity' && prompt.includes('NOW'));
      return Math.max(...mine.map(({ system, prompt }) => Buffer.byteLength(system) + Buffer.byteLength(prompt)));
    };
    fill(t, WIDE);
    const whole = await longest();
    expect(t.calls.filter(({ agent }) => agent === 'antigravity').every((call) => linesIn(call) === 15)).toBe(true);
    expect(whole).toBeLessThan(FOR_ITSELF);
    expect(whole).toBeGreaterThan(80 * 1024);
  });

  it('leaves room for the texts of a folder only behind the lines', async () => {
    const t = await bootChanges();
    t.withoutTools('antigravity');
    for (let i = 0; i < 10; i += 1) fs.writeFileSync(path.join(t.projectDir, `long${i}.txt`), `${'\u00fc'.repeat(6000)}\n`);
    vi.spyOn(t.server.adapters, 'getConfiguredTransport').mockReturnValue('cli-oneshot');
    fill(t, WIDE);
    const content = `USER_PROMPT ${'x'.repeat(90_000)}`;
    const run = await t.start(t.conversation().id, 'parallel', { selectedAgents: ['antigravity'], content });
    expect((await t.finish(run.id)).status).toBe('completed');
    const [call] = t.of('direct', 'antigravity');
    expect(linesIn(call!)).toBe(15);
    expect(call!.prompt.match(/\u00fc/g)!.length).toBeGreaterThan(1000);
    const lines = Buffer.byteLength(new MemoryStore(t.server.repo.db).lines().map(({ text }) => text).join('\n'));
    expect(Buffer.byteLength(call!.prompt) + lines).toBeLessThan(FOR_ITSELF);
  });

  it('counts the lines of the agent that gets the most of them', () => {
    const standing = (agent: ProviderId) => (agent === 'grok' ? WIDE.repeat(100) : 'short');
    expect(instructionBytes(undefined, AGENTS, standing)).toBe(300);
    expect(instructionBytes(undefined, ['claude'], standing)).toBe(5);
    expect(instructionBytes(undefined, AGENTS)).toBe(0);
  });
});

describe('the room of the conversation', () => {
  it('gives up what the lines take, and nothing when there are none', async () => {
    const kept = async (remember: boolean) => {
      const t = await bootEngine({ env: { CONTEXT_BUDGET_TOKENS: '3000' } });
      if (remember) fill(t, 'x');
      const { id } = t.thread({ briefMd: 'BRIEF '.repeat(200) });
      t.h.script = () => `ANSWER ${'word '.repeat(350)}`;
      for (let i = 0; i < 6; i += 1) await t.finish((await t.start(id, 'parallel', { selectedAgents: ['claude'] })).id);
      const { system, prompt } = t.of('direct', 'claude').at(-1)!;
      return { size: system.length + prompt.length, answers: prompt.match(/ANSWER/g)!.length };
    };
    const [before, after] = [await kept(false), await kept(true)];
    expect(after.answers).toBeLessThan(before.answers);
    expect(after.size).toBeLessThan(before.size + 800);
  });
});

describe('a linked AI', () => {
  const sized = (context: number): LinkedInput => ({ ...STUDY, settings: { ...STUDY.settings, context } });

  /** Asks it with everything that can be remembered, and gives what it was told and what the page says is missing. */
  async function ask(context: number, letter = 'x') {
    const t = await bootEngine({ linked: [sized(context)], onlyLinked: true });
    fill(t, letter);
    const id = STUDY.id as LinkedId;
    const run = await t.finish((await t.start(t.thread().id, 'parallel', { selectedAgents: [id] })).id);
    expect(run.status).toBe('completed');
    const [call] = t.of('direct', id);
    const room = t.server.adapters.roomOf(id, 'fast')!;
    const block = /<standing_notes>[^]*asks what you know\./.exec(call!.system)?.[0] ?? '';
    const stages = t.events(run.id, 'message.stage').map(({ payload }) => (payload as unknown as MessageStage).missed);
    return { call: call!, room, block, missed: readRunLinked(run)[id]?.missed, stages };
  }

  it.each([2_000, 8_000])('with %i tokens gets a tenth of its room at most, and the page says that notes are missing', async (context) => {
    const { call, room, block, missed, stages } = await ask(context);
    expect(linesIn(call)).toBeLessThan(15);
    expect(tokensOf(block)).toBeLessThanOrEqual(room * MEMORY_LIMITS.smallRoomShare);
    expect(tokensOf(call.system) + tokensOf(call.prompt)).toBeLessThanOrEqual(room);
    expect(call.prompt).toContain('USER_PROMPT');
    expect(missed).toEqual(['notes']);
    expect(stages).toEqual([['notes']]);
  });

  it('gets every line when it has the room, and nothing is said about it', async () => {
    const { call, missed, stages } = await ask(64_000);
    expect(linesIn(call)).toBe(15);
    expect(missed).toBeUndefined();
    expect(stages).toEqual([]);
  });

  it('takes nothing of the room of the four', async () => {
    const promptOf = async (linked: LinkedInput[]) => {
      const t = await bootEngine({ linked, env: { CONTEXT_BUDGET_TOKENS: '3000' } });
      fill(t, 'x', linked.length > 0 ? STUDY.id! : 'grok');
      const { id } = t.thread();
      t.h.script = () => `ANSWER ${'word '.repeat(350)}`;
      const agents: ProviderId[] = ['claude', ...(linked.length > 0 ? [STUDY.id as LinkedId] : [])];
      for (let i = 0; i < 6; i += 1) await t.finish((await t.start(id, 'parallel', { selectedAgents: ['claude'] })).id);
      await t.finish((await t.start(id, 'parallel', { selectedAgents: agents })).id);
      return t.of('direct', 'claude').at(-1)!.prompt.replace(/[0-9a-f]{32}/g, 'NONCE');
    };
    expect(await promptOf([STUDY])).toBe(await promptOf([]));
  });
});
