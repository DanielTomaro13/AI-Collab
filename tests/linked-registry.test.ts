import { once } from 'node:events';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWN_PORTS } from '../src/server/connections/safe-fetch.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import { KINDS, openDesk, registryOf, type Desk } from './asking-harness.js';
import { FREE, removeLinked } from './linked-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

const KEY = 'example-key-0123456789';
const ANSWER = 'The sea is calm today.';

let server: StandInChat;
let desk: Desk;
beforeEach(async () => {
  server = await startStandInChat({ answer: ANSWER });
  desk = openDesk();
});
afterEach(async () => {
  vi.restoreAllMocks();
  desk.close();
  await server.close();
});

const link = (kind: keyof typeof KINDS): LinkedAi =>
  desk.link(KINDS[kind], server.url + (kind === 'ollama' ? '' : '/v1'), kind === 'company' ? KEY : undefined).ai;
const looks = () => server.asked.filter(({ path: at }) => at === '/api/version' || at === '/v1/models');

describe('how a linked AI is', () => {
  const setup = () => {
    const { registry, ask, logs } = registryOf(desk);
    return { registry, ask, logs, stateOf: async (ai: LinkedAi, look = false) => (await registry.getHealth(ai.id, look)).linked?.state };
  };

  it('is seen by one short look, which counts for everybody on that computer and for some time', async () => {
    const { registry, stateOf } = setup();
    const ais = [link('ollama'), desk.link({ ...KINDS.ollama, id: 'own:second0001', name: 'Second' }, server.url).ai];
    expect(await Promise.all(ais.map((ai) => stateOf(ai)))).toEqual(['ready', 'ready']);
    await registry.linkedAnswer();
    expect(looks()).toHaveLength(1);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 46_000);
    await stateOf(ais[0]!);
    expect(looks()).toHaveLength(2);
    // Whoever wants to know it anew does not get the old answer.
    registry.resetCircuit(ais[0]!.id);
    await stateOf(ais[0]!);
    expect(looks()).toHaveLength(3);
    // Now means now.
    await registry.getLinkedHealth(true);
    expect(looks()).toHaveLength(4);
    expect(server.questions()).toEqual([]);
  });

  it('is asked in the way of each program, and any answer means that it is there', async () => {
    const { stateOf } = setup();
    server.key = KEY;
    expect(await stateOf(link('program'))).toBe('ready');
    expect(looks()).toMatchObject([{ path: '/v1/models' }]);
  });

  it('is looked at again soon after it did not answer, and nobody waits long for that', async () => {
    const { stateOf } = setup();
    const silent = net.createServer().listen(0, '127.0.0.1');
    await once(silent, 'listening');
    const { ai } = desk.link(KINDS.ollama, `http://127.0.0.1:${(silent.address() as AddressInfo).port}`);
    const began = Date.now();
    expect(await stateOf(ai)).toBe('away');
    expect(Date.now() - began).toBeLessThan(4_000);
    const { port } = silent.address() as AddressInfo;
    silent.close();
    await server.close();
    server = await startStandInChat({ port });
    expect(await stateOf(ai)).toBe('away');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 11_000);
    expect(await stateOf(ai)).toBe('ready');
  });

  it('never tells a company that somebody is there', async () => {
    const { registry, stateOf } = setup();
    const ai = link('company');
    expect([await stateOf(ai), await stateOf(ai, true)]).toEqual(['ready', 'ready']);
    await registry.getLinkedHealth(true);
    expect((await registry.isUsable(ai.id)).ok).toBe(true);
    expect(server.asked).toEqual([]);
  });

  it('is away when it does not answer, can be asked all the same, and is back at once', async () => {
    const { registry, ask, stateOf } = setup();
    const ai = link('ollama');
    await server.close();
    expect(await stateOf(ai)).toBe('away');
    expect(await registry.getHealth(ai.id)).toMatchObject({ ready: true, linked: { state: 'away' } });
    expect(await registry.isUsable(ai.id)).toEqual({ ok: true });
    for (let n = 0; n < 6; n += 1) expect((await ask(ai)).error).toMatchObject({ code: 'AI_AWAY' });
    expect(registry.peekCircuit(ai.id)).toEqual({ allowed: true, state: 'closed' });
    server = await startStandInChat({ answer: ANSWER, port: Number(new URL(ai.address!).port) });
    expect((await ask(ai)).text).toBe(ANSWER);
    // The answer says it, without another look.
    expect(await stateOf(ai)).toBe('ready');
    expect(looks()).toEqual([]);
  });

  it('says that it was switched off, or is not linked on this Mac, and is then not looked at', async () => {
    const { registry, ask, stateOf } = setup();
    const ai = link('ollama');
    desk.permits.remove(ai.id);
    expect(await stateOf(ai)).toBe('not_here');
    expect(await registry.isUsable(ai.id)).toMatchObject({ ok: false, code: 'AI_NOT_LINKED' });
    desk.db.run('UPDATE linked_ais SET is_on = 0 WHERE id = ?', ai.id);
    expect(await stateOf(ai)).toBe('off');
    expect((await ask(ai)).events).toEqual([{ type: 'error', code: 'AI_NOT_LINKED', message: 'Study is switched off.', retryable: false }]);
    removeLinked(desk.db, ai.id);
    expect((await ask(ai)).error).toMatchObject({ code: 'AI_NOT_LINKED', message: 'Study is not linked any more.' });
    expect(server.asked).toEqual([]);
  });
});

describe('an own computer', () => {
  it('never rests, whatever its answers were', async () => {
    const { registry, ask } = registryOf(desk);
    const ai = link('ollama');
    server.habit = 'breaks-off';
    for (let n = 0; n < 6; n += 1) expect((await ask(ai, { userInitiated: false })).error).toMatchObject({ code: 'API_UPSTREAM_ERROR' });
    expect(desk.db.get('SELECT * FROM provider_circuit_state WHERE provider = ?', ai.id)).toBeUndefined();
    expect((await registry.getHealth(ai.id)).linked!.state).toBe('ready');
    server.habit = null;
    expect((await ask(ai, { userInitiated: false })).text).toBe(ANSWER);
  });

  it('is not even asked with a picture that it cannot see', async () => {
    const { ask } = registryOf(desk);
    const attachments = [{ id: 'a', messageId: 'm', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1, storagePath: '/nowhere.png', createdAt: 0 }];
    expect((await ask(link('ollama'), { request: { attachments } })).events).toEqual([
      { type: 'error', code: 'PROVIDER_UNAVAILABLE', message: 'Study cannot look at pictures.', retryable: false },
    ]);
  });
});

describe('a company', () => {
  const setup = () => {
    const ai = link('company');
    const { registry, ask } = registryOf(desk);
    const state = async () => (await registry.getHealth(ai.id)).linked!;
    return { ai, registry, ask: (more = {}) => ask(ai, more), state };
  };

  it('that refuses the key rests until the owner asks again', async () => {
    const { ask, state } = setup();
    server.habit = 'bad-key';
    expect((await ask()).error).toMatchObject({ code: 'API_AUTH_INVALID' });
    expect((await state()).state).toBe('key');
    const byItself = await ask({ userInitiated: false });
    expect([byItself.error!.message, server.asked.length]).toEqual([expect.any(String), 1]);
    server.habit = null;
    expect((await ask()).text).toBe(ANSWER);
    expect((await state()).state).toBe('ready');
  });

  it('without credit rests, but not for the owner, who may just have topped it up', async () => {
    const { ask, state } = setup();
    server.habit = 'no-credit';
    expect((await ask()).error).toMatchObject({ code: 'API_QUOTA_EXCEEDED' });
    expect(await state()).toMatchObject({ state: 'no_credit' });
    expect((await ask({ userInitiated: false })).error).toMatchObject({ code: 'API_QUOTA_EXCEEDED' });
    expect(server.asked).toHaveLength(1);
    server.habit = null;
    expect((await ask()).text).toBe(ANSWER);
    expect((await state()).state).toBe('ready');
  });

  it('that breaks off again and again rests for a while', async () => {
    const { ask, state } = setup();
    server.habit = 'breaks-off';
    for (let n = 0; n < 5; n += 1) await ask();
    expect(await state()).toMatchObject({ state: 'rest', untilMs: expect.any(Number) });
    const asked = server.asked.length;
    expect((await ask()).error).toMatchObject({ retryable: false });
    expect(server.asked).toHaveLength(asked);
  });

  it('does not rest because of one question, a picture, the owner or a limit', async () => {
    const { ask, state, ai } = setup();
    server.habit = 'too-long';
    for (let n = 0; n < 4; n += 1) await ask();
    server.habit = null;
    server.refuses = () => ({ status: 400, body: { error: { message: 'Image input is not supported' } } });
    for (let n = 0; n < 4; n += 1) expect((await ask()).error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    server.refuses = null;
    for (let n = 0; n < 4; n += 1) await ask({ request: { maxBudgetUsd: 0 } });
    for (let n = 0; n < 4; n += 1) await ask({ request: { signal: AbortSignal.abort() } });
    server.pieceMs = 20;
    const off = ask();
    await expect.poll(() => server.questions().length, { interval: 5 }).toBeGreaterThan(8);
    desk.db.run('UPDATE linked_ais SET is_on = 0 WHERE id = ?', ai.id);
    expect((await off).error).toMatchObject({ code: 'ACCESS_LOWERED' });
    desk.db.run('UPDATE linked_ais SET is_on = 1 WHERE id = ?', ai.id);
    expect((await state()).state).toBe('ready');
  });

  it('is never asked where nothing may be spent, nor with a picture that it cannot see', async () => {
    const { ai, ask } = setup();
    expect((await ask({ neverPaid: true })).error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'Cloud Example may cost money, so it does not answer here by itself.' });
    const price = JSON.stringify(FREE.settings!.price);
    desk.db.run("UPDATE linked_ais SET settings_json = json_set(settings_json, '$.price', json(?)) WHERE id = ?", price, ai.id);
    expect((await ask({ neverPaid: true })).error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'Cloud Example answers at a company, so it does not answer here by itself.' });
    const attachments = [{ id: 'a', messageId: 'm', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1, storagePath: '/nowhere.png', createdAt: 0 }];
    expect((await ask({ request: { attachments } })).error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'Cloud Example cannot look at pictures.' });
    expect(server.asked).toEqual([]);
  });
});

describe('a question through the registry', () => {
  it('takes along what the project says and how to change files, also when it has to be shorter', async () => {
    const { ask } = registryOf(desk);
    const ai = link('ollama');
    server.refuses = ({ question }) => (question.includes('long') ? { status: 400, body: { error: 'the prompt is longer than the context length' } } : null);
    const request = {
      prompt: 'A long question?',
      projectText: 'PROJECT.md says: be kind.',
      changeRules: 'Write a file in a block.',
      shorter: () => ({ systemPrompt: 'Be brief.', prompt: 'A question?', projectText: 'PROJECT.md says less.' }),
    };
    expect((await ask(ai, { request })).text).toBe(ANSWER);
    const sent = server.questions().map(({ system, question }) => `${system}\n${question}`);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/be kind/);
    expect(sent[1]).toMatch(/says less/);
    for (const one of sent) expect(one).toContain('Write a file in a block.');
  });

  it('never goes to the app itself', async () => {
    const ai = link('ollama');
    const { ask } = registryOf(desk, { PORT: new URL(server.url).port });
    const { error } = await ask(ai);
    OWN_PORTS.delete(Number(new URL(server.url).port));
    expect(error).toMatchObject({ code: 'AI_NOT_LINKED' });
    expect(server.asked).toEqual([]);
  });
});

describe('the key of a company', () => {
  it('is after good and bad answers in no log, no event, no copy of the database and no file but its own', async () => {
    const { ask, registry, logs } = registryOf(desk);
    const ai = link('company');
    const told: unknown[] = [];
    server.answer = `I was sent ${KEY}. ${ANSWER}`;
    for (const habit of [null, 'bad-key', 'error-inside', 'breaks-off', 'no-credit', 'refuses-fields', 'busy'] as const) {
      server.habit = habit;
      told.push(await ask(ai), await registry.getLinkedHealth(true), await registry.linkedAnswer());
      registry.resetCircuit(ai.id);
    }
    server.habit = null;
    server.refuses = () => ({ status: 500, body: { error: { message: `Bearer ${KEY} is ${Buffer.from(KEY).toString('base64')}` } } });
    told.push(await ask(ai));
    expect(server.asked.length).toBeGreaterThan(7);
    expect(server.asked.every(({ headers }) => headers.authorization === `Bearer ${KEY}`)).toBe(true);

    const parts = [KEY, KEY.slice(0, 14), Buffer.from(KEY).toString('base64')];
    const nowhere = (what: string, text: string) => parts.forEach((part) => expect(text.includes(part), `${what}: ${part}`).toBe(false));
    nowhere('events', JSON.stringify(told));
    nowhere('log', logs.join('\n'));
    nowhere('rows', JSON.stringify(new LinkedStore(desk.db).all()));
    const files = fs.readdirSync(desk.dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile());
    const withKey = files.map((one) => path.join(one.parentPath, one.name)).filter((file) => fs.readFileSync(file).includes(KEY));
    expect(withKey.map((file) => path.basename(file))).toEqual([expect.stringContaining('cloud00001')]);
  });
});
