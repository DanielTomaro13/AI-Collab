import { afterEach, describe, expect, it } from 'vitest';
import { LinkedAdapter } from '../src/server/linked/adapter.js';
import { permitsOf } from '../src/server/linked/permit.js';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { goneHealth, readRunLinked } from '../src/shared/linked.js';
import type { LinkedId, RunMode } from '../src/shared/types.js';
import { QUICK } from './asking-harness.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { STUDY, type LinkedInput } from './linked-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

/** From the question of the owner to a server on this computer and back, with nothing left out between them. */

let chat: StandInChat;
afterEach(async () => {
  await closeAll();
  await chat.close();
});

/** The engine with linked AIs that a stand-in for Ollama answers for. */
async function bootWhole(linked: readonly LinkedInput[]) {
  chat = await startStandInChat({ answer: ({ question }) => `ANSWER to ${question.length} signs` });
  const t = await bootEngine({ linked: linked.map((input) => ({ ...input, address: chat.url })), onlyLinked: true });
  const { config, db, adapters } = t.server;
  for (const { id } of t.linked) {
    permitsOf(config.dataDir).write(id, { address: chat.url, place: 'this-mac' });
    const adapter = new LinkedAdapter(id, {
      db,
      dataDir: config.dataDir,
      contextBudgetTokens: config.contextBudgetTokens,
      health: goneHealth,
      limits: QUICK,
    });
    (adapters.getAdapter(id) as MockProviderAdapter).streamTurn = adapter.streamTurn.bind(adapter);
  }
  const thread = t.thread({ planCheck: 'never' });
  return {
    ...t,
    async ask(mode: RunMode, content = 'How is the sea?') {
      const run = await t.start(thread.id, mode, { selectedAgents: t.linked.map(({ id }) => id), content });
      return t.finish(run.id);
    },
  };
}
const TINY: LinkedInput = { ...STUDY, id: 'own:tiny000001', name: 'Tiny', settings: { ...STUDY.settings, context: 4_096 } };
const SECOND: LinkedInput = { ...STUDY, id: 'own:second0001', name: 'Second' };

describe('a question to an own computer', () => {
  it('is asked again with less when the server counts more, and fits at once the next time', async () => {
    const t = await bootWhole([TINY]);
    chat.context = 4_096;
    chat.answer = 'word '.repeat(700);
    for (let i = 0; i < 2; i += 1) await t.ask('parallel', `Question ${i}`);
    chat.countsTimes = 2.6;
    chat.asked.length = 0;
    const run = await t.ask('parallel', 'And now?');
    expect(run.status).toBe('completed');
    const sizes = chat.questions().map(({ question }) => question.length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes).toEqual(sizes.toSorted((a, b) => b - a));
    expect(readRunLinked(run)[TINY.id as LinkedId]?.missed).toEqual(['older']);
    chat.asked.length = 0;
    expect((await t.ask('parallel', 'And then?')).status).toBe('completed');
    expect(chat.questions()).toHaveLength(1);
  });

  it('works in every way, and nothing of it says who else is linked where', async () => {
    const t = await bootWhole([STUDY, SECOND]);
    for (const mode of ['parallel', 'relay', 'council', 'collaborate'] as const) {
      const run = await t.ask(mode);
      expect([mode, run.status]).toEqual([mode, 'completed']);
    }
    const sent = JSON.stringify(chat.questions().map(({ body }) => body));
    expect(sent).not.toMatch(/own:|127\.0\.0\.1/);
    // Both live on one computer, so they take turns.
    expect(chat.mostAtOnce).toBe(1);
  });

  it('takes no longer for many thoughts than for many words', async () => {
    const t = await bootWhole([STUDY]);
    const adapter = t.server.adapters.getAdapter(STUDY.id!) as MockProviderAdapter;
    const took = async (type: 'thinking_delta' | 'text_delta'): Promise<number> => {
      adapter.streamTurn = async function* () {
        yield { type: 'init', provider: STUDY.id!, transport: 'linked', model: 'small:8b' };
        for (let i = 0; i < 60_000; i += 1) yield { type, text: 'I think so. ' };
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'done', fullText: 'Done.', thinking: '', durationMs: 1 };
      };
      const began = performance.now();
      expect((await t.ask('parallel')).status).toBe('completed');
      return performance.now() - began;
    };
    expect(await took('thinking_delta')).toBeLessThan(2 * (await took('text_delta')) + 1_000);
  });
});
