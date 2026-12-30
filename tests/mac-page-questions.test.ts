import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionRecord, JsonObject, NewCall } from '../src/server/connections/types.js';
import { takeDeviceCode } from '../src/server/security/owner-yes.js';
import type { ToolActivity } from '../src/shared/access.js';
import { factsOfCalls, viewCall } from '../src/server/connections/view.js';
import { Repository } from '../src/server/db/repo.js';
import { kindOf, titleOf, warningsOf } from '../src/web/lib/tool-calls.js';
import { setLinkedNames } from '../src/shared/wording.js';
import { connect } from './connections-harness.js';
import { STUDY, linkedAi } from './linked-harness.js';
import { askFor, openMac, send, type VisitedMac } from './mac-page-visitor.js';

let mac: VisitedMac;
let isRunning = true;
let notes: ConnectionRecord;

beforeEach(async () => {
  isRunning = true;
  mac = await openMac({ isAppRunning: async () => isRunning });
  notes = connect(mac.db, { name: 'Notes', rules: 'ask' });
});
afterEach(() => mac.close());

const ask = (args?: JsonObject, over?: Partial<NewCall>): NewCall => askFor(mac, notes, args, over);
const at = () => mac.visitor;
const open = (call: NewCall) => at().open(`${mac.page.url}questions/${call.id}`);

/** Where the list of questions leads by itself after a while. */
const nextLook = (): string => {
  const [, to = ''] = /^5; ?url=(.+)$/.exec(at().document.querySelector('meta[http-equiv="refresh"]')?.getAttribute('content') ?? '') ?? [];
  return new URL(to, at().at).href;
};

describe('questions on the Mac', () => {
  it('are on the first page, and each one has a page of its own without a timer', async () => {
    ask();
    ask({ query: 'Rome' }, { tool: 'search', agentId: 'grok' });
    await at().open(mac.page.url);
    await at().press('2 questions wait for your yes');
    expect(at().text).toContain('Claude wants to use Notes Create page · changes something In “Trip to Rome”');
    expect(at().text).toContain('Grok wants to use Notes Search · only looks something up');
    expect(at().document.querySelector('meta[http-equiv="refresh"]')?.getAttribute('content')).toMatch(/^5;/);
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
    expect(at().text).toContain('Claude and the others may then use Create page in “Trip to Rome” without asking, whatever it sends. You are still asked when that holds something like a password, a mail address that you did not name, or a field that Notes did not describe, and before the same change is made again.');
    expect(mac.store.call(call.id)!.state).toBe('waiting');
    await at().press('Yes, always here');
    expect(mac.store.call(call.id)!.state).toBe('allowed');
    expect(mac.store.onIn('t')[notes.id]).toHaveLength(1);
  });

  it('offer "always" only where it changes something', async () => {
    await open(ask());
    await at().press('Always in this conversation');
    await at().press('Yes, always here');
    await open(ask(undefined, { askedBecause: 'secret' }));
    expect([...at().document.querySelectorAll('main button')].map((one) => one.textContent)).toEqual(['Allow once', 'No', 'Send my no']);
    expect(at().text).toContain('Otherwise Create page runs without asking in this conversation.');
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

    const other = ask();
    await open(other);
    mac.store.move(other.id, ['waiting'], 'stopped', { reason: 'program_gone' });
    await at().press('No');
    expect(at().note).toBe('This question is over. Nothing was done.');
  });

  it('that something else allowed meanwhile is not called undone', async () => {
    const [running, done] = [ask(), ask()];
    mac.store.move(running.id, ['waiting'], 'running', { decidedBy: 'rule' });
    mac.store.move(done.id, ['waiting'], 'done', { decidedBy: 'rule' });
    for (const call of [running, done]) {
      await open(call);
      expect(at().note).toBe('This question was answered already.');
    }
  });

  it('look again by themselves without saying the last thing once more', async () => {
    await open(ask());
    await at().press('Allow once');
    expect(at().note).toBe('Allowed. It goes on now.');
    await at().open(nextLook());
    expect(at().title).toBe('Questions of your agents');
    expect(at().note).toBe('');
    // From then on it is always the same address.
    expect(nextLook()).toBe(at().at);
  });

  it('do not keep the page open when nobody uses it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await at().open(`${mac.page.url}questions`);
      const look = nextLook();
      vi.setSystemTime(Date.now() + 29 * 60_000);
      await at().open(look);
      expect(at().title).toBe('Questions of your agents');
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await at().open(look);
      expect(at().title).toBe('This page is closed');
      expect(at().document.querySelector('meta[http-equiv="refresh"]')).toBeNull();
      await mac.page.ended;
    } finally {
      vi.useRealTimers();
    }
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

  describe('say what the owner should know before', () => {
    /** The lines on the page, and those that the app has for the same question. */
    async function lines(over: Partial<NewCall> = {}, args?: JsonObject) {
      const { id } = ask(args, over);
      await at().open(`${mac.page.url}questions/${id}`);
      const here = [...at().document.querySelectorAll('.note li')].map((line) => line.textContent!);
      const views = { ...factsOfCalls('t', new Repository(mac.db), mac.store), challengesOf: () => null };
      const all = views.among.map((call) => viewCall(call, views));
      const inTheApp = warningsOf(all.find((call) => call.id === id)!, all);
      mac.store.move(id, ['waiting'], 'stopped', { reason: 'program_gone' });
      return { here, inTheApp };
    }
    /** What stands there, after a look that the app says it in the same words. */
    async function said(over?: Partial<NewCall>, args?: JsonObject): Promise<string[]> {
      const { here, inTheApp } = await lines(over, args);
      expect(here).toEqual(inTheApp);
      return here;
    }
    const earlier = (over: Partial<NewCall>) => ask({ query: 'x' }, { tool: 'search', connectionId: 'other', connectionName: 'Mail', agentId: 'grok', state: 'done', ...over });

    it('why it is asked', async () => {
      expect(await said({ askedBecause: 'rule' })).toEqual([]);
      expect(await said({ askedBecause: 'secret' })).toEqual(['The text contains something that looks like a password.']);
      expect(await said({ askedBecause: 'long' })).toEqual(['This is a lot of text for looking something up.']);
      expect(await said({ askedBecause: 'unlisted' })).toEqual(['Notes did not say what one of these fields does.']);
    });

    it('where it would go', async () => {
      const to = (content: string) => said({ askedBecause: 'address' }, { content });
      expect(await to('For eve@elsewhere.example')).toEqual(['It would send something to an address that is not from you: eve@elsewhere.example.']);
      expect(await to('a@one.example, b@two.example, c@three.example, d@four.example')).toEqual([
        'It would send something to addresses that are not from you: a@one.example, b@two.example, c@three.example and 1 more.',
      ]);
      // The connection was removed since.
      expect(await said({ askedBecause: 'address', connectionId: 'gone' })).toEqual(['It would send something to an address that is not from you. Look at it closely.']);
    });

    it('that the same was done before, whatever else is the reason to ask', async () => {
      ask(undefined, { state: 'done', sentAt: Date.now() });
      const before = expect.stringMatching(/^The same was already done in this conversation at \d/);
      expect(await said({ askedBecause: 'again' })).toEqual([before]);
      expect(await said({ askedBecause: 'rule' })).toEqual([before]);
      expect(await said({ askedBecause: 'secret' })).toEqual([expect.stringContaining('password'), before]);
    });

    it('that nobody knows whether the same was done before', async () => {
      ask(undefined, { state: 'unknown', reason: 'lost', sentAt: Date.now() });
      expect(await said({ askedBecause: 'again' })).toEqual([expect.stringMatching(/^The same may have been done already in this conversation at \d.*\. Look in Notes first\.$/)]);
    });

    it('what was read, and files of the project only when nothing else was', async () => {
      const files = 'Files of your project may have been read for this answer. Part of them could go to Notes with this.';
      expect(await said({ askedBecause: 'mixed' })).toEqual([files]);
      earlier({ state: 'failed', reason: 'away' });
      earlier({ runId: 'another' });
      expect(await said({ askedBecause: 'mixed' })).toEqual([files]);
      earlier({ state: 'failed', reason: 'service_error' });
      expect(await said({ askedBecause: 'mixed' })).toEqual(['Grok has already read something in Mail. Part of it could go to Notes with this.']);
      earlier({ agentId: 'claude', connectionId: 'third', connectionName: 'Linear', state: 'unknown' });
      expect(await said({ askedBecause: 'mixed' })).toEqual(['Claude has already read something in Linear. Part of it could go to Notes with this.']);
    });

    it('what was read for the same question in an earlier run', async () => {
      earlier({ runId: 'first' });
      const repo = new Repository(mac.db);
      const [one, other] = ['What came?', 'And now?'].map((content) => repo.createMessage({ threadId: 't', role: 'user', kind: 'prompt', content }).id);
      for (const [id, triggerMsgId] of [['first', one], ['second', one], ['third', other]] as const) {
        repo.createRun({ id, threadId: 't', triggerMsgId, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'completed' });
      }
      expect(await said({ askedBecause: 'mixed', runId: 'second' })).toEqual(['Grok has already read something in Mail. Part of it could go to Notes with this.']);
      expect(await said({ askedBecause: 'mixed', runId: 'third' })).toEqual([expect.stringContaining('Files of your project')]);
    });

    it('which linked AI has written for the same question', async () => {
      earlier({ state: 'failed', reason: 'away' });
      const repo = new Repository(mac.db);
      const triggerMsgId = repo.createMessage({ threadId: 't', role: 'user', kind: 'prompt', content: 'What now?' }).id;
      repo.createRun({ id: 'mixed', threadId: 't', triggerMsgId, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'running' });
      repo.createMessage({ threadId: 't', runId: 'mixed', role: 'assistant', kind: 'reply', agentId: 'own:study00001', content: 'The next step is this.' });
      setLinkedNames([linkedAi(STUDY)]);
      const wrote = 'Study has written something for this question, and Claude may have read it. Look closely at what would be sent.';
      expect(await said({ askedBecause: 'mixed', runId: 'mixed' })).toEqual([wrote]);
      earlier({ runId: 'mixed' });
      expect(await said({ askedBecause: 'mixed', runId: 'mixed' })).toEqual([expect.stringContaining('something in Mail'), wrote]);
    });

    it('that the agent was on the web', async () => {
      const search: ToolActivity = { kind: 'web_search', detail: 'a', outcome: 'used' };
      ask();
      const repo = new Repository(mac.db);
      const { id: messageId } = repo.createMessage({ threadId: 't', role: 'assistant', kind: 'reply', agentId: 'claude' });
      for (const [activity, words] of [[[search], 'once'], [[search, search], '2 times']] as const) {
        repo.updateMessageSources(messageId, { citations: [], activity: [...activity] });
        expect(await said({ messageId }, { title: words })).toEqual([`Before this, Claude searched the web ${words}.`]);
      }
    });

    it('that another agent asks for the same', async () => {
      const other = ask(undefined, { agentId: 'grok' });
      expect(await said()).toEqual(['Grok asks for exactly the same in another question.']);
      await open(other);
      expect(at().document.querySelectorAll('.note li')).toHaveLength(0);
    });

    it('that nobody can check what only looks something up', async () => {
      expect(await lines({ tool: 'search' }, { query: 'a' })).toEqual({ here: ['It is marked as only looking things up. AI-Collab cannot check that.'], inTheApp: [] });
    });

    it('in the title too', async () => {
      const call = ask();
      await open(call);
      const views = { ...factsOfCalls('t', new Repository(mac.db), mac.store), challengesOf: () => null };
      const view = viewCall(mac.store.call(call.id)!, views);
      expect(at().title).toBe(titleOf(view));
      expect(at().text).toContain(`${call.title} · ${kindOf(view)}`);
    });
  });
});

describe('a phone that may say yes', () => {
  it('is set up with a number that the page shows', async () => {
    await at().press('Let a phone say yes');
    expect(at().title).toBe('May your phone say yes?');
    expect(at().text).toContain('It can also let a tool run without asking, but only in one conversation.');
    expect(at().text).toContain('Devices that may say yes None yet.');
    const repo = new Repository(mac.db);
    const { id } = repo.createSession({ tokenHash: 'x', deviceLabel: 'My phone', tailscaleLogin: null, expiresAt: Date.now() + 60_000 });
    repo.setYesKey(id, { credentialId: 'c', spki: 's', alg: -7, rpId: 'example.ts.net', at: Date.now() });
    await at().open(`${mac.page.url}phone`);
    expect(at().text).toContain('My phone, since');
    await at().press('Show me the number');
    const [, first, last] = /enter this number there: (\d{3}) (\d{3}) The number works until/.exec(at().text)!;
    expect(takeDeviceCode(mac.config.dataDir, `${first}${last}`)).toBe('ok');
    // The number is gone from the page once a device has used it.
    repo.setYesKey(id, { credentialId: 'd', spki: 's', alg: -7, rpId: 'example.ts.net', at: Date.now() + 1 });
    await at().open(`${mac.page.url}phone`);
    expect(at().text).not.toContain('enter this number');
    expect(at().text).toContain('Show me the number');
  });
});
