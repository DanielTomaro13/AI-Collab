// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { ConnectionsOverview, ConnectionView, OwnerProof, TaskYes, ToolCallDetail, ToolCallView, ToolView } from '../src/shared/connections.js';
import type { ScheduledTask, ScheduleView } from '../src/shared/schedules.js';
import type { ProviderHealth, RunRecord } from '../src/shared/types.js';
import { ConnectionSwitches } from '../src/web/components/connections/ConnectionSwitches.js';
import { UsedCalls } from '../src/web/components/connections/UsedCalls.js';
import { ScheduleSheet, type EditedSchedule } from '../src/web/components/schedules/ScheduleSheet.js';
import { TaskLine } from '../src/web/components/schedules/TaskLine.js';
import { TaskList } from '../src/web/components/schedules/TaskList.js';
import { connectionsOfRun } from '../src/web/lib/access.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { connectionsApi } from '../src/web/lib/api-connections.js';
import { schedulesApi } from '../src/web/lib/api-schedules.js';
import { missingNeed } from '../src/web/lib/schedule-draft.js';
import { sayHeading, sayWhatWillHappen } from '../src/web/lib/schedule-words.js';
import { connectionsOfTask, REST_IS_LEFT_OUT, sayMixing, sayTaskHere, sayUses, withConnections } from '../src/web/lib/task-connections.js';
import { reasonOf } from '../src/web/lib/tool-calls.js';
import type { ConnectionsState } from '../src/web/lib/use-connections.js';
import * as yes from '../src/web/lib/yes.js';

/** A scheduled task that uses connections, on the screen. */

const tool = (title: string, more: Partial<ToolView> = {}): ToolView => ({ name: title, title, description: '', looks: true, rule: 'free', ...more });
const notes: ConnectionView = {
  id: 'notes-1', name: 'Notes', service: 'notes', kind: 'web', isOn: true, problem: null, agents: ['claude', 'antigravity'],
  tools: [tool('Search'), tool('Create page', { looks: false }), tool('Delete page', { looks: false, rule: 'ask' }), tool('Share', { news: 'new' })],
};
const linear: ConnectionView = { ...notes, id: 'linear-1', name: 'Linear', agents: ['claude', 'grok'], tools: [tool('List issues')] };
const asks: ConnectionView = { ...notes, id: 'asks-1', name: 'Asks', tools: [tool('Search', { rule: 'ask' })] };
const off: ConnectionView = { ...notes, id: 'off-1', name: 'Off', isOn: false };
const overviewOf = (...connections: ConnectionView[]): ConnectionsOverview => ({
  connections, agents: { claude: 'yes', antigravity: 'yes', grok: 'yes', codex: 'too_old' }, yesKey: { credentialId: 'key-1' }, waiting: [],
});

const task: ScheduledTask = {
  title: 'Learn a little', ask: 'What do you want to learn?', question: 'Spanish', text: '', needs: [], rule: { every: 'day', at: '06:30' },
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone, usefulMinutes: 300, tell: 'always', remembers: 1, who: [], prefer: [], web: false,
  projectId: null,
};
const view = (more: Partial<ScheduleView> = {}): ScheduleView => ({
  id: 'learn', task, fromId: null, state: 'on', why: null, nextDueAt: Date.now() + 3_600_000, threadId: 't', wishes: [], onDevice: null,
  updatedAt: 1, history: [], ...more,
});
const may = { web: true, files: true, changes: false };
const access = {
  agents: ['claude', 'antigravity', 'grok'].map((provider) => ({ provider, limit: may, supported: may })),
  projects: [{ id: 'shop', name: 'Corner shop', available: true, changes: false }],
} as unknown as AccessOverview;
const providers = ['claude', 'antigravity', 'grok'].map((provider) => ({ provider, transport: 'subscription', enabled: true, ready: true })) as unknown as ProviderHealth[];

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  vi.spyOn(yes, 'whyNoYes').mockReturnValue(null);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const draw = (what: ReactNode) => act(async () => root.render(what));
const isShown = (el: Element) => el.closest('[hidden]') === null;
const button = (name: string) => {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find((one) => isShown(one) && (one.getAttribute('aria-label') ?? one.textContent) === name);
  if (!found) throw new Error(`There is no button "${name}".`);
  return found;
};
const tap = (name: string) => act(async () => button(name).click());
const switchOf = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find((one) => one.getAttribute('aria-label') === name)!;
const isOn = (name: string) => switchOf(name).getAttribute('aria-checked') === 'true';
const text = () => [...host.querySelectorAll('.sheet-body, .sheet-footer')].filter(isShown).map((el) => el.textContent).join('\n');
const alert = () => [...host.querySelectorAll('[role="alert"]')].find(isShown)?.textContent;
const soon = () => act(async () => void vi.advanceTimersByTime(700));

describe('the words', () => {
  const agents = ['claude', 'antigravity', 'grok'] as const;
  const of = (ids: string[], overview: ConnectionsOverview) => connectionsOfTask({ ...task, connections: ids }, overview, agents);

  it('offer what can be used, and say why the rest cannot', () => {
    expect(connectionsOfTask(task, overviewOf(off), agents).rows).toEqual([]);
    const { rows, notes: said, problem, isForMac } = connectionsOfTask(task, overviewOf(notes, asks, off), agents);
    expect(rows).toEqual([
      { id: 'notes-1', name: 'Notes', isOn: false, isMissing: false, hint: 'It may look up: Search. It may also do without asking: Create page.' },
      { id: 'asks-1', name: 'Asks', isOn: false, isMissing: true, hint: 'All of it asks you first, and nobody is there to say yes.' },
    ]);
    expect([said, problem, isForMac]).toEqual([[], null, true]);
  });

  it('name the agents that cannot use it, and who is left', () => {
    expect(of(['notes-1'], overviewOf(notes)).notes).toEqual(['Grok cannot use Notes. That is set on your Mac.', 'So only Antigravity and Claude can do this task.']);
    const both = of(['linear-1', 'notes-1'], overviewOf(notes, linear));
    expect(both.notes.at(-1)).toBe('So only Claude can do this task.');
    expect(both.problem).toBeNull();
    const nobody = connectionsOfTask({ ...task, connections: ['linear-1', 'notes-1'] }, overviewOf(notes, linear), ['grok', 'antigravity']);
    expect(nobody.problem).toBe('None of its agents can use Notes and Linear together. Take one off, or choose other agents.');
    expect(connectionsOfTask({ ...task, connections: ['notes-1'] }, overviewOf(notes), ['grok']).problem).toBe('None of its agents can use Notes. Choose other agents.');
  });

  it('say that these are too many together, counted as the Mac counts them', () => {
    const many = (id: string, count: number, more: Partial<ConnectionView> = {}): ConnectionView => ({
      ...notes, id, name: id, tools: Array.from({ length: count }, (_, i) => tool(`${id} ${i}`, i === 0 ? {} : { rule: 'ask' })), ...more,
    });
    const [one, two, others] = [many('One', 40), many('Two', 21), many('Others', 21, { agents: ['grok'] })];
    const off = { ...many('Off', 40), tools: [tool('Free'), ...Array.from({ length: 39 }, () => tool('Off', { rule: 'off' })), tool('New', { news: 'new' })] };
    const overview = overviewOf(one, two, others, off);
    // Only one of each is for the task, but all of them are on in its conversation.
    expect(of(['One', 'Two'], overview).problem).toBe('That would be 61 tools, 60 is the most. Switch some off on your Mac.');
    expect(of(['One', 'Off'], overview).problem).toBeNull();
    const all: ConnectionView[] = [many('A', 40, { agents: ['claude', 'grok'] }), many('B', 20, { agents: ['claude'] }), many('C', 20, { agents: ['claude', 'grok'] })];
    expect(of(['A', 'B'], overviewOf(...all)).problem).toBeNull();
    expect(of(['A', 'C', 'B'], overviewOf(...all)).problem).toMatch(/^That would be 80 tools/);
    // The owner agreed to these before, so nothing is asked and nothing is refused.
    expect(connectionsOfTask({ ...task, connections: ['One', 'Two'] }, overview, agents, ['One', 'Two']).problem).toBeNull();
    expect(connectionsOfTask({ ...task, connections: ['One', 'Two'] }, overview, agents, ['One']).problem).not.toBeNull();
  });

  it('keep one that is off or gone in sight, so that it can be taken off', () => {
    expect(of(['off-1'], overviewOf(off))).toMatchObject({ rows: [{ hint: 'Switched off', isOn: true, isMissing: true }], problem: 'It cannot use Off now. Put that right on your Mac, or switch it off here.' });
    expect(of(['old-1'], overviewOf(notes))).toMatchObject({
      rows: [{ name: 'Notes' }, { hint: 'It is not there any more.', isOn: true }],
      problem: 'It cannot use a connection that is gone now. Switch that off here.',
    });
  });

  it('count long lists at the switch, and name all of them before the yes', () => {
    const many = { looks: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], changes: [] };
    expect(sayUses(many, 6)).toEqual(['It may look up: A, B, C, D, E, F and 2 more.']);
    expect(sayUses(many)).toEqual(['It may look up: A, B, C, D, E, F, G, H.']);
    expect(sayUses({ looks: [], changes: ['Post'] })).toEqual(['It may do without asking: Post.']);
  });

  it('say what can end up where', () => {
    const one = [{ name: 'Notes' }];
    const two = [...one, { name: 'Linear' }];
    expect(sayMixing({ uses: one, web: false, folder: null })).toBeNull();
    expect(sayMixing({ uses: [], web: true, folder: 'shop' })).toBeNull();
    expect(sayMixing({ uses: two, web: false, folder: null })).toBe('What it reads in Notes can end up in Linear, and the other way round.');
    expect(sayMixing({ uses: one, web: false, folder: 'shop' })).toBe('What it reads in the folder “shop” can end up in Notes.');
    expect(sayMixing({ uses: one, web: true, folder: null })).toBe(
      'What it reads in Notes can end up in web searches, and what it finds on the web can end up in Notes.',
    );
    expect(sayMixing({ uses: two, web: false, folder: 'shop' })).toBe('What it reads in Notes, in Linear or in the folder “shop” can end up in Notes or in Linear.');
    expect(sayMixing({ uses: one, web: true, folder: 'shop' })).toBe('What it reads in Notes, in the folder “shop” or on the web can end up in Notes or in web searches.');
  });

  it('stand with everything else that will happen, and nothing is new without a connection', () => {
    const overview = overviewOf(notes);
    const with1 = sayWhatWillHappen({ ...task, connections: ['notes-1'], web: true, projectId: 'shop' }, access, Date.now(), overview);
    expect(with1).toContain('It may search the web, read the files in Corner shop and use Notes. It cannot change files or use a paid API.');
    expect(with1).toContain(REST_IS_LEFT_OUT);
    expect(with1.filter((line) => line.includes('can end up'))).toHaveLength(1);
    expect(sayWhatWillHappen(task, access, 0, overview)).toEqual(sayWhatWillHappen(task, access, 0));
  });

  it('say above a result that nobody knows whether something was done', () => {
    const run = { dueAt: 0, state: 'ready', why: null, times: 1, lastDueAt: 0, runId: 'r', threadId: 't', startedAt: 1, finishedAt: 2, seenAt: null } as const;
    expect(sayHeading(0, 'UTC', { ...run, unsure: 1 }).more).toBe('not known if 1 step was done');
    expect(sayHeading(0, 'UTC', { ...run, unsure: 2, leftOut: 1 }).more).toBe('1 step needed your yes and was left out · not known if 2 steps were done');
    expect(reasonOf({ agent: 'claude', connection: 'Notes', state: 'refused', reason: 'unattended', because: 'again' })).toMatch(/^The same was done before, or may have been\./);
  });

  it('ask for a service that the task needs', () => {
    const needs = { ...task, needs: ['connection:notion' as const] };
    expect(missingNeed(needs)).toBe('It needs the connection Notion. You connect it on your Mac, with npm run connections, and choose it here.');
    expect(missingNeed({ ...needs, connections: ['notes-1'] })).toBeNull();
  });

  it('know which were on for a question, and leave the word out where none is chosen', () => {
    const run = { configSnapshot: { access: { web: false, projectId: null, connections: [{ id: 'notes-1', name: 'Notes' }] } } } as unknown as RunRecord;
    expect([connectionsOfRun(run), connectionsOfRun(null), connectionsOfRun({ configSnapshot: {} } as unknown as RunRecord)]).toEqual([['notes-1'], [], []]);
    expect(withConnections(task, ['b', 'a', 'b']).connections).toEqual(['a', 'b']);
    expect(withConnections({ ...task, connections: ['a'] }, [])).not.toHaveProperty('connections');
  });

  it('say in its conversation what the switches there mean for it', () => {
    const own = { title: 'Learn', connections: ['notes-1'] };
    expect(sayTaskHere(own, [notes, linear])).toEqual([
      '“Learn” uses Notes at its times, and only for what you said yes to there. Switched off here, the task pauses the next time.',
      '“Learn” does not use Linear. You choose that where you change the task.',
    ]);
    expect(sayTaskHere(own, [])).toEqual([]);
  });
});

describe('the sheet of a task', () => {
  const uses: TaskYes = { challenge: 'Y2hhbGxlbmdl', uses: [{ name: 'Notes', looks: ['Search'], changes: ['Create page'] }], web: false, folder: null };
  const proof = { clientData: 'a', authData: 'b', signature: 'c' } satisfies OwnerProof;
  const refusal = (needsYes: TaskYes = uses, message = 'Look at what this task may do while you are not there, and say yes to it.') =>
    new ApiClientError({ code: 'FORBIDDEN', message, status: 403, problem: 'needs_yes', needsYes });
  const toasts: string[] = [];
  const opened: string[] = [];
  let again: (() => void) | undefined;
  let edited: EditedSchedule | null = null;
  let refreshed = 0;
  let setUp = vi.fn(async (_code: string): Promise<string | null> => null);
  beforeEach(() => {
    toasts.length = opened.length = refreshed = 0;
    again = undefined;
    edited = null;
    setUp = vi.fn(async () => null);
  });

  type Props = ComponentProps<typeof ScheduleSheet>;
  const servicesOf = (overview: ConnectionsOverview | null) =>
    ({ overview, refresh: async () => void (refreshed += 1), setUp: (code: string) => setUp(code) }) as unknown as ConnectionsState;
  const sheet = (more: Partial<Props> = {}, overview: ConnectionsOverview | null = overviewOf(notes, asks)) =>
    createElement(ScheduleSheet, {
      open: true, entries: [], access, providers, services: servicesOf(overview), onSaved: () => {}, onClose: () => {}, onOpenSettings: () => {},
      onOpenThread: (id: string) => void opened.push(id), onEdit: (one: EditedSchedule) => void (edited = one),
      onToast: (msg: string, opts?: { onAction?: () => void }) => {
        toasts.push(msg);
        again = opts?.onAction;
      },
      ...more,
    } as Props);
  const choose = (name: string) => act(async () => switchOf(name).click());
  const saved = (sent: ScheduledTask, more: Partial<ScheduleView> = {}) => view({ task: sent, updatedAt: 9, ...more });

  it('says nothing about connections while there is none that could be of use', async () => {
    await draw(sheet({ question: 'Look' }, overviewOf(off)));
    expect(host.querySelector('[aria-label="Connections"]')).toBeNull();
    await draw(sheet({ question: 'Look', services: null }));
    expect(host.querySelector('[aria-label="Connections"]')).toBeNull();
    expect(button('Switch it on').disabled).toBe(false);
  });

  it('shows before the yes what the Mac says, and sends the same once more with it', async () => {
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(refusal()).mockImplementation(async (_id, { task: sent }) => saved(sent));
    const sign = vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    await draw(sheet({ question: 'What is new in my notes?' }));
    expect(switchOf('Asks').disabled).toBe(true);
    await choose('Notes');
    expect(text()).toContain('Grok cannot use Notes.');
    await tap('Switch it on');
    expect(save.mock.calls[0]![1]).toMatchObject({ on: true, task: { connections: ['notes-1'] }, ceiling: { claude: { connections: ['notes-1'] } } });
    expect(text()).toContain('Is this all right without you?');
    expect(text()).toContain('It may look up: Search.It may also do without asking: Create page.');
    expect(text()).toContain(REST_IS_LEFT_OUT);
    expect(document.activeElement?.textContent).toBe('Is this all right without you?');
    // The second tap of two quick ones says no yes.
    expect(button('Yes, switch it on').disabled).toBe(true);
    await soon();
    await tap('Yes, switch it on');
    expect(sign).toHaveBeenCalledExactlyOnceWith(uses.challenge, 'key-1');
    expect(save.mock.calls[1]).toEqual([save.mock.calls[0]![0], { ...save.mock.calls[0]![1], proof }]);
    expect(toasts.at(-1)).toMatch(/^On\. The first one comes /);
  });

  it('goes back to everything that was typed, and offers it again when it is closed there', async () => {
    vi.spyOn(schedulesApi, 'save').mockRejectedValue(refusal());
    await draw(sheet({ question: 'What is new?' }));
    await choose('Notes');
    await tap('Switch it on');
    await tap('Back');
    expect(host.querySelector('textarea')!.value).toBe('What is new?');
    expect(isOn('Notes')).toBe(true);
    expect(document.activeElement).toBe(button('Switch it on'));
    await tap('Switch it on');
    await draw(sheet({ open: false }));
    expect(toasts).toEqual(['“What is new?” was not saved.']);
    again!();
    expect(edited).toMatchObject({ typed: { connections: ['notes-1'], question: 'What is new?' } });
    await draw(sheet({ ...edited }));
    expect(isOn('Notes')).toBe(true);
  });

  it('stays where it is when the yes did not count, and says why', async () => {
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(refusal());
    const sign = vi.spyOn(yes, 'sayYes').mockResolvedValueOnce(null).mockRejectedValueOnce(new TypeError('broken')).mockResolvedValue(proof);
    await draw(sheet({ question: 'Look' }));
    await choose('Notes');
    await tap('Switch it on');
    await soon();
    const say = () => tap('Yes, switch it on');
    await say();
    expect(alert()).toMatch(/ was not finished, so nothing was switched on\. If it does not work any more, set it up again in Library → Connections\.$/);
    await say();
    expect(alert()).toBe('That did not work. Try again.');
    expect(save).toHaveBeenCalledTimes(1);

    save.mockRejectedValueOnce(refusal({ ...uses, challenge: 'bmV3' }, 'That took too long. Try once more.'));
    await say();
    expect(alert()).toBe('That took too long. Try once more.');
    save.mockRejectedValueOnce(new ApiClientError({ code: 'NETWORK_ERROR', message: 'No connection', status: 0 }));
    await say();
    expect(sign).toHaveBeenLastCalledWith('bmV3', 'key-1');
    expect(alert()).toBe('Your Mac is needed for that, and it cannot be reached.');
    save.mockRejectedValueOnce(refusal({ ...uses, uses: [{ name: 'Notes', looks: ['Search'], changes: [] }] }));
    await say();
    expect(alert()).toBe('What it may do there has changed meanwhile. Look at it again.');
    expect(text()).not.toContain('Create page');
    save.mockImplementation(async (_id, { task: sent }) => saved(sent));
    await say();
    expect(toasts.at(-1)).toMatch(/^On\./);
  });

  it('says in the form what only the form can change', async () => {
    const message = 'This task cannot use its connection. It has to be on, with tools that run without asking. You choose them on your Mac.';
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(refusal());
    vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    await draw(sheet({ question: 'Look' }));
    await choose('Notes');
    await tap('Switch it on');
    await soon();
    save.mockRejectedValueOnce(new ApiClientError({ code: 'VALIDATION_ERROR', message, status: 422 }));
    await tap('Yes, switch it on');
    expect(alert()).toBe(message);
    expect(refreshed).toBeGreaterThan(0);
    expect(isOn('Notes')).toBe(true);
    expect(button('Switch it on').disabled).toBe(false);

    // The sheet knows now that it was taken away on the Mac, and here it can be switched off.
    await draw(sheet({ question: 'Look' }, overviewOf(asks)));
    expect(alert()).toBe('It cannot use a connection that is gone now. Switch that off here.');
    expect(host.querySelector('textarea')!.value).toBe('Look');
    await choose('A connection');
    expect(alert()).toBeUndefined();
    expect(button('Switch it on').disabled).toBe(false);
  });

  it('sets this device up right there, and goes on without another tap in between', async () => {
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(refusal({ ...uses, challenge: null })).mockRejectedValueOnce(refusal());
    await draw(sheet({ question: 'Look' }, { ...overviewOf(notes), yesKey: null }));
    await choose('Notes');
    await tap('Switch it on');
    expect(text()).toContain('This device cannot say yes yet.');
    expect(text()).toContain('npm run connections');
    expect(() => button('Yes, switch it on')).toThrow();
    const field = host.querySelector<HTMLInputElement>('.saying-yes input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '123 456');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    setUp.mockResolvedValueOnce('Your Mac shows another number.');
    await act(async () => field.form!.requestSubmit());
    expect(alert()).toBe('Your Mac shows another number.');
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => field.form!.requestSubmit());
    expect(setUp).toHaveBeenLastCalledWith('123456');
    expect(save).toHaveBeenCalledTimes(2);
    await draw(sheet({ question: 'Look' }, overviewOf(notes)));
    await soon();
    expect(button('Yes, switch it on').disabled).toBe(false);
  });

  it('says where a yes works when this browser cannot', async () => {
    vi.spyOn(yes, 'whyNoYes').mockReturnValue('Open http://localhost:8787 to say yes here.');
    vi.spyOn(schedulesApi, 'save').mockRejectedValue(refusal({ ...uses, challenge: null }));
    await draw(sheet({ question: 'Look' }));
    await choose('Notes');
    await tap('Switch it on');
    expect(text()).toContain('Open http://localhost:8787 to say yes here.');
    await tap('Back');
    expect(button('Switch it on').disabled).toBe(false);
  });

  it('takes the same yes for a try, which leaves the task off', async () => {
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(refusal()).mockImplementation(async (_id, { task: sent }) => saved(sent, { state: 'off' }));
    const now = vi.spyOn(schedulesApi, 'doNow').mockResolvedValue(view());
    vi.spyOn(yes, 'sayYes').mockResolvedValue(proof);
    await draw(sheet({ question: 'Look' }));
    await choose('Notes');
    await tap('Try it once');
    expect(save.mock.calls[0]![1]).toMatchObject({ on: false, tryIt: true });
    expect(text()).toContain('With your yes it may do this whenever you try it,');
    await soon();
    await tap('Yes, try it once');
    expect(save.mock.calls[1]![1]).toMatchObject({ on: false, tryIt: true, proof });
    expect(now).toHaveBeenCalledTimes(1);
    expect(opened).toEqual(['t']);
  });

  it('sends no word of it for a task without a connection', async () => {
    const save = vi.spyOn(schedulesApi, 'save').mockImplementation(async (_id, { task: sent }) => saved(sent, { state: 'off' }));
    vi.spyOn(schedulesApi, 'doNow').mockResolvedValue(view());
    await draw(sheet({ question: 'Look' }));
    await choose('Notes');
    await choose('Notes');
    await tap('Try it once');
    const sent = JSON.stringify(save.mock.calls[0]![1]);
    expect(sent).not.toContain('tryIt');
    expect(sent).not.toContain('connections');
  });

  it('takes over what was on for the question, as far as a task can use it', async () => {
    const before = { question: 'What is new?', connections: ['asks-1', 'notes-1', 'gone-1'] };
    await draw(sheet(before, null));
    await draw(sheet(before));
    expect([isOn('Notes'), isOn('Asks')]).toEqual([true, false]);
    expect(host.textContent).not.toContain('It is not there any more.');
    // Nothing of that was typed, so nothing is lost.
    await draw(sheet({ open: false }));
    expect(toasts).toEqual([]);
  });

  /** Too many tools together. */
  const full = overviewOf(
    ...([['One', 40], ['Two', 21]] as const).map(([id, count]) => ({ ...notes, id, name: id, tools: Array.from({ length: count }, (_, i) => tool(`${id} ${i}`)) })),
  );

  it('asks for no yes to what the Mac would refuse', async () => {
    const save = vi.spyOn(schedulesApi, 'save');
    await draw(sheet({ question: 'What is new?' }, full));
    await choose('One');
    expect(button('Switch it on').disabled).toBe(false);
    await choose('Two');
    expect(text()).toContain('That would be 61 tools, 60 is the most. Switch some off on your Mac.');
    expect([button('Switch it on').disabled, button('Try it once').disabled]).toEqual([true, true]);
    expect(save).not.toHaveBeenCalled();
  });

  it('still changes a task that has them already', async () => {
    await draw(sheet({ task: view({ task: { ...task, connections: ['One', 'Two'] } }) }, full));
    expect(text()).not.toContain('is the most');
    expect(button('Save').disabled).toBe(false);
  });

  it('cannot be switched on with a connection that is gone', async () => {
    await draw(sheet({ task: view({ task: { ...task, connections: ['old-1'] } }) }));
    expect(text()).toContain('It cannot use a connection that is gone now. Switch that off here.');
    expect(button('Save').disabled).toBe(true);
    await choose('A connection');
    expect(button('Save').disabled).toBe(false);
  });
});

describe('a task with a connection elsewhere', () => {
  const paused = view({ state: 'paused', why: 'device_signed_out', about: { need: 'connection' }, nextDueAt: null, task: { ...task, connections: ['notes-1'] } });

  it('is switched on in its sheet, where the yes is', async () => {
    const save = vi.spyOn(schedulesApi, 'save');
    let changes = 0;
    await draw(createElement(TaskLine, { task: paused, onChange: () => void (changes += 1), onToast: () => {} }));
    expect(host.textContent).toContain('It uses a connection, so it waits for a new yes from you.');
    await tap('Go on');
    expect(changes).toBe(1);

    const opened: string[] = [];
    const overview = { tasks: [paused], news: [], usedToday: 0, perDay: 30, allPaused: false };
    await draw(createElement(TaskList, { overview, onAnswer: () => {}, onRefresh: () => {}, onOpen: ({ id }) => void opened.push(id), onToast: () => {} }));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(opened).toEqual(['learn']);
    expect(save).not.toHaveBeenCalled();
  });

  it('is named at the switches of its conversation', async () => {
    const on = [notes];
    const connections = { overview: overviewOf(notes), on, isOnHere: () => true } as unknown as ConnectionsState;
    const switches = (more: object) => createElement(ConnectionSwitches, { connections, agents: ['claude'], onOpenPane: () => {}, onToast: () => {}, ...more });
    await draw(switches({}));
    expect(host.textContent).not.toContain('at its times');
    await draw(switches({ task: paused.task }));
    expect(host.textContent).toContain('“Learn a little” uses Notes at its times');
  });

  it('may do a step again once the owner has looked what became of it', async () => {
    const call: ToolCallView = {
      id: 'c1', runId: 'r', messageId: 'm', agent: 'claude', connection: 'Notes', tool: 'create', title: 'Create page', looks: false, short: '',
      state: 'unknown', reason: 'lost', askedAt: 1, holdsTask: true,
    };
    const whole = (more: Partial<ToolCallDetail> = {}): ToolCallDetail => ({ ...call, args: [], result: null, resultChars: null, ...more });
    const load = vi.spyOn(connectionsApi, 'call').mockResolvedValueOnce(whole());
    const sent = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ ok: true })).mockRejectedValueOnce(new Error('no'));
    vi.stubGlobal('fetch', sent);
    await draw(createElement(UsedCalls, { calls: [call], unknown: [] }));
    const details = host.querySelector('details')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(host.textContent).toContain('It may have been done. Look there before you try again.');
    await tap('I have looked. It may do it again');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('That did not work. Try again.');
    load.mockResolvedValue(whole({ holdsTask: undefined }));
    await tap('I have looked. It may do it again');
    const [path, init] = sent.mock.lastCall!;
    expect([path, init.method]).toEqual(['/api/tool-calls/c1/looked', 'POST']);
    // The server takes no change without it.
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(() => button('I have looked. It may do it again')).toThrow();
  });
});
