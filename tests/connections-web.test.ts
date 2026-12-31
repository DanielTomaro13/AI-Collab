// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerResult, CallReason, ConnectionsOverview, ConnectionView, ToolCallView, ToolView } from '../src/shared/connections.js';
import type { ToolActivity } from '../src/shared/access.js';
import type { ScheduleView } from '../src/shared/schedules.js';
import type { LibraryEntry, Wish } from '../src/shared/library.js';
import type { MessageRecord, ProviderHealth, ProviderId, RunRecord, ThreadSummary } from '../src/shared/types.js';
import type { WorkflowViewStep } from '../src/shared/workflows.js';
import { waitedMs } from '../src/shared/workload.js';
import { newsInWords } from '../src/server/connections/words.js';
import { sayAlways } from '../src/shared/connection-words.js';
import { ConnectionsPane } from '../src/web/components/connections/ConnectionsPane.js';
import { ConnectionSwitches } from '../src/web/components/connections/ConnectionSwitches.js';
import { QuestionBar } from '../src/web/components/connections/QuestionBar.js';
import { QuestionCard } from '../src/web/components/connections/QuestionCard.js';
import { SkillSourceNote } from '../src/web/components/connections/SkillSourceNote.js';
import { ToolCallsHere } from '../src/web/components/connections/UsedCalls.js';
import { UsedList } from '../src/web/components/AnswerExtras.js';
import { describeChoices, describeLatestActivity, NEW_CONVERSATION } from '../src/web/lib/access.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { connectionsApi } from '../src/web/lib/api-connections.js';
import { blockOf, describeAlways, describeAsking, describeNews, describeState, describeTooMany, describeTools, describeUnable, describeWithout } from '../src/web/lib/connections.js';
import { describeCall, outcomeOf, reasonOf, signsOfCalls, warningsOf, withWaiting } from '../src/web/lib/tool-calls.js';
import { useConnections, type ConnectionsState } from '../src/web/lib/use-connections.js';
import { useRunNotices } from '../src/web/lib/use-run-notices.js';
import { useToolCalls, type CallAnswer, type ToolCallsState } from '../src/web/lib/use-tool-calls.js';
import { castNow, describeSeats } from '../src/web/lib/workflows.js';
import * as yes from '../src/web/lib/yes.js';

/** Today, because another day is named beside the time. */
const AT = new Date().setHours(10, 44, 0, 0);

const tool = (name: string, more: Partial<ToolView> = {}): ToolView => ({ name, title: name, description: '', looks: true, rule: 'free', ...more });
const connection = (more: Partial<ConnectionView> = {}): ConnectionView => ({
  id: 'notion-1', name: 'Notion', service: 'notion', kind: 'web', isOn: true, problem: null, agents: ['claude', 'codex'],
  tools: [tool('search'), tool('create', { looks: false, rule: 'ask' }), tool('delete', { looks: false, rule: 'off' })],
  ...more,
});
const overviewOf = (connections: ConnectionView[], more: Partial<ConnectionsOverview> = {}): ConnectionsOverview => ({
  connections, agents: { claude: 'yes', codex: 'yes', grok: 'too_old', antigravity: 'not_here' }, yesKey: { credentialId: 'key-1' }, waiting: [], ...more,
});
const call = (more: Partial<ToolCallView> = {}): ToolCallView => ({
  id: 'call-1', runId: 'run-1', messageId: 'm-1', agent: 'claude', connection: 'Notion', tool: 'create', title: 'Create page', looks: false,
  short: 'Offsite in June', state: 'waiting', because: 'rule', askedAt: AT, untilAt: AT + 600_000,
  question: { args: [['title', 'Offsite in June'], ['parent', 'Team notes']], webInTurn: 0, digest: 'd-1', challenges: { once: 'b25jZQ', always: 'YWx3YXlz' } },
  ...more,
});
const over = (more: Partial<ToolCallView>): ToolCallView => {
  const { question: _question, ...rest } = call(more);
  return rest;
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.spyOn(yes, 'whyNoYes').mockReturnValue(null);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const show = (node: ReactNode) => act(async () => root.render(node));
const button = (name: string) => [...host.querySelectorAll('button')].find((one) => one.textContent === name);
const tap = (name: string) => act(async () => button(name)!.click());
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe('words for a step', () => {
  it('has a sentence for each way it can end', () => {
    const say = (reason: CallReason, more: Partial<ToolCallView> = {}) => reasonOf(over({ state: 'failed', reason, ...more }));
    expect(say('away')).toBe('Notion could not be reached. Nothing was changed.');
    expect(say('sign_in')).toBe('Notion needs your sign-in on the Mac.');
    expect(say('nobody')).toBe('Nobody answered in time, so this was not done.');
    expect(say('said_no')).toBe('You said no.');
    expect(say('unattended')).toBe('This needed your yes, and nobody was there.');
    expect(say('switched_off')).toBe('Notion was switched off, so this was not done.');
    expect(say('tool_changed')).toBe('Notion changed this tool. It is off until you look at it on the Mac.');
    expect(say('service_error', { words: 'No such page' })).toBe('Notion refused: “No such page”');
    expect(say('too_many')).toBe('Claude used 40 steps in this answer. More are not allowed.');
    expect(say('too_big')).toBe('This was too much text to send.');
    expect(say('restarted')).toBe('The app was restarted before you answered. Nothing was done.');
    expect(say('restarted', { decidedBy: 'owner' })).toBe('The app was restarted before this was sent. Nothing was done.');
    expect(say('program_gone')).toBe('The answer was stopped. Nothing was done.');
    expect(reasonOf(over({ state: 'done' }))).toBeNull();
  });

  it('never says that nothing was done when nobody knows', () => {
    const lost = 'The connection broke before Notion answered. It may have been done. Look there before you try again.';
    expect(reasonOf(over({ state: 'unknown', reason: 'too_slow' }))).toBe(lost);
    expect(reasonOf(over({ state: 'unknown', reason: 'lost' }))).toBe(lost);
    expect(reasonOf(over({ state: 'unknown' }))).toBe(lost);
    expect(reasonOf(over({ state: 'failed', reason: 'too_slow', looks: true }))).toBe('Notion took too long.');
    expect(describeCall(over({ state: 'unknown', reason: 'lost' }))).toMatch(/^Not known if done: Notion/);
  });

  it('says below the answer what was done and who allowed it', () => {
    expect(describeCall(over({ state: 'done', decidedBy: 'owner', decidedAt: AT }))).toMatch(/^Notion: Create page · you allowed it, 10:44/);
    expect(describeCall(over({ state: 'done', decidedBy: 'rule', title: 'Search', looks: true, short: 'heating' }))).toMatch(/^Notion: Search “heating” · 10:44/);
    expect(describeCall(over({ state: 'refused', reason: 'said_no', connection: 'Linear', title: 'Create issue' }))).toBe('Not done: Linear, Create issue · you said no');
    expect(describeCall(over({ state: 'refused', reason: 'nobody' }))).toBe('Not done: Notion, Create page · nobody answered');
  });

  it('says what became of a question, here and elsewhere', () => {
    const refused = over({ state: 'refused', reason: 'said_no', decidedBy: 'owner', decidedOn: 'your iPhone' });
    expect(outcomeOf(refused, true)).toBe('Refused. Claude goes on without it.');
    expect(outcomeOf(refused, false)).toBe('Already answered on your iPhone. Claude goes on without it.');
    expect(outcomeOf(over({ state: 'running', decidedBy: 'owner' }), true)).toBe('Allowed. Notion is working on it…');
    expect(outcomeOf(over({ state: 'refused', reason: 'nobody' }), false)).toBe('Nobody answered in time, so this was not done.');
  });

  it('warns before a yes', () => {
    const lines = (more: Partial<ToolCallView>, all: ToolCallView[] = []) => warningsOf(call(more), all);
    expect(lines({})).toEqual([]);
    expect(lines({ because: 'secret' })).toEqual(['The text contains something that looks like a password.']);
    expect(lines({ because: 'again', doneBeforeAt: AT })[0]).toMatch(/^The same was already done in this conversation at 10:44/);
    expect(lines({ because: 'again', doneBeforeAt: AT, mayBeDone: true })[0]).toMatch(/^The same may have been done already in this conversation at 10:44.*\. Look in Notion first\.$/);
    const both = lines({ because: 'secret', doneBeforeAt: AT });
    expect(both).toHaveLength(2);
    expect(both[1]).toMatch(/^The same was already done in this conversation at 10:44/);
    expect(lines({ because: 'mixed' })[0]).toBe('Files of your project may have been read for this answer. Part of them could go to Notion with this.');
    const read = over({ id: 'before', connection: 'Linear', state: 'done' });
    expect(lines({ because: 'mixed' }, [read])[0]).toBe('Claude has already read something in Linear. Part of it could go to Notion with this.');
    // It can have said something also when it did not do it.
    for (const sent of [{ state: 'failed', reason: 'service_error' }, { state: 'unknown', reason: 'lost' }] as const) {
      expect(lines({ because: 'mixed' }, [{ ...read, ...sent }])[0]).toContain('in Linear');
    }
    expect(lines({ because: 'mixed' }, [{ ...read, state: 'failed', reason: 'away' }])[0]).toContain('Files of your project');
    expect(lines({ because: 'address' })[0]).toBe('It would send something to an address that is not from you. Look at it closely.');
    const to = (addresses: string[]) => lines({ because: 'address', question: { ...call().question!, addresses } })[0];
    expect(to(['x@example.org'])).toBe('It would send something to an address that is not from you: x@example.org.');
    expect(to(['x@example.org', 'example.net', '2 more'])).toBe('It would send something to addresses that are not from you: x@example.org, example.net and 2 more.');
    expect(lines({ question: { ...call().question!, webInTurn: 2 } })).toEqual(['Before this, Claude searched the web 2 times.']);
    const other = call({ id: 'first', agent: 'grok' });
    expect(warningsOf(call(), [other, call()])).toEqual(['Grok asks for exactly the same in another question.']);
    expect(warningsOf(other, [other, call()])).toEqual([]);
  });

  it('counts the time that the owner was waited for once', () => {
    const calls = [
      over({ askedAt: 0, decidedAt: 60_000, state: 'done' }),
      over({ askedAt: 30_000, decidedAt: 90_000, state: 'done' }),
      over({ askedAt: 200_000, endedAt: 210_000, state: 'refused' }),
      { ...over({ askedAt: 300_000, state: 'done' }), untilAt: undefined },
    ];
    expect(waitedMs(calls, 400_000)).toBe(100_000);
    expect(waitedMs([call({ askedAt: 0 })], 5_000)).toBe(5_000);
  });

  it('knows from a conversation whether there is anything to ask for', () => {
    const run = { id: 'r', status: 'running', configSnapshot: { access: { web: true } } } as unknown as RunRecord;
    const message = { id: 'm-1', status: 'completed', activity: [{ kind: 'web_search', outcome: 'used' }] } as unknown as MessageRecord;
    expect(signsOfCalls([run], [message])).toBe('');
    expect(signsOfCalls([{ ...run, configSnapshot: { access: { connections: [{ id: 'a', name: 'Notion' }] } } } as never], [message])).toBe('r running');
    expect(signsOfCalls([run], [{ ...message, activity: [{ kind: 'connection', outcome: 'used' }] } as never])).toBe('m-1 completed 1');
  });

  it('says at the name of an agent that it waits', () => {
    const messages = [{ id: 'm-1', activity: [] }, { id: 'm-2', activity: [] }] as unknown as MessageRecord[];
    expect(withWaiting(messages, [over({ state: 'done' })])).toBe(messages);
    expect(withWaiting(messages, [call()]).map((one) => describeLatestActivity(one))).toEqual(['Waits for your yes', null]);
    // Also in the step of a workflow.
    const step = { title: 'Write', state: 'now', part: 1, seats: [{ agent: 'claude', runId: 'run-1' }] } as WorkflowViewStep;
    const writing = { id: 'm-1', runId: 'run-1', agentId: 'claude', status: 'streaming', kind: 'reply', role: 'assistant' } as MessageRecord;
    expect(describeSeats(step, [writing])).toBe('Claude is writing');
    expect(describeSeats(step, withWaiting([writing], [call()]))).toBe('Claude waits for your yes');
  });
});

describe('words for a connection', () => {
  it('says its state and what its tools may do', () => {
    expect(describeState(connection())).toBe('Ready');
    expect(describeState(connection({ problem: { kind: 'sign_in', at: 0 } }))).toBe('Needs your sign-in on the Mac');
    expect(describeState(connection({ isOn: false, problem: { kind: 'not_finished', at: 0 } }))).toMatch(/^Not finished yet/);
    expect(describeState(connection({ isOn: false }))).toBe('Switched off');
    expect(describeTools(connection())).toBe('2 of 3 tools on, 1 runs without asking');
    expect(describeTools(connection({ tools: [tool('a'), tool('b')] }))).toBe('2 tools on, all run without asking');
    expect(describeNews(connection())).toBeNull();
  });

  it('tells what a service changed, what is new and what is gone, as the page on the Mac does', () => {
    const CHANGED = tool('a', { news: 'changed' });
    const NEW = tool('b', { news: 'new' });
    const GONE = tool('c', { news: 'gone' });
    const said = (...tools: ToolView[]) => describeNews(connection({ tools: [tool('x'), ...tools] }));
    expect(said()).toBeNull();
    expect(said(CHANGED)).toBe('Notion changed 1 tool. It is off until you have looked at it on your Mac.');
    expect(said(NEW, NEW)).toBe('Notion has 2 new tools. They are off until you have looked at them on your Mac.');
    expect(said(GONE)).toBe('Notion no longer has 1 tool.');
    expect(said(CHANGED, NEW, NEW, GONE)).toBe('Notion changed 1 tool, has 2 new tools and no longer has 1 tool. They are off until you have looked at them on your Mac.');
    for (const tools of [[CHANGED], [NEW, GONE], [GONE], [CHANGED, NEW, GONE], []]) {
      const kept = tools.map((one) => ({ ...one, given: one.name, schema: {}, digest: one.name }));
      expect(said(...tools)?.replace(' on your Mac', '')).toBe(newsInWords({ name: 'Notion', tools: kept }) ?? undefined);
    }
  });

  it('says when agents ask', () => {
    const asking = (...tools: ToolView[]) => describeAsking({ tools });
    expect(asking(tool('a'), tool('b', { looks: false, rule: 'ask' }))).toBe('asks you before it changes something');
    expect(asking(tool('a', { rule: 'ask' }), tool('b', { looks: false, rule: 'ask' }))).toBe('asks you every time');
    expect(asking(tool('a'))).toBe('only looks things up');
    expect(asking(tool('b', { looks: false }))).toBe('may change some things without asking');
    expect(asking(tool('a', { rule: 'off' }))).toBe('all its tools are off');
  });

  it('says what runs here without asking since the owner said "always"', () => {
    const tools = [tool('a'), tool('b', { looks: false, rule: 'ask', title: 'Create page' })];
    expect(describeAlways(connection())).toEqual([]);
    expect(describeAlways(connection({ tools, alwaysHere: ['Create page'] }))).toEqual([
      'You said “Always in this conversation” to Create page, so it runs here without asking. To be asked again, switch Notion off and on.',
    ]);
    expect(describeAsking({ tools, alwaysHere: ['Create page'] })).toBe('may change some things without asking');
  });

  it('says which agents do not get it, and why', () => {
    const all = overviewOf([connection({ agents: ['claude'] })]);
    const asked = ['claude', 'codex', 'grok', 'antigravity'] as const;
    expect(describeWithout(all.connections[0]!, asked, all)).toEqual(['ChatGPT cannot use Notion. That is set on your Mac.']);
    expect(describeUnable(asked, all)).toEqual([
      'Update Grok on your Mac to use connections.',
      'Antigravity answers over the paid API here, so it cannot use connections.',
    ]);
    expect(asked.map((agent) => blockOf(agent, all.connections[0]!, all))).toEqual([null, 'mac', 'too_old', 'paid']);
    expect(describeTooMany([connection()])).toBeNull();
    expect(describeTooMany([connection({ tools: Array.from({ length: 31 }, (_, i) => tool(`t${i}`)) })])).toMatch(/^That is 31 tools\./);
  });

  it('stands next to the web and the folder', () => {
    const web = { ...NEW_CONVERSATION, webAccess: true };
    expect(describeChoices(NEW_CONVERSATION, null, [])).toBe(describeChoices(NEW_CONVERSATION, null));
    expect(describeChoices(NEW_CONVERSATION, null, ['Notion'])).toBe('Notion');
    expect(describeChoices(web, null, ['Notion'])).toBe('Web + Notion');
    expect(describeChoices(NEW_CONVERSATION, null, ['Notion', 'Linear', 'Files'])).toBe('3 connections');
  });
});

describe('what the library needs of a connection', () => {
  const entry = (needs: Wish[], prefer: ProviderId[] = []) =>
    ({ item: { kind: 'workflow', title: 'Tidy up', needs, helps: [], prefer, steps: [{ title: 'Look', who: 'any', agents: 1 }, { title: 'Write', who: { same: 1 }, agents: 1 }] } }) as unknown as LibraryEntry;
  const ready = (['antigravity', 'claude', 'codex'] as const).map((provider) => ({ provider, enabled: true, ready: true, authStatus: 'ok', transport: 'cli-oneshot', circuitState: 'closed' }) as ProviderHealth);
  const steps = (one: LibraryEntry, connections: ConnectionView[]) =>
    castNow(one, ready, null, overviewOf(connections)).cast.seats.map(({ agent }) => agent);

  it('gives the steps to whoever may use it', () => {
    expect(steps(entry([]), [connection()])).toEqual(['antigravity', 'antigravity']);
    expect(steps(entry(['connection:notion']), [connection()])).toEqual(['claude', 'claude']);
    expect(steps(entry(['connection:notion'], ['codex']), [connection()])).toEqual(['codex', 'codex']);
    expect(steps(entry(['connection:notion', 'connection:linear']), [connection(), connection({ service: 'linear', agents: ['codex'] })])).toEqual(['codex', 'codex']);
    // Nobody can, or nothing is known: as for any other workflow.
    expect(steps(entry(['connection:notion']), [connection({ isOn: false })])).toEqual(['antigravity', 'antigravity']);
    expect(steps(entry(['connection:notion']), [])).toEqual(['antigravity', 'antigravity']);
    expect(castNow(entry(['connection:notion']), ready, null, null).cast.seats[0]!.agent).toBe('antigravity');
  });
});

describe('the question of an agent', () => {
  const asked = (calls: ToolCallView[], more: Partial<Parameters<typeof QuestionCard>[0]> = {}) =>
    show(createElement(QuestionCard, { calls, online: true, onAnswer, ...more }));
  let answers: CallAnswer[];
  let result: AnswerResult | null;
  const onAnswer = async (_call: ToolCallView, answer: CallAnswer) => {
    answers.push(answer);
    return result;
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    answers = [];
    result = 'taken';
  });

  /** jsdom has no sizes, so a text says itself how much of it is in its box. */
  const sizeTexts = (scrollHeight: number, clientHeight: number) => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight);
  };

  it('says who wants to do what, where and with what, in the order it is sent', async () => {
    await asked([call()]);
    const text = host.textContent!;
    const order = ['Claude wants to use Notion', 'Create page', 'changes something', 'title', 'Offsite in June', 'parent', 'Team notes', 'Allow once'];
    expect(order.map((part) => text.indexOf(part))).toEqual([...order.map((part) => text.indexOf(part))].sort((a, b) => a - b));
    expect(text).toContain('Without your answer by');
    expect(host.querySelector('section')!.getAttribute('aria-labelledby')!.split(' ').map((id) => document.getElementById(id)!.textContent)).toEqual([
      'Claude wants to use Notion', 'Create page changes something',
    ]);
  });

  it('is refused with one tap, at once', async () => {
    await asked([call()]);
    expect(button('No')!.disabled).toBe(false);
    expect(button('Allow once')!.disabled).toBe(true);
    await tap('No');
    expect(answers).toEqual([{ say: 'no' }]);
  });

  it('is not allowed by a tap that was meant for what was there before', async () => {
    await asked([call()]);
    await wait(599);
    expect(button('Allow once')!.disabled).toBe(true);
    await wait(1);
    await tap('Allow once');
    expect(answers).toEqual([{ say: 'once' }]);
  });

  it('is only allowed after a long text was read to its end', async () => {
    sizeTexts(900, 200);
    await asked([call({ question: { ...call().question!, args: [['content', 'Long '.repeat(400)]] } })]);
    await wait(600);
    expect(button('Allow once')!.disabled).toBe(true);
    expect(button('No')!.disabled).toBe(false);
    expect(host.textContent).toContain('To allow it, read the long text to its end first.');
    expect(host.textContent).toContain('2,000 characters');
    const box = host.querySelector<HTMLElement>('.question-text')!;
    expect(box.tabIndex).toBe(0);
    await act(async () => {
      box.scrollTop = 700;
      box.dispatchEvent(new Event('scroll'));
    });
    expect(button('Allow once')!.disabled).toBe(false);
    // Going back up does not take it back.
    await act(async () => {
      box.scrollTop = 0;
      box.dispatchEvent(new Event('scroll'));
    });
    expect(button('Allow once')!.disabled).toBe(false);
  });

  it.each([
    ['by a scroll', async () => act(async () => void document.body.dispatchEvent(new Event('scroll')))],
    ['by something that got shorter above it', () => wait(300)],
  ])('is only allowed after everything came out from behind the buttons, %s', async (_how, moved) => {
    let covered = 40;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: this.tagName === 'SPAN' ? covered : 0 } as DOMRect;
    });
    await asked([call()]);
    await wait(900);
    expect(button('Allow once')!.disabled).toBe(true);
    expect(button('No')!.disabled).toBe(false);
    expect(host.textContent).toContain('To allow it, scroll down and look at all of it first.');
    covered = 0;
    await moved();
    expect(button('Allow once')!.disabled).toBe(false);
    expect(host.textContent).toContain('You have seen all of it.');
  });

  it('counts as seen only what the owner could see, also when the Mac was away at first', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: this.tagName === 'SPAN' ? 40 : 0 } as DOMRect;
    });
    await asked([call()], { online: false });
    await wait(5_000);
    await asked([call()]);
    expect(button('Allow once')!.disabled).toBe(true);
    await wait(600);
    expect(button('Allow once')!.disabled).toBe(true);
    expect(host.textContent).toContain('To allow it, scroll down and look at all of it first.');
  });

  it('is not allowed by a second tap on what takes its place for a moment', async () => {
    await asked([call()]);
    await wait(600);
    const isTooSoon = async () => {
      expect(button('Allow once')!.disabled).toBe(true);
      await wait(600);
      expect(button('Allow once')!.disabled).toBe(false);
    };
    await tap('Always in this conversation');
    await tap('Not now');
    await isTooSoon();
    await tap('No, and say why');
    await tap('Back');
    await isTooSoon();
    await asked([call()], { online: false });
    await asked([call()]);
    await isTooSoon();
  });

  it('says why it comes once more after a yes, and wants a new look', async () => {
    await asked([call()]);
    await wait(600);
    await tap('Allow once');
    await asked([over({ state: 'allowed', decidedBy: 'owner', decidedAt: AT })]);
    expect(host.textContent).toContain('Allowed. Notion is working on it…');
    await asked([call({ because: 'again', doneBeforeAt: AT, askedAt: AT + 1_000 })]);
    expect(host.querySelector('.question-warnings')!.textContent).toMatch(/^The same was already done in this conversation at 10:44/);
    expect(button('Allow once')!.disabled).toBe(true);
    await wait(600);
    expect(button('Allow once')!.disabled).toBe(false);
    expect(host.querySelectorAll('section')).toHaveLength(1);
  });

  it('keeps its place between the others when it comes once more', async () => {
    const [claude, grok] = [call({ id: 'a' }), call({ id: 'b', agent: 'grok' })];
    const agents = () => [...host.querySelectorAll('h3')].map((title) => title.textContent!.split(' ')[0]);
    await asked([claude, grok]);
    await asked([grok, { ...claude, because: 'again', doneBeforeAt: AT, askedAt: AT + 1_000 }, call({ id: 'c', agent: 'codex' })]);
    expect(agents()).toEqual(['Claude', 'Grok', 'ChatGPT']);
    expect(host.querySelector('section')!.textContent).toContain('The same was already done');
  });

  it('does not offer for ever what this tool may already do', async () => {
    await asked([call({ because: 'secret', question: { ...call().question!, isFree: true } })]);
    await wait(600);
    expect(button('Always in this conversation')).toBeUndefined();
    expect(host.textContent).toContain('Otherwise Create page runs without asking in this conversation.');
    await tap('Allow once');
    expect(answers).toEqual([{ say: 'once' }]);
  });

  it('counts every long text, and opening one as reading it', async () => {
    sizeTexts(900, 200);
    const long = 'Long '.repeat(400);
    await asked([call({ question: { ...call().question!, args: [['a', long], ['b', long]] } })]);
    await wait(600);
    await tap('Show all');
    expect(button('Allow once')!.disabled).toBe(true);
    await tap('Show all');
    expect(button('Allow once')!.disabled).toBe(false);
  });

  it('asks once more before it is allowed for the whole conversation', async () => {
    await asked([call()]);
    await wait(600);
    await tap('Always in this conversation');
    expect(host.textContent).toContain('Claude and the others may then use Create page in this conversation without asking, whatever it sends. You are still asked when that holds something like a password, a mail address that you did not name, or a field that Notion did not describe, and before the same change is made again.');
    await wait(600);
    await tap('Yes, always here');
    expect(answers).toEqual([{ say: 'always' }]);
  });

  it('names for a tool that only looks things up what else is still asked', () => {
    expect(sayAlways('Grok', { title: 'Search', connection: 'Notion', looks: true })).toBe(
      'Grok and the others may then use Search in this conversation without asking, whatever it sends. You are still asked when that holds something like a password, an address that you did not name, a field that Notion did not describe, or a lot of text.',
    );
  });

  it('takes a reason along with a no', async () => {
    await asked([call()]);
    await tap('No, and say why');
    const field = host.querySelector('input')!;
    expect(host.querySelector('label')!.textContent).toContain('Tell Claude why');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Use the team page');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await tap('Send my no');
    expect(answers).toEqual([{ say: 'no', why: 'Use the team page' }]);
  });

  it('keeps its place after it ended, without its buttons', async () => {
    await asked([call()]);
    await tap('No');
    await asked([over({ state: 'refused', reason: 'said_no', decidedBy: 'owner', decidedOn: 'your iPhone' })]);
    expect(host.textContent).toContain('Refused. Claude goes on without it.');
    expect(host.textContent).toContain('Offsite in June');
    expect(host.querySelector('.question-answers')!.hasAttribute('inert')).toBe(true);
  });

  it('does not come back for a step that was over when the conversation was opened', async () => {
    await asked([over({ state: 'done' })]);
    expect(host.textContent).toBe('');
  });

  it('says what a tap led to when the question is still open', async () => {
    const problem = async (next: AnswerResult | null) => {
      result = next;
      await tap('Allow once');
      return host.querySelector('[role="alert"]')?.textContent;
    };
    await asked([call()]);
    await wait(600);
    expect(await problem('proof_old')).toBe('Please tap once more.');
    expect(await problem(null)).toMatch(/was not finished, so nothing was allowed\. If it does not work any more, set it up again in Library → Connections\.$/);
    expect(await problem('other')).toBe('Claude wants something else by now. Look at it again.');
    expect(await problem('over')).toBe('It is too late for this one. Nothing was done.');
  });

  it('can be refused, but not allowed, on a device that is not set up', async () => {
    const onSetUp = vi.fn();
    await asked([call({ question: { ...call().question!, challenges: null } })], { onSetUp });
    expect(button('Allow once')).toBeUndefined();
    expect(host.textContent).toContain('Say yes on a phone that is set up, or on your Mac');
    await tap('Set this device up');
    expect(onSetUp).toHaveBeenCalledOnce();
    await tap('No');
    expect(answers).toEqual([{ say: 'no' }]);
  });

  it('names the address that works where no device can say yes', async () => {
    vi.mocked(yes.whyNoYes).mockReturnValue('Open http://localhost:8787 to say yes here.');
    await asked([call({ question: { ...call().question!, challenges: null } })], { onSetUp: vi.fn() });
    expect(host.textContent).toContain('Open http://localhost:8787 to say yes here.');
    expect(button('Set this device up')).toBeUndefined();
    expect(button('No')!.disabled).toBe(false);
  });

  it('cannot be answered while the Mac cannot be reached', async () => {
    await asked([call()], { online: false });
    expect(button('No')).toBeUndefined();
    expect(host.textContent).toContain('You can answer when your Mac can be reached.');
  });
});

describe('the way to a question', () => {
  const thread = (id: string, waitingCalls?: number) => ({ id, title: `About ${id}`, waitingCalls }) as ThreadSummary;
  const bar = (threads: ThreadSummary[], calls: ToolCallView[], onOpenThread = vi.fn()) =>
    show(createElement(QuestionBar, { threads, activeThreadId: 'a', calls, onOpenThread }));

  it('is missing while nothing waits', async () => {
    await bar([thread('a'), thread('b')], [over({ state: 'done' })]);
    expect(host.innerHTML).toBe('');
  });

  it('leads to another conversation', async () => {
    const onOpenThread = vi.fn();
    await bar([thread('a'), thread('b', 1), thread('c', 2)], [], onOpenThread);
    expect(host.textContent).toContain('A question for you in “About b” and in 1 more');
    await act(async () => host.querySelector('button')!.click());
    expect(onOpenThread).toHaveBeenCalledWith('b');
  });

  it('is read out, without taking the focus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await bar([thread('a', 1)], [call()]);
    expect(host.querySelector('[role="status"]')!.textContent).toBe('');
    await wait(100);
    expect(host.querySelector('[role="status"]')!.textContent).toBe('Claude wants to use Notion: Create page. It waits for your answer.');
    expect(document.activeElement).toBe(document.body);
    await bar([thread('a', 1)], [call({ because: 'again' })]);
    await wait(100);
    expect(host.querySelector('[role="status"]')!.textContent).toBe('Claude wants to use Notion once more: Create page. It waits for your answer.');
  });
});

describe('what a run says beside a question', () => {
  const MIXING = 'This run can use Notion and Tracker. Words from one could end up in the other.';
  let state: ReturnType<typeof useRunNotices>;
  function Probe({ threadId = 'a', isAsked = false }: { threadId?: string; isAsked?: boolean }) {
    state = useRunNotices(threadId, isAsked);
    return null;
  }
  const probe = (props: Parameters<typeof Probe>[0] = {}) => show(createElement(Probe, props));
  const tell = (message = MIXING, from = 'a') => act(async () => state.tell(from, message));

  it('is there for a moment, and only once', async () => {
    vi.useFakeTimers();
    await probe();
    await tell();
    await tell();
    expect(state.notices).toEqual([MIXING]);
    await wait(5_900);
    expect(state.notices).toEqual([MIXING]);
    await wait(200);
    expect(state.notices).toEqual([]);
  });

  it('waits while the owner is asked, and is there for its whole time after that', async () => {
    vi.useFakeTimers();
    await probe();
    await tell();
    await wait(3_000);
    await probe({ isAsked: true });
    await tell('Claude does the part of Grok.');
    expect(state.notices).toEqual([]);
    await wait(60_000);
    await probe();
    expect(state.notices).toEqual([MIXING, 'Claude does the part of Grok.']);
    await wait(5_900);
    expect(state.notices).toHaveLength(2);
    await wait(200);
    expect(state.notices).toEqual([]);
  });

  it('stays with its own conversation', async () => {
    vi.useFakeTimers();
    await probe({ threadId: 'b' });
    await tell();
    expect(state.notices).toEqual([]);
    await probe();
    expect(state.notices).toEqual([MIXING]);
  });
});

describe('below an answer', () => {
  const saved: ToolActivity[] = [{ kind: 'connection', detail: 'Notion: Create page', outcome: 'used', callId: 'call-1' }];
  const used = (calls: ToolCallView[], activity = saved) =>
    show(createElement(ToolCallsHere.Provider, { value: calls }, createElement(UsedList, { messageId: 'm-1', activity })));

  it('shows what was sent and what came back as plain text', async () => {
    const load = vi.spyOn(connectionsApi, 'call').mockResolvedValue({
      ...over({ state: 'done', decidedBy: 'owner', decidedAt: AT, decidedOn: 'your iPhone' }),
      args: [['title', '<b>Offsite</b>']], result: '<img src=x> [a](https://example.org)', resultChars: 40,
    });
    await used([over({ state: 'done', decidedBy: 'owner', decidedAt: AT })]);
    expect(load).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector('details')!.open = true;
      host.querySelector('details')!.dispatchEvent(new Event('toggle'));
    });
    expect(host.textContent).toMatch(/You said yes at 10:44.* on your iPhone\./);
    expect(host.textContent).toContain('This came from Notion. It may be wrong.');
    expect(host.textContent).toContain('<img src=x> [a](https://example.org)');
    expect(host.querySelector('img, a, b')).toBeNull();
  });

  it('says what was saved with the answer when the Mac cannot be asked', async () => {
    await used([]);
    expect(host.textContent).toBe('Notion: Create page');
  });

  it('leaves out what still waits', async () => {
    await used([call()]);
    expect(host.textContent).toBe('');
  });

  it('also says what no answer could note down, because the app ended in the middle of it', async () => {
    const lost = over({ id: 'call-2', state: 'unknown', reason: 'lost' });
    await used([lost, over({ id: 'call-3', state: 'stopped', reason: 'restarted' }), over({ id: 'other', messageId: 'm-2', state: 'done' })], []);
    expect([...host.querySelectorAll('summary')].map((line) => line.textContent)).toEqual([
      'Not known if done: Notion, Create page · the answer was lost',
      'Not done: Notion, Create page · the app was restarted',
    ]);
  });
});

describe('the steps of a conversation', () => {
  let state: ToolCallsState;
  function Probe(props: { threadId: string | null; signs: string; credentialId: string | null }) {
    state = useToolCalls(props.threadId, { live: true, signs: props.signs, credentialId: props.credentialId });
    return null;
  }
  const probe = (props: Parameters<typeof Probe>[0]) => show(createElement(Probe, props));

  beforeEach(() => void vi.useFakeTimers());

  it('asks for nothing where nothing was connected', async () => {
    const ask = vi.spyOn(connectionsApi, 'calls').mockResolvedValue([]);
    await probe({ threadId: 'a', signs: '', credentialId: null });
    await wait(10 * 60_000);
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks again after an event, and before what it signs is too old', async () => {
    const ask = vi.spyOn(connectionsApi, 'calls').mockResolvedValue([call()]);
    await probe({ threadId: 'a', signs: 'r running', credentialId: 'key-1' });
    await wait(150);
    expect(ask).toHaveBeenCalledTimes(1);
    act(() => {
      state.reloadSoon();
      state.reloadSoon();
    });
    await wait(150);
    expect(ask).toHaveBeenCalledTimes(2);
    await wait(4 * 60_000);
    expect(ask).toHaveBeenCalledTimes(3);
    await probe({ threadId: 'a', signs: 'r running', credentialId: 'key-2' });
    await wait(150);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('never shows the steps of another conversation', async () => {
    vi.spyOn(connectionsApi, 'calls').mockResolvedValue([call()]);
    await probe({ threadId: 'a', signs: 'x', credentialId: null });
    await wait(150);
    expect(state.calls).toHaveLength(1);
    await probe({ threadId: 'b', signs: '', credentialId: null });
    expect(state.calls).toHaveLength(0);
  });

  it('sends a no without asking for a face, and a yes only with it', async () => {
    vi.spyOn(connectionsApi, 'calls').mockResolvedValue([call()]);
    const send = vi.spyOn(connectionsApi, 'answer').mockResolvedValue('taken');
    const proof = { clientData: 'c', authData: 'a', signature: 's' };
    const sign = vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    await probe({ threadId: 'a', signs: 'x', credentialId: 'key-1' });
    await act(async () => void (await state.answer(call(), { say: 'no', why: '  ' })));
    expect(send).toHaveBeenLastCalledWith('call-1', { answer: 'no' });
    expect(sign).not.toHaveBeenCalled();
    await act(async () => void (await state.answer(call(), { say: 'always' })));
    expect(sign).toHaveBeenLastCalledWith('YWx3YXlz', 'key-1');
    expect(send).toHaveBeenLastCalledWith('call-1', { answer: 'always', digest: 'd-1', proof });
    sign.mockResolvedValue(null);
    let result: AnswerResult | null = 'taken';
    await act(async () => void (result = await state.answer(call(), { say: 'once' })));
    expect(result).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('what is on in a conversation', () => {
  let state: ConnectionsState | null;
  type ProbeProps = Partial<Parameters<typeof useConnections>[0]>;
  function Probe(props: ProbeProps) {
    state = useConnections({ live: true, allowed: true, shown: false, threadId: 'a', hasQuestion: false, ...props });
    return null;
  }
  const probe = (props: ProbeProps = {}) => show(createElement(Probe, props));
  const proof = { clientData: 'c', authData: 'a', signature: 's' };

  it('asks for nothing while nothing on the screen is about it', async () => {
    const ask = vi.spyOn(connectionsApi, 'overview').mockResolvedValue(overviewOf([]));
    await probe();
    expect(ask).not.toHaveBeenCalled();
    await probe({ shown: true });
    expect(ask).toHaveBeenCalledWith('a');
    await probe({ hasQuestion: true, threadId: 'b' });
    expect(ask).toHaveBeenLastCalledWith('b');
  });

  it('knows what could be switched on for the library', async () => {
    vi.spyOn(connectionsApi, 'overview').mockResolvedValue(
      overviewOf([connection(), connection({ id: 'l', service: 'linear', isOn: false }), connection({ id: 's', service: 'sentry', problem: { kind: 'sign_in', at: AT } })]),
    );
    const known = () => Promise.all(['notion', 'linear', 'sentry', 'airtable'].map((service) => state!.canBeOn(service)));
    // Before anything about them was on screen, and after that.
    await probe();
    expect(await known()).toEqual([true, false, false, false]);
    await probe({ shown: true });
    expect(await known()).toEqual([true, false, false, false]);
  });

  it('counts only what agents can use', async () => {
    vi.spyOn(connectionsApi, 'overview').mockResolvedValue(
      overviewOf([
        connection({ isOnHere: true }),
        connection({ id: 'l', name: 'Linear', service: 'linear', isOnHere: true, problem: { kind: 'sign_in', at: 0 } }),
        connection({ id: 'f', name: 'Files', service: 'files', isOnHere: false }),
      ]),
    );
    await probe({ shown: true });
    expect(state!.namesOn).toEqual(['Notion']);
    expect([state!.isOn('notion'), state!.isOn('linear')]).toEqual([true, false]);
  });

  it('knows how many there are before the Mac has said their names', async () => {
    vi.spyOn(connectionsApi, 'overview').mockRejectedValue(new Error('away'));
    await probe({ idsOn: ['x', 'y'] });
    expect(state!.namesOn).toHaveLength(2);
    expect(state!.failed).toBe(true);
  });

  it('switches one on for the next conversation, and only with a yes', async () => {
    const ask = vi.spyOn(connectionsApi, 'overview').mockResolvedValue(overviewOf([connection({ challenge: 'dXNl', isOnHere: false })]));
    const use = vi.spyOn(connectionsApi, 'switchOn').mockImplementation(async () => {
      ask.mockResolvedValue(overviewOf([connection({ isOnHere: true })]));
      return 'taken';
    });
    const sign = vi.spyOn(yes, 'sayYes').mockResolvedValue(null);
    await probe({ shown: true, threadId: null });
    let problem: string | null = null;
    await act(async () => void (problem = await state!.switchOn('notion-1')));
    expect(problem).toMatch(/ was not finished, so it stays off\. If it does not work any more, set it up again in Library → Connections\.$/);
    expect(use).not.toHaveBeenCalled();
    expect(state!.forNewThread).toEqual([]);
    sign.mockResolvedValue(proof);
    await act(async () => void (await state!.switchOn('notion-1')));
    expect(use).toHaveBeenCalledWith(null, 'notion-1', proof);
    expect(state!.forNewThread).toEqual(['notion-1']);
    await probe({ threadId: 'b' });
    await probe({ threadId: null });
    expect(state!.forNewThread).toEqual([]);
  });

  it('forgets one for the next conversation once the permission for it is over', async () => {
    const ask = vi.spyOn(connectionsApi, 'overview').mockResolvedValue(overviewOf([connection({ challenge: 'dXNl', isOnHere: true })]));
    vi.spyOn(connectionsApi, 'switchOn').mockResolvedValue('taken');
    vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    await probe({ shown: true, threadId: null });
    await act(async () => void (await state!.switchOn('notion-1')));
    ask.mockResolvedValue(overviewOf([connection({ isOnHere: false })]));
    await act(async () => state!.refresh());
    expect(state!.forNewThread).toEqual([]);
  });

  it('takes one back, and asks for no second yes while the first one counts', async () => {
    vi.spyOn(connectionsApi, 'overview').mockResolvedValue(overviewOf([connection({ isOnHere: true })]));
    const sign = vi.spyOn(yes, 'sayYes');
    const off = vi.spyOn(connectionsApi, 'switchOff').mockResolvedValue();
    await probe({ shown: true, threadId: null });
    expect(state!.forNewThread).toEqual([]);
    await act(async () => void (await state!.switchOn('notion-1')));
    expect(state!.forNewThread).toEqual(['notion-1']);
    expect(sign).not.toHaveBeenCalled();
    await act(async () => void (await state!.switchOff('notion-1')));
    expect(off).toHaveBeenCalledWith('new', 'notion-1');
    expect(state!.forNewThread).toEqual([]);
  });

  it('asks for no yes when that would be too many tools', async () => {
    const many = (id: string, count: number, more: Partial<ConnectionView> = {}) =>
      connection({ id, tools: Array.from({ length: count }, (_, i) => tool(`${id}-${i}`)), challenge: 'dXNl', isOnHere: false, ...more });
    const on = many('on', 40, { isOnHere: true });
    vi.spyOn(connectionsApi, 'overview').mockResolvedValue(overviewOf([on, many('much', 21), many('fits', 20), many('other', 60, { isOnHere: false })]));
    const sign = vi.spyOn(yes, 'sayYes').mockResolvedValue(null);
    await probe({ shown: true });
    let problem: string | null = null;
    await act(async () => void (problem = await state!.switchOn('much')));
    expect(problem).toBe('That would be 61 tools, 60 is the most. Switch some off on your Mac.');
    expect(sign).not.toHaveBeenCalled();
    await act(async () => void (problem = await state!.switchOn('fits')));
    expect(problem).toContain('was not finished, so it stays off.');
    expect(sign).toHaveBeenCalledOnce();
  });

  it('says why it did not work', async () => {
    vi.spyOn(connectionsApi, 'overview').mockResolvedValue(overviewOf([connection({ challenge: 'dXNl' })]));
    vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    vi.spyOn(connectionsApi, 'switchOn').mockRejectedValue(
      new ApiClientError({ message: 'That would be 72 tools, 60 is the most.', status: 409 } as never),
    );
    await probe({ shown: true });
    let problem: string | null = null;
    await act(async () => void (problem = await state!.switchOn('notion-1')));
    expect(typeof problem).toBe('string');
  });
});

describe('the places of connections', () => {
  const state = (overview: ConnectionsOverview | null, more: Partial<ConnectionsState> = {}): ConnectionsState => ({
    overview, failed: false, isOnHere: () => false, isOn: () => false, canBeOn: async () => false, on: [], namesOn: [], forNewThread: [],
    refresh: async () => {}, switchOn: async () => null, switchOff: async () => null, lower: async () => null, setUp: async () => null, ...more,
  });
  const pane = (value: ConnectionsState) => createElement(ConnectionsPane, { connections: value, onToast: () => {} });
  const switches = (value: ConnectionsState, agents = ['claude', 'codex'] as never) =>
    createElement(ConnectionSwitches, { connections: value, agents, onOpenPane: () => {}, onToast: () => {} });

  it('explains connections and how to start while there are none', () => {
    const html = renderToStaticMarkup(pane(state(overviewOf([], { yesKey: null }))));
    expect(html).toContain('Connections let your agents use services');
    expect(html).toContain('npm run connections');
    expect(html).not.toContain('skill');
  });

  it('is missing in a conversation while there are none', () => {
    expect(renderToStaticMarkup(switches(state(overviewOf([]))))).toBe('');
    expect(renderToStaticMarkup(switches(state(null)))).toBe('');
  });

  it('says for each who gets it and when it asks', () => {
    const missing = connection({ id: 'l', name: 'Linear', problem: { kind: 'sign_in', at: 0 } });
    const html = renderToStaticMarkup(switches(state(overviewOf([connection(), missing]))));
    expect(html).toContain('Claude and ChatGPT · asks you before it changes something');
    expect(html).toContain('Needs your sign-in on the Mac');
    expect(html).not.toContain('When several agents');
  });

  it('leads to setting this device up instead of asking for a face that it does not know', async () => {
    const switchOn = vi.fn(async () => null);
    await show(switches(state(overviewOf([connection()], { yesKey: null }), { switchOn })));
    await act(async () => host.querySelector<HTMLElement>('[role="switch"], button, input')!.click());
    expect(switchOn).not.toHaveBeenCalled();
    expect(host.textContent).toContain('First let this device say yes. It takes a minute at your Mac.');
  });

  it('only offers less than there is', async () => {
    const lower = vi.fn(async () => null);
    await show(pane(state(overviewOf([connection()]), { lower })));
    expect(host.textContent).toContain('Ready · 2 of 3 tools on, 1 runs without asking · Claude and ChatGPT');
    await act(async () => host.querySelector<HTMLElement>('.connection-head')!.click());
    const selects = [...host.querySelectorAll('select')];
    expect(selects.map((one) => [...one.options].map(({ value }) => value))).toEqual([['free', 'ask', 'off'], ['ask', 'off']]);
    await act(async () => {
      selects[1]!.value = 'off';
      selects[1]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(lower).toHaveBeenCalledWith('notion-1', { tools: { create: 'off' } });
    expect(host.textContent).toContain('To allow more, use your Mac.');
  });

  it('says before it is switched off how many scheduled tasks will pause, and has them looked at again after that', async () => {
    const task = (state: ScheduleView['state'], connections?: string[]) => ({ state, task: { connections } }) as ScheduleView;
    const [lower, onLowered] = [vi.fn(async (): Promise<string | null> => null), vi.fn()];
    const ask = async (tasks?: ScheduleView[]) => {
      await show(createElement(ConnectionsPane, { key: Math.random(), connections: state(overviewOf([connection()]), { lower }), tasks, onToast: () => {}, onLowered }));
      await act(async () => host.querySelector<HTMLElement>('.connection-head')!.click());
      await tap('Switch off');
      return host.querySelector('.second-tap .option-card-desc')!.textContent;
    };
    const others = [task('on', ['other-1']), task('on'), task('off', ['notion-1']), task('paused', ['notion-1'])];
    const plain = 'Agents stop using Notion now, in every conversation. To switch it on again, use your Mac.';
    expect(await ask()).toBe(plain);
    expect(await ask(others)).toBe(plain);
    expect(await ask([...others, task('on', ['notion-1'])])).toBe(plain.replace(' To', ' 1 scheduled task uses it and will pause. To'));
    expect(await ask([task('on', ['notion-1', 'other-1']), task('on', ['notion-1'])])).toContain('. 2 scheduled tasks use it and will pause. ');
    vi.useFakeTimers();
    await ask();
    await wait(700);
    await tap('Switch it off');
    expect(lower).toHaveBeenCalledWith('notion-1', { isOn: false });
    expect(onLowered).toHaveBeenCalledOnce();
  });

  it('begins with setting this device up as long as it cannot say yes, and says what for', async () => {
    const here = (yesKey: ConnectionsOverview['yesKey']) => show(pane(state(overviewOf([connection()], { yesKey }))));
    const isFirst = () => host.querySelector('.connections-pane')!.firstElementChild!.textContent!.startsWith('Saying yes on this device');
    await here(null);
    expect(isFirst()).toBe(true);
    expect(host.textContent).toMatch(/Not set up\. You need .+ to switch a connection on, and to say yes before an agent changes something\. Without it you can still say no here\./);
    expect(host.textContent).toContain('Get a number on your Mac with npm run connections, under “Let a phone say yes”. Then enter it here.');
    // That it worked is said in the same place.
    await here({ credentialId: 'a2V5' });
    expect(isFirst()).toBe(true);
    expect(host.textContent).toContain('This device can say yes with');
  });

  it('takes a number only as a whole', async () => {
    const setUp = vi.fn(async () => 'That number is not right.');
    await show(pane(state(overviewOf([connection()], { yesKey: null }), { setUp })));
    const field = host.querySelector<HTMLInputElement>('.saying-yes input')!;
    const send = host.querySelector<HTMLButtonElement>('.saying-yes button')!;
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('482 91');
    expect(send.disabled).toBe(true);
    await type('482 913');
    await act(async () => send.click());
    expect(setUp).toHaveBeenCalledWith('482913');
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('That number is not right.');
  });

  it('can set a device up once more that lost its key', async () => {
    const setUp = vi.fn(async () => null);
    await show(pane(state(overviewOf([connection()]), { setUp })));
    expect(host.textContent).toContain('This device can say yes with');
    const again = host.querySelector<HTMLDetailsElement>('.saying-yes-later')!;
    expect(again.open).toBe(false);
    expect(again.querySelector('summary')!.textContent).toBe('It does not work any more');
    again.open = true;
    const field = again.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '482913');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => again.querySelector('button')!.click());
    expect(setUp).toHaveBeenCalledWith('482913');
    await show(pane(state(overviewOf([connection()], { yesKey: { credentialId: 'key-2' } }), { setUp })));
    expect(host.querySelector<HTMLDetailsElement>('.saying-yes-later')!.open).toBe(false);
  });

  it('says where a skill comes from', () => {
    const html = renderToStaticMarkup(
      createElement(SkillSourceNote, { source: { link: 'https://example.org/skills/', commit: '1234567890', leftOut: ['2 scripts'] } }),
    );
    expect(html).toContain('example.org/skills');
    expect(html).toContain('version 1234567');
    expect(html).toContain('Left out: 2 scripts. AI-Collab never runs these.');
  });
});

describe('saying yes', () => {
  beforeEach(() => void vi.mocked(yes.whyNoYes).mockRestore?.());

  it('is called what the device calls it', () => {
    expect(yes.faceWords('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', 5)).toBe('Face ID');
    expect(yes.faceWords('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe('Touch ID');
    expect(yes.faceWords('Mozilla/5.0 (Linux; Android 16; Pixel 7)', 5)).toBe('Face ID or the device code');
  });

  it('names the address that works where a number cannot', () => {
    expect(yes.whyNoYes({ hostname: '127.0.0.1', port: '8787' })).toBe('Open http://localhost:8787 to say yes here.');
    expect(yes.whyNoYes({ hostname: '[::1]', port: '' })).toBe('Open http://localhost to say yes here.');
    expect(yes.whyNoYes({ hostname: 'example.ts.net', port: '' })).toBe('This browser cannot say yes. Use a phone that is set up, or your Mac.');
  });

  describe('with a key', () => {
    const bytes = (...values: number[]) => new Uint8Array(values).buffer;
    const make = vi.fn();
    const get = vi.fn();
    beforeEach(() => {
      make.mockReset().mockResolvedValue({
        rawId: bytes(251, 255),
        response: { getPublicKey: () => bytes(1, 2), getPublicKeyAlgorithm: () => -7 },
      });
      get.mockReset();
      Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create: make, get } });
    });
    afterEach(() => void Reflect.deleteProperty(navigator, 'credentials'));

    it('signs exactly what it was given, with the face or the code of the device', async () => {
      get.mockResolvedValue({ response: { clientDataJSON: bytes(1), authenticatorData: bytes(2), signature: bytes(3) } });
      expect(await yes.sayYes('-_8', 'AQI')).toEqual({ clientData: 'AQ', authData: 'Ag', signature: 'Aw' });
      const { publicKey } = get.mock.calls[0]![0];
      expect([...publicKey.challenge]).toEqual([251, 255]);
      expect([...publicKey.allowCredentials[0].id]).toEqual([1, 2]);
      expect(publicKey.userVerification).toBe('required');
      get.mockRejectedValue(new DOMException('', 'NotAllowedError'));
      expect(await yes.sayYes('-_8', 'AQI')).toBeNull();
      get.mockRejectedValue(new TypeError('broken'));
      await expect(yes.sayYes('-_8', 'AQI')).rejects.toThrow('broken');
    });

    it('makes one key, however often the number was mistyped', async () => {
      const send = vi.spyOn(connectionsApi, 'setYesKey').mockRejectedValueOnce(new Error('no')).mockResolvedValue();
      expect(await yes.setUpYes('111111')).toBe('Could not set that up. Try again.');
      expect(await yes.setUpYes('482913')).toBeNull();
      expect(make).toHaveBeenCalledOnce();
      expect(make.mock.calls[0]![0].publicKey.authenticatorSelection).toEqual({ authenticatorAttachment: 'platform', userVerification: 'required' });
      expect(send).toHaveBeenLastCalledWith({ code: '482913', credentialId: '-_8', spki: 'AQI', alg: -7 });
    });

    it('says that nothing is set up when the owner turned away', async () => {
      const send = vi.spyOn(connectionsApi, 'setYesKey').mockResolvedValue();
      make.mockRejectedValue(new DOMException('', 'NotAllowedError'));
      expect(await yes.setUpYes('482913')).toBe('That was not finished, so nothing is set up yet. Try again.');
      make.mockRejectedValue(new DOMException('', 'NotSupportedError'));
      expect(await yes.setUpYes('482913')).toBe('This device could not be set up. Say yes on your Mac instead.');
      expect(send).not.toHaveBeenCalled();
    });
  });
});
