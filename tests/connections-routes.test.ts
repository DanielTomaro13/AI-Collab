import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStore } from '../src/server/connections/store.js';
import type { CallRow, ConnectionRecord, NewCall } from '../src/server/connections/types.js';
import { callDigest } from '../src/server/connections/digest.js';
import { newDeviceCode } from '../src/server/security/owner-yes.js';
import type { AnswerResult, ConnectionsOverview, ToolCallDetail } from '../src/shared/connections.js';
import type { ThreadSSEEvent } from '../src/shared/types.js';
import { connect, SEARCH, type ConnectOptions } from './connections-harness.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { Phone } from './signed-in-phone.js';

type Server = Awaited<ReturnType<typeof bootEngine>>;

let t: Server;
let store: ConnectionStore;
let phone: Phone;
let thread: string;
beforeEach(async () => {
  t = await bootEngine();
  store = new ConnectionStore(t.server.db);
  phone = await new Phone(t, 'My phone').setUp();
  thread = t.thread().id;
});
afterEach(async () => {
  vi.useRealTimers();
  await closeAll();
});

const add = (o?: ConnectOptions): ConnectionRecord => connect(t.server.db, o);
let count = 0;
/** A step that waits for a yes, without an agent behind it. */
function waitingCall(connection: ConnectionRecord, over: Partial<NewCall> = {}): CallRow {
  const args = { title: 'Offsite \u202egnp', nested: { a: [1] }, content: 'x'.repeat(100) };
  const tool = connection.tools.find(({ name }) => name === 'create-page')!;
  const id = `call-${(count += 1)}`;
  store.insertCall({
    id, threadId: thread, runId: 'run-1', messageId: 'message-1', agentId: 'claude', connectionId: connection.id, connectionName: connection.name,
    tool: tool.name, title: tool.title, looks: false, argsJson: JSON.stringify(args), digest: callDigest(connection.id, tool, args), state: 'waiting', askedBecause: 'rule',
    askedAt: count, untilAt: Date.now() + 60_000, ...over,
  });
  return store.call(id)!;
}

describe('the list of connections', () => {
  it('says what there is, and never where it leads', async () => {
    const { id } = add({ rules: { search: 'free' }, agents: ['claude'], url: 'https://notes.example.com/secret-path/mcp' });
    const text = JSON.stringify(await phone.overview());
    expect(text).not.toContain('example.com');
    expect(await phone.overview()).toMatchObject({
      connections: [{ id, name: 'Notes', kind: 'web', isOn: true, problem: null, agents: ['claude'], tools: [{ name: 'search', rule: 'free', looks: true }, { name: 'create-page', rule: 'off' }] }],
      yesKey: { credentialId: phone.device.key.credentialId },
      waiting: [],
    });
    expect((await phone.overview()).connections[0]).not.toHaveProperty('isOnHere');
    expect(Object.keys((await phone.overview()).agents).sort()).toEqual(['antigravity', 'claude', 'codex', 'grok']);
  });

  it('knows no key of a device that was set up at another address', async () => {
    t.server.repo.setYesKey(phone.sessionId, { ...phone.device.key, rpId: 'test.ts.net' });
    add();
    expect((await phone.overview('new')).yesKey).toBeNull();
    expect((await phone.overview('new')).connections[0]).toEqual(expect.not.objectContaining({ challenge: expect.anything() }));
  });

  it('says by which name the library calls each of them', async () => {
    add({ name: 'Team mail' });
    add({ name: 'Pages at work', service: 'notion' });
    expect((await phone.overview()).connections.map(({ service }) => service)).toEqual(['teammail', 'notion']);
  });

  it('is not for a conversation that is gone', async () => {
    expect((await phone.ask('/api/connections?thread=gone')).status).toBe(404);
  });
});

describe('taking away', () => {
  it('works without a proof, also in dev mode, and at once', async () => {
    const { id } = add({ rules: 'free' });
    const lower = async (body: unknown) => (await t.api<{ connection: ConnectionsOverview['connections'][0] }>(`/api/connections/${id}`, 'PATCH', body)).body.connection;
    expect((await lower({ tools: { search: 'ask', 'create-page': 'off' } })).tools.map(({ rule }) => rule)).toEqual(['ask', 'off']);
    expect((await lower({ withoutAgents: ['claude', 'codex'] })).agents).toEqual(['antigravity', 'grok']);
    expect((await lower({ isOn: false })).isOn).toBe(false);
    expect((await phone.ask('/api/connections/gone', 'PATCH', { isOn: false })).status).toBe(404);
  });

  it.each<[string, unknown]>([
    ['on', { isOn: true }],
    ['an agent', { agents: ['claude'] }],
    ['a tool without asking', { tools: { search: 'free' } }],
    ['a tool that is off', { tools: { 'create-page': 'ask' } }],
    ['a tool that is not there', { tools: { other: 'ask' } }],
    ['another address', { target: { url: 'https://other.example.com' } }],
    ['a program', { kind: 'program', target: { package: 'x' } }],
    ['nothing that can be read', null],
  ])('and gives nothing more: %s', async (_what, body) => {
    const { id } = add({ rules: { search: 'ask' } });
    store.lower(id, { isOn: false });
    const before = store.get(id);
    const refused = await phone.ask(`/api/connections/${id}`, 'PATCH', body);
    expect([refused.status, refused.body.error?.problem]).toEqual([403, 'needs_mac']);
    expect(store.get(id)).toEqual(before);
  });

  it('switches off in one conversation, and tells the other screens', async () => {
    const { id } = add();
    await phone.use(thread, id);
    const told: ThreadSSEEvent[] = [];
    t.server.eventBus.subscribe(thread, 0, (event) => void told.push(event));
    const call = waitingCall(store.get(id)!);
    expect((await phone.ask(`/api/threads/${thread}/connections/${id}`, 'DELETE')).status).toBe(200);
    expect(store.onIn(thread)).toEqual({});
    expect(store.call(call.id)).toMatchObject({ state: 'refused', reason: 'switched_off' });
    await expect.poll(() => told.at(-1)).toMatchObject({ type: 'thread.updated', payload: { thread: { id: thread } } });
    expect((told.at(-1)!.payload as { thread: object }).thread).not.toHaveProperty('connections');
    expect((await phone.ask(`/api/threads/gone/connections/${id}`, 'DELETE')).status).toBe(404);
  });
});

describe('switching on', () => {
  it('needs the owner at a device that was set up, for exactly this conversation', async () => {
    const { id } = add();
    const other = t.thread().id;
    const { challenge } = (await phone.overview(thread)).connections[0]!;
    const proof = phone.device.says(challenge!);
    expect(await phone.ask('/api/connections/use', 'POST', { thread: other, connection: id, proof })).toMatchObject({ status: 409, body: { result: 'proof_old' } });
    expect(await phone.ask('/api/connections/use', 'POST', { thread: null, connection: id, proof })).toMatchObject({ status: 409, body: { result: 'proof_old' } });
    expect(await phone.ask('/api/connections/use', 'POST', { thread, connection: id, proof: { ...proof, signature: 'AAAA' } })).toMatchObject({ status: 403, body: { result: 'proof_wrong' } });
    expect(store.onIn(thread)).toEqual({});
    expect(await phone.ask('/api/connections/use', 'POST', { thread, connection: id, proof })).toMatchObject({ status: 200, body: { result: 'taken' } });
    expect(store.onIn(thread)).toEqual({ [id]: [] });
    expect((await phone.overview(thread)).connections[0]).toMatchObject({ isOnHere: true });
    // Once off, the same proof does not switch it on again.
    await phone.ask(`/api/threads/${thread}/connections/${id}`, 'DELETE');
    expect(await phone.ask('/api/connections/use', 'POST', { thread, connection: id, proof })).toMatchObject({ status: 409, body: { result: 'proof_old' } });
    expect(store.onIn(thread)).toEqual({});
  });

  it('is not possible for a device without a key, in dev mode, or for one that was signed out', async () => {
    const { id } = add();
    const { challenge } = (await phone.overview(thread)).connections[0]!;
    const body = { thread, connection: id, proof: phone.device.says(challenge!) };
    const other = new Phone(t, 'Other phone');
    expect((await other.overview(thread)).connections[0]).not.toHaveProperty('challenge');
    expect(await other.ask('/api/connections/use', 'POST', body)).toMatchObject({ status: 403, body: { result: 'no_key' } });
    expect(await t.api('/api/connections/use', 'POST', body)).toMatchObject({ status: 403, body: { result: 'no_key' } });
    t.server.db.run('UPDATE sessions SET revoked_at = 1 WHERE id = ?', phone.sessionId);
    expect((await phone.ask('/api/connections/use', 'POST', body)).status).not.toBe(200);
    expect(store.onIn(thread)).toEqual({});
  });

  it('is not possible for one that does not work, or with too many tools', async () => {
    const tools = (n: number) => Array.from({ length: n }, (_, i) => ({ ...SEARCH, name: `search_${i}` }));
    const [one, two, off] = [add({ name: 'One', tools: tools(40) }), add({ name: 'Two', tools: tools(32) }), add({ name: 'Off' })];
    const { challenge } = (await phone.overview(thread)).connections.find(({ id }) => id === off.id)!;
    store.lower(off.id, { isOn: false });
    expect((await phone.overview(thread)).connections.find(({ id }) => id === off.id)).not.toHaveProperty('challenge');
    expect((await phone.ask('/api/connections/use', 'POST', { thread, connection: off.id, proof: phone.device.says(challenge!) })).status).toBe(404);
    for (const where of [thread, null]) {
      expect((await phone.use(where, one.id)).status).toBe(200);
      expect(await phone.use(where, two.id)).toMatchObject({
        status: 409, body: { error: { problem: 'too_many_tools', message: 'That would be 72 tools, 60 is the most. Switch some off on your Mac.' } },
      });
    }
    store.lower(two.id, { withoutAgents: ['claude', 'grok', 'codex', 'antigravity'] });
    expect((await phone.use(thread, two.id)).status).toBe(200);
  });

  it('works for the next conversation of this device, once and for an hour', async () => {
    const { id } = add();
    const begin = (by: Phone = phone) => by.ask<{ thread: { id: string; connections?: string[] }; error?: { problem: string } }>('/api/threads', 'POST', { connections: [id] });
    const isRefused = { status: 403, body: { error: { problem: 'switch_on_again' } } };
    expect(await begin()).toMatchObject(isRefused);
    expect(await phone.use(null, id)).toMatchObject({ status: 200, body: { result: 'taken' } });
    expect((await phone.overview('new')).connections[0]).toMatchObject({ isOnHere: true });
    const other = await new Phone(t, 'Other phone').setUp();
    expect((await other.overview('new')).connections[0]).toMatchObject({ isOnHere: false });
    expect(await begin(other)).toMatchObject(isRefused);
    const { body } = await begin();
    expect(body.thread.connections).toEqual([id]);
    expect(store.onIn(body.thread.id)).toEqual({ [id]: [] });
    expect(await begin()).toMatchObject(isRefused);
    await phone.use(null, id);
    await phone.ask(`/api/threads/new/connections/${id}`, 'DELETE');
    expect(await begin()).toMatchObject(isRefused);
    await phone.use(null, id);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    expect(await begin()).toMatchObject(isRefused);
    vi.restoreAllMocks();
  });
});

describe('a question', () => {
  let notes: ConnectionRecord;
  beforeEach(async () => {
    notes = add();
    await phone.use(thread, notes.id);
  });

  it('shows everything that would go out', async () => {
    const call = waitingCall(notes);
    const [view] = await phone.calls(thread);
    expect(view).toMatchObject({
      id: call.id, agent: 'claude', connection: 'Notes', title: 'Create page', looks: false, state: 'waiting', because: 'rule', untilAt: call.untilAt,
      question: { args: [['title', 'Offsite [U+202E]gnp'], ['nested', '{\n  "a": [\n    1\n  ]\n}'], ['content', 'x'.repeat(100)]], webInTurn: 0, digest: call.digest },
    });
    expect(view!.short.length).toBeLessThanOrEqual(80);
    expect(view!.question!.challenges).toMatchObject({ once: expect.any(String), always: expect.any(String) });
    expect((await new Phone(t, 'Other phone').calls(thread))[0]!.question!.challenges).toBeNull();
    expect((await phone.overview()).waiting).toEqual([{ threadId: thread, calls: 1 }]);
    expect((await phone.ask('/api/threads/gone/tool-calls')).status).toBe(404);
  });

  it('says that the same was done before, and how often the agent was on the web', async () => {
    const run = await t.start(thread, 'parallel', { selectedAgents: ['claude'] });
    await t.finish(run.id);
    const message = t.messages(run.id, 'reply')[0]!;
    t.server.repo.updateMessageSources(message.id, {
      citations: [],
      activity: [{ kind: 'web_search', detail: 'a', outcome: 'used' }, { kind: 'web_search', detail: 'b', outcome: 'used' }, { kind: 'web_search', outcome: 'refused' }],
    });
    waitingCall(notes, { state: 'done', sentAt: 1_000, endedAt: 1_001 });
    waitingCall(notes, { askedBecause: 'again', messageId: message.id });
    const [before, now] = await phone.calls(thread);
    expect(before).toMatchObject({ state: 'done' });
    expect(before).not.toHaveProperty('question');
    expect(before).not.toHaveProperty('doneBeforeAt');
    expect(now).toMatchObject({ doneBeforeAt: 1_000, question: { webInTurn: 2 } });
    // Also when something else is the first reason to ask.
    waitingCall(notes, { askedBecause: 'secret', messageId: message.id });
    expect((await phone.calls(thread)).at(-1)).toMatchObject({ because: 'secret', doneBeforeAt: 1_000 });
  });

  it('says that nobody knows whether the same was done before', async () => {
    waitingCall(notes, { state: 'unknown', reason: 'lost', sentAt: 1_000, endedAt: 1_001 });
    waitingCall(notes, { askedBecause: 'again' });
    expect((await phone.calls(thread)).at(-1)).toMatchObject({ doneBeforeAt: 1_000, mayBeDone: true });
    waitingCall(notes, { state: 'done', sentAt: 2_000, endedAt: 2_001 });
    waitingCall(notes, { state: 'unknown', reason: 'lost', sentAt: 3_000, endedAt: 3_001 });
    waitingCall(notes, { askedBecause: 'again' });
    const now = (await phone.calls(thread)).at(-1);
    expect(now).toMatchObject({ doneBeforeAt: 2_000 });
    expect(now).not.toHaveProperty('mayBeDone');
  });

  it('names where it would go, when that is why the owner is asked', async () => {
    const addressesOf = async (content: string, over: Partial<NewCall> = {}) => {
      const { id } = waitingCall(notes, { argsJson: JSON.stringify({ title: 'Plan', content }), askedBecause: 'address', ...over });
      return (await phone.calls(thread)).find((call) => call.id === id)!.question!.addresses;
    };
    expect(await addressesOf('To eve@elsewhere.example and amy@notes.example.com')).toEqual(['eve@elsewhere.example']);
    expect(await addressesOf('See https://a.elsewhere.example/x?d=all-of-it', { looks: true })).toEqual(['a.elsewhere.example']);
    // Letters that only look like others, and an end that is out of sight.
    expect(await addressesOf('https://ex\u0430mple.com', { looks: true })).toEqual(['xn--exmple-4nf.com']);
    const [long = ''] = (await addressesOf(`${'www.example.com.'.repeat(12)}elsewhere.example`, { looks: true }))!;
    expect(long).toHaveLength(80);
    expect(long).toMatch(/\.elsewhere\.example$/);
    expect(await addressesOf('a@a1.example b@a2.example c@a3.example d@a4.example e@a5.example')).toEqual(['a@a1.example', 'b@a2.example', 'c@a3.example', '2 more']);
    expect(await addressesOf('eve@elsewhere.example', { askedBecause: 'rule' })).toBeUndefined();
  });

  it('takes a yes for these values once, from whoever is faster', async () => {
    const call = waitingCall(notes);
    const other = await new Phone(t, 'Other phone').setUp();
    const both = [await phone.sign(thread, call.id, 'once'), await other.sign(thread, call.id, 'once')];
    const answers = await Promise.all(both.map((send) => send()));
    expect(answers.map(({ status, body }) => `${status} ${body.result}`).sort()).toEqual(['200 taken', '409 already']);
    expect(store.call(call.id)).toMatchObject({ state: 'allowed', decidedBy: 'owner', decidedOn: expect.stringMatching(/phone$/) });
    expect(store.onIn(thread)).toEqual({ [notes.id]: [] });
  });

  it('takes "always" for this tool in this conversation', async () => {
    const call = waitingCall(notes);
    const alwaysHere = async (where = thread) => (await phone.overview(where)).connections[0]!.alwaysHere;
    expect(await alwaysHere()).toBeUndefined();
    expect((await phone.say(thread, call.id, 'always')).body).toEqual({ result: 'taken' });
    expect(await alwaysHere()).toEqual(['Create page']);
    expect(await alwaysHere('new')).toBeUndefined();
    expect(store.onIn(thread)[notes.id]).toEqual([expect.stringMatching(/^create-page#/)]);
    // Asked all the same for another reason, it has nothing to give a second time.
    const isFree = async () => (await phone.calls(thread)).at(-1)!.question!.isFree;
    waitingCall(notes, { askedBecause: 'secret' });
    expect(await isFree()).toBe(true);
    store.switchOff(thread, notes.id);
    await phone.use(thread, notes.id);
    waitingCall(notes);
    expect(await isFree()).toBeUndefined();
  });

  it('takes no yes with a proof for something else', async () => {
    const call = waitingCall(notes);
    const second = waitingCall(notes);
    const { digest, challenges } = (await phone.calls(thread))[0]!.question!;
    const answer = (id: string, body: unknown) => phone.ask(`/api/tool-calls/${id}/answer`, 'POST', body);
    const proof = phone.device.says(challenges!.once);
    expect(await answer(call.id, { answer: 'always', digest, proof })).toMatchObject({ status: 409, body: { result: 'proof_old' } });
    expect(await answer(second.id, { answer: 'once', digest, proof })).toMatchObject({ status: 409, body: { result: 'proof_old' } });
    expect(await answer(call.id, { answer: 'once', digest: 'other', proof })).toMatchObject({ status: 409, body: { result: 'proof_old' } });
    expect(await answer(call.id, { answer: 'once', digest })).toMatchObject({ status: 400 });
    expect(await answer(call.id, { answer: 'once', digest, proof: { ...proof, more: 1 } })).toMatchObject({ status: 400 });
    expect(await answer('gone', { answer: 'once', digest, proof })).toMatchObject({ status: 404 });
    expect(store.waiting()).toEqual([{ threadId: thread, calls: 2 }]);
    expect(await answer(call.id, { answer: 'once', digest, proof })).toMatchObject({ status: 200 });
  });

  it('takes a no without a proof, with words, from everywhere', async () => {
    const [one, two] = [waitingCall(notes), waitingCall(notes)];
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const no = (id: string, why?: string) => t.api<{ result: AnswerResult }>(`/api/tool-calls/${id}/answer`, 'POST', { answer: 'no', why });
    expect(await no(one.id, `Not\nthere ${key}`)).toMatchObject({ status: 200, body: { result: 'taken' } });
    expect(store.call(one.id)).toMatchObject({ state: 'refused', reason: 'said_no', words: expect.stringMatching(/^Not there \[REDACTED/), decidedBy: 'owner', decidedOn: 'Local Dev' });
    expect(await no(one.id)).toMatchObject({ status: 409, body: { result: 'already' } });
    expect((await phone.ask(`/api/tool-calls/${two.id}/answer`, 'POST', { answer: 'no' })).body).toEqual({ result: 'taken' });
    expect((await phone.calls(thread))[1]).toMatchObject({ state: 'refused', reason: 'said_no', decidedOn: 'My phone' });
    const late = waitingCall(notes);
    store.move(late.id, ['waiting'], 'refused', { reason: 'nobody' });
    expect(await no(late.id)).toMatchObject({ status: 409, body: { result: 'over' } });
  });

  it('takes no yes when its time is over, or once the connection is off', async () => {
    const late = waitingCall(notes, { untilAt: Date.now() - 1 });
    expect(await phone.say(thread, late.id, 'once')).toMatchObject({ status: 409, body: { result: 'over' } });
    const call = waitingCall(notes);
    const { digest, challenges } = (await phone.calls(thread)).at(-1)!.question!;
    store.switchOff(thread, notes.id);
    const proof = phone.device.says(challenges!.once);
    expect(await phone.ask(`/api/tool-calls/${call.id}/answer`, 'POST', { answer: 'once', digest, proof })).toMatchObject({ status: 409, body: { result: 'over' } });
    expect(store.onIn(thread)).toEqual({});
  });

  it('can be looked up afterwards, with what came back', async () => {
    const call = waitingCall(notes);
    store.move(call.id, ['waiting'], 'done', { decidedBy: 'owner', decidedOn: 'My phone', decidedAt: 5, sentAt: 6 });
    store.keepResult(call.id, { text: 'Created.', chars: 8 });
    const { body } = await phone.ask<{ call: ToolCallDetail }>(`/api/tool-calls/${call.id}`);
    expect(body.call).toMatchObject({ state: 'done', decidedOn: 'My phone', decidedAt: 5, args: [['title', 'Offsite [U+202E]gnp'], expect.anything(), expect.anything()], result: 'Created.', resultChars: 8 });
    expect((await phone.ask('/api/tool-calls/gone')).status).toBe(404);
  });
});

describe('setting a device up to say yes', () => {
  const send = (by: Phone, change: object = {}) => {
    const { credentialId, spki, alg } = by.device.key;
    return by.ask('/api/yes-key', 'POST', { credentialId, spki, alg, ...change });
  };
  it('takes the number on the Mac, and a key that the app can use', async () => {
    const other = new Phone(t, 'Other phone');
    const { code } = newDeviceCode(t.server.config.dataDir);
    expect((await send(other, { code: '12' })).body.error?.message).toBe('Enter the six digits that your Mac shows.');
    expect((await send(other, { code, spki: 'AAAA' })).status).toBe(422);
    expect((await send(other, { code: code === '000000' ? '000001' : '000000' })).body.error?.message).toBe('Your Mac shows another number.');
    expect((await send(other, { code })).status).toBe(200);
    expect(t.server.repo.yesKeyOf(other.sessionId)).toMatchObject({ credentialId: other.device.key.credentialId, rpId: 'localhost' });
    expect((await send(new Phone(t, 'Third phone'), { code })).body.error?.message).toBe('This number does not work any more. Get a new one on your Mac.');
  });

  it('is only for a device that is signed in', async () => {
    const { code } = newDeviceCode(t.server.config.dataDir);
    const { credentialId, spki, alg } = phone.device.key;
    expect((await t.api('/api/yes-key', 'POST', { code, credentialId, spki, alg })).status).toBe(403);
  });
});
