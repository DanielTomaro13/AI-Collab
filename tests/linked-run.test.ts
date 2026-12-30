import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { permitsOf } from '../src/server/linked/permit.js';
import { readAddress } from '../src/server/linked/place.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import type { ProvidersAnswer } from '../src/shared/linked.js';
import { KINDS } from './asking-harness.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { addLinked } from './linked-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

/** The whole app, with linked AIs that are asked over the network of this computer. */

const KEY = 'example-key-0123456789';
let home: StandInChat;
let company: StandInChat;
beforeEach(async () => {
  home = await startStandInChat({ answer: 'The sea is calm today.' });
  company = await startStandInChat({ answer: `Here is ${KEY}, and the sea is warm.` });
});
afterEach(async () => {
  await closeAll();
  await home.close();
  await company.close();
});

async function boot() {
  const t = await bootEngine({ env: { AI_COLLAB_DEFAULT_TRANSPORT: 'cli', LOG_LEVEL: 'debug' } });
  const { config, repo } = t.server;
  const link = (kind: keyof typeof KINDS, server: StandInChat, key?: string): LinkedAi => {
    const { address } = readAddress(server.url + (kind === 'ollama' ? '' : '/v1'));
    const place = kind === 'company' ? 'company' : 'this-mac';
    const ai = addLinked(repo.db, { ...KINDS[kind], place, address });
    permitsOf(config.dataDir).write(ai.id, { address, place, ...(key ? { key } : {}) });
    return ai;
  };
  const study = link('ollama', home);
  const cloud = link('company', company, KEY);
  return { ...t, study, cloud };
}

describe('a run with linked AIs', () => {
  it('has the answers of both, what they used and cost, and a key only in its own file', async () => {
    const t = await boot();
    const thread = t.thread();
    const run = await t.start(thread.id, 'parallel', { selectedAgents: [t.study.id, t.cloud.id], content: 'How is the sea?' });
    expect((await t.finish(run.id)).status).toBe('completed');
    const answers = t.messages(run.id).filter(({ role }) => role === 'assistant');
    const of = (ai: LinkedAi) => answers.find(({ agentId }) => agentId === ai.id)!;
    expect(of(t.study)).toMatchObject({ status: 'completed', content: 'The sea is calm today.' });
    expect(of(t.cloud)).toMatchObject({ status: 'completed', content: 'Here is [REDACTED], and the sea is warm.' });
    expect(of(t.cloud).estimatedCostUsd).toBeGreaterThan(0);
    expect(of(t.study).estimatedCostUsd ?? 0).toBe(0);
    expect(home.asked.some(({ headers }) => headers.authorization)).toBe(false);
    expect(company.questions()[0]!.headers.authorization).toBe(`Bearer ${KEY}`);

    company.habit = 'bad-key';
    const refused = await t.start(thread.id, 'parallel', { selectedAgents: [t.cloud.id], content: 'And tomorrow?' });
    await t.finish(refused.id);
    const { linked } = (await t.api<ProvidersAnswer>('/api/providers/health')).body;
    expect(linked!.ais.map(({ state }) => state)).toEqual(['ready', 'key']);

    const seen = await Promise.all(['/api/providers/health', '/api/usage', '/api/access', `/api/threads/${thread.id}`].map(async (route) => JSON.stringify((await t.api(route)).body)));
    seen.push(await (await fetch(`${t.server.baseUrl}/api/threads/${thread.id}/export`)).text());
    seen.push(JSON.stringify([...t.events(run.id, 'message.delta'), ...t.server.repo.listEventsForRun(refused.id)]));
    for (const text of seen) expect(text).not.toContain(KEY.slice(0, 14));
    expect(seen.at(-2)).toContain('the sea is warm');
    await t.close();
    const files = fs.readdirSync(t.root, { recursive: true, withFileTypes: true }).filter((one) => one.isFile());
    const withKey = files.map((one) => path.join(one.parentPath, one.name)).filter((file) => fs.readFileSync(file).includes(KEY.slice(0, 14)));
    expect(files.length).toBeGreaterThan(2);
    expect(withKey.map((file) => path.basename(file))).toEqual([expect.stringContaining('cloud00001')]);
  });

  it('ends within a second at the server when the owner stops it', async () => {
    const t = await boot();
    home.pieceMs = 50;
    home.answer = 'The sea is calm today. '.repeat(50);
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [t.study.id], content: 'How is the sea?' });
    await t.waitFor(() => home.questions().length > 0, 'the question');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await t.api(`/api/runs/${run.id}/stop`, 'POST', {})).status).toBeLessThan(300);
    await expect.poll(() => home.asked.at(-1)!.wasStopped).toBe(true);
    await t.finish(run.id);
    const [answer] = t.messages(run.id).filter(({ role }) => role === 'assistant');
    expect(answer!.content).toMatch(/^The sea is calm/);
    expect(answer!.status).not.toBe('completed');
  });
});
