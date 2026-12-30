import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callDigest } from '../src/server/connections/digest.js';
import type { ConnectionRecord, JsonObject, NewCall } from '../src/server/connections/types.js';
import { Repository } from '../src/server/db/repo.js';
import { connect } from './connections-harness.js';
import { openMac, send, type MacWorld } from './mac-page-visitor.js';

let mac: MacWorld;
let isRunning = true;
let notes: ConnectionRecord;

beforeEach(async () => {
  isRunning = true;
  mac = await openMac({ isAppRunning: async () => isRunning });
  notes = connect(mac.db, { name: 'Notes', rules: 'ask' });
  mac.db.run(
    `INSERT INTO threads (id, title, created_at, updated_at, connections_json) VALUES ('t', 'Trip to Rome', 1, 1, ?)`,
    JSON.stringify({ [notes.id]: [] }),
  );
});
afterEach(() => mac.close());

let counted = 0;
function ask(args: JsonObject = { title: 'Offsite' }, over: Partial<NewCall> = {}): NewCall {
  const tool = notes.tools.find(({ name }) => name === (over.tool ?? 'create-page'))!;
  const call: NewCall = {
    id: `call-${(counted += 1)}`, threadId: 't', runId: 'r', messageId: 'm', agentId: 'claude', connectionId: notes.id, connectionName: notes.name,
    tool: tool.name, title: tool.title, looks: tool.looks, argsJson: JSON.stringify(args), digest: callDigest(notes.id, tool, args), state: 'waiting',
    askedAt: Date.now() + counted, untilAt: Date.now() + 600_000, ...over,
  };
  mac.store.insertCall(call);
  return call;
}
const at = () => mac.visitor;
const open = (call: NewCall) => at().open(`${mac.page.url}questions/${call.id}`);

describe('questions on the Mac', () => {
  it('are on the first page, and each one has a page of its own without a timer', async () => {
    ask();
    ask({ query: 'Rome' }, { tool: 'search', agentId: 'grok' });
    await at().open(mac.page.url);
    await at().press('2 questions wait for your yes');
    expect(at().text).toContain('Claude wants to use Notes Create page · changes something In “Trip to Rome”');
    expect(at().text).toContain('Grok wants to use Notes Search · only looks something up');
    expect(at().document.querySelector('meta[http-equiv="refresh"]')?.getAttribute('content')).toBe('5');
    expect(at().document.querySelectorAll('main button')).toHaveLength(0);
    await at().press('Stop that');
    expect(at().document.querySelector('meta[http-equiv="refresh"]')).toBeNull();
    await at().press('Claude wants to use Notes');
    expect(at().document.querySelector('meta[http-equiv="refresh"]')).toBeNull();
    expect([...at().document.querySelectorAll('main button')].map((button) => button.textContent)).toEqual(['Allow once', 'Always in this conversation', 'No', 'Send my no']);
  });

  it('show every value whole, with marks for what nobody can see, and the buttons behind them', async () => {
    const long = `${'word '.repeat(3_000)}the end`;
    await open(ask({ title: 'Off\u202Esite', content: long, tags: ['a', 'b'] }));
    const page = at().text;
    expect(page).toContain('Off[U+202E]site');
    expect(page).toContain('the end');
    expect(page.indexOf('the end')).toBeLessThan(page.indexOf('Allow once'));
    expect(page).toContain('tags [ "a", "b" ]');
  });

  it('allow exactly this step', async () => {
    const [one, other] = [ask(), ask({ title: 'Another' })];
    await open(one);
    await at().press('Allow once');
    expect(at().note).toBe('Allowed. It goes on now.');
    expect(mac.store.call(one.id)).toMatchObject({ state: 'allowed', decidedBy: 'owner', decidedOn: 'your Mac' });
    expect(mac.store.call(other.id)!.state).toBe('waiting');
    expect(mac.store.onIn('t')).toEqual({ [notes.id]: [] });
  });

  it('never allow something else than what was read', async () => {
    const call = ask();
    const { status, headers } = await send(`${mac.page.url}questions/${call.id}`, {
      method: 'POST',
      headers: { origin: new URL(mac.page.url).origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ answer: 'once', digest: 'another' }).toString(),
    });
    expect([status, headers.location]).toEqual([303, expect.stringContaining(`/questions/${call.id}?note=`)]);
    expect(mac.store.call(call.id)!.state).toBe('waiting');
  });

  it('say what "always" means before it counts', async () => {
    const call = ask();
    await open(call);
    await at().press('Always in this conversation');
    expect(at().text).toContain('Claude and the others may then use Create page in “Trip to Rome” with any content and any recipient, without asking.');
    expect(mac.store.call(call.id)!.state).toBe('waiting');
    await at().press('Yes, always here');
    expect(mac.store.call(call.id)!.state).toBe('allowed');
    expect(mac.store.onIn('t')[notes.id]).toHaveLength(1);
  });

  it('take a no, with words for the agent', async () => {
    const [one, other] = [ask(), ask()];
    await open(one);
    await at().press('No');
    expect(mac.store.call(one.id)).toMatchObject({ state: 'refused', reason: 'said_no', words: null, decidedOn: 'your Mac' });
    await open(other);
    await at().press('Send my no', { why: 'Use the other page. The password is hunter2hunter2.' });
    expect(mac.store.call(other.id)).toMatchObject({ state: 'refused', words: expect.stringContaining('Use the other page.') });
  });

  it('that ended meanwhile cannot be answered', async () => {
    const call = ask();
    await open(call);
    mac.store.move(call.id, ['waiting'], 'stopped', { reason: 'program_gone' });
    await at().press('Allow once');
    expect(at().note).toBe('This question is over. Nothing was done.');
    await open(call);
    expect(at().title).toBe('Questions of your agents');
  });

  it('cannot be answered while the app does not run', async () => {
    isRunning = false;
    const call = ask();
    await open(call);
    expect(at().note).toBe('AI-Collab is not running, so nothing can be done now.');
    expect(at().document.querySelectorAll('main button')).toHaveLength(0);
    isRunning = true;
    await open(call);
    isRunning = false;
    await at().press('Allow once');
    expect(mac.store.call(call.id)!.state).toBe('waiting');
  });

  it('say what the owner should know before', async () => {
    const warning = async (over: Partial<NewCall>) => {
      await open(ask(undefined, over));
      return [...at().document.querySelectorAll('.note li')].map((line) => line.textContent);
    };
    expect(await warning({ askedBecause: 'rule' })).toEqual([]);
    expect(await warning({ askedBecause: 'secret' })).toEqual(['The text contains something that looks like a password.']);
    expect(await warning({ askedBecause: 'unlisted' })).toEqual(['Notes did not say what one of these fields does.']);
    expect(await warning({ askedBecause: 'mixed' })).toEqual(['Files of your project were read for this answer already. Part of it could go to Notes with this.']);
    ask({ query: 'x' }, { tool: 'search', state: 'done', connectionId: 'other', connectionName: 'Mail', agentId: 'grok' });
    expect(await warning({ askedBecause: 'mixed' })).toEqual(['Grok has already read something in Mail. Part of it could go to Notes with this.']);
    ask(undefined, { state: 'done', sentAt: Date.now() });
    expect((await warning({ askedBecause: 'again' }))[0]).toMatch(/^The same was already done in this conversation at \d/);
  });
});

describe('a phone that may say yes', () => {
  it('is set up with a number that the page shows', async () => {
    await at().press('Let a phone say yes');
    expect(at().title).toBe('May your phone say yes?');
    expect(at().text).toContain('Devices that may say yes None yet.');
    const repo = new Repository(mac.db);
    const { id } = repo.createSession({ tokenHash: 'x', deviceLabel: 'My phone', tailscaleLogin: null, expiresAt: Date.now() + 60_000 });
    repo.setYesKey(id, { credentialId: 'c', spki: 's', alg: -7, rpId: 'example.ts.net', at: Date.now() });
    await at().open(`${mac.page.url}phone`);
    expect(at().text).toContain('My phone, since');
  });
});
