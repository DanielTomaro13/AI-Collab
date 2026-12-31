// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import { sayProblem } from '../src/shared/library-words.js';
import type { ScheduledTask, ScheduleNews, SchedulesOverview, ScheduleView } from '../src/shared/schedules.js';
import type { LibraryEntry } from '../src/shared/library.js';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { ScheduleSheet, type EditedSchedule } from '../src/web/components/schedules/ScheduleSheet.js';
import { SettingsSheet } from '../src/web/components/SettingsSheet.js';
import { TaskList } from '../src/web/components/schedules/TaskList.js';
import { api, ApiClientError } from '../src/web/lib/api.js';
import { schedulesApi } from '../src/web/lib/api-schedules.js';
import { emptyItem } from '../src/web/lib/library.js';
import { useSchedules, type SchedulesState } from '../src/web/lib/use-schedules.js';

const task: ScheduledTask = {
  title: 'Learn a little', ask: 'What do you want to learn?', question: 'Spanish', text: '', needs: [], rule: { every: 'day', at: '06:30' },
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone, usefulMinutes: 300, tell: 'always', remembers: 1, who: [], prefer: [], web: false,
  projectId: null,
};
const view = (more: Partial<ScheduleView> = {}): ScheduleView => ({
  id: 'learn', task, fromId: 'learn-a-little', state: 'on', why: null, nextDueAt: Date.now() + 3_600_000, threadId: 't', wishes: [], onDevice: null,
  updatedAt: 1, history: [], ...more,
});
const news = (taskId: string): ScheduleNews => ({
  taskId, title: taskId, threadId: 't', dueAt: 1, state: 'ready', why: null, times: 1, finishedAt: 2, at: '06:30', zone: 'Europe/London',
});
const overview = (more: Partial<SchedulesOverview> = {}): SchedulesOverview => ({
  tasks: [view()], news: [], usedToday: 0, perDay: 30, allPaused: false, ...more,
});
const may = { web: true, files: true, changes: false };
const access = (web = true): AccessOverview =>
  ({
    agents: [
      { provider: 'claude', limit: { ...may, web }, supported: may },
      { provider: 'codex', limit: { ...may, web }, supported: may },
    ],
    projects: [],
  }) as unknown as AccessOverview;
const providers = [
  { provider: 'claude', transport: 'mock', enabled: true, ready: true },
  { provider: 'codex', transport: 'api', enabled: true, ready: true },
] as unknown as ProviderHealth[];

const elsewhere = () => new ApiClientError({ code: 'CONFLICT', message: sayProblem('changed_elsewhere'), status: 409, problem: 'changed_elsewhere' });
const unreachable = () => new ApiClientError({ code: 'NETWORK_ERROR', message: 'No connection', status: 0 });

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const draw = (what: ReactNode) => act(async () => root.render(what));
const button = (name: string) => {
  const found = [...host.querySelectorAll('button')].find((one) => (one.getAttribute('aria-label') ?? one.textContent) === name);
  if (!found) throw new Error(`There is no button "${name}".`);
  return found;
};
const tap = (name: string) => act(async () => button(name).click());
const type = (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('the list on this device', () => {
  let state: SchedulesState;
  function Probe(props: Parameters<typeof useSchedules>[0]) {
    state = useSchedules(props);
    return null;
  }

  const shown = { live: true, allowed: true, shown: true, openTask: null };

  /** What the Mac says, until it was told that something was seen. */
  function macWith(...all: ScheduleNews[]) {
    let now = all;
    vi.spyOn(schedulesApi, 'overview').mockImplementation(async () => overview({ news: now }));
    return vi.spyOn(schedulesApi, 'seen').mockImplementation(async (id) => void (now = now.filter(({ taskId }) => taskId !== id)));
  }

  it('shows three pieces of news at most, and puts away only what was shown', async () => {
    const seen = macWith(...['a', 'b', 'c', 'd'].map(news));
    await draw(createElement(Probe, shown));
    expect(state.news.map(({ taskId }) => taskId)).toEqual(['a', 'b', 'c']);
    await act(async () => state.dismissNews());
    expect(seen.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'c']);
    expect(state.news.map(({ taskId }) => taskId)).toEqual(['d']);
    await act(async () => state.dismissNews());
    expect(state.news).toEqual([]);
  });

  it('has told what did not run as soon as the task is on screen, and only once', async () => {
    const seen = macWith({ ...news('learn'), state: 'missed', why: 'asleep' }, news('other'));
    await draw(createElement(Probe, shown));
    expect(state.news).toHaveLength(2);
    await draw(createElement(Probe, { ...shown, openTask: view() }));
    expect(seen.mock.calls).toEqual([['learn']]);
    expect(state.news.map(({ taskId }) => taskId)).toEqual(['other']);
  });

  it('leaves a result as news until it was read, and does not ask again and again when the Mac refuses', async () => {
    const seen = macWith(news('learn'));
    await draw(createElement(Probe, { ...shown, openTask: view() }));
    expect(seen).not.toHaveBeenCalled();
    vi.mocked(schedulesApi.overview).mockResolvedValue(overview({ news: [{ ...news('learn'), state: 'paused', why: 'not_read' }] }));
    seen.mockRejectedValue(unreachable());
    await act(async () => state.refresh());
    await act(async () => state.refresh());
    expect(seen).toHaveBeenCalledTimes(1);
    expect(state.news).toHaveLength(1);
  });

  it('asks for the news when something changes in the open conversation', async () => {
    const looked = vi.spyOn(schedulesApi, 'overview').mockResolvedValue(overview());
    await draw(createElement(Probe, { ...shown, shown: false, openTask: view() }));
    looked.mockClear();
    await draw(createElement(Probe, { ...shown, shown: false, openTask: view() }));
    expect(looked).not.toHaveBeenCalled();
    await draw(createElement(Probe, { ...shown, shown: false, openTask: view({ state: 'paused', why: 'not_allowed' }) }));
    expect(looked).toHaveBeenCalledTimes(1);
  });

  it('does not show a list that was asked for before the last change', async () => {
    let answer = (_: SchedulesOverview) => {};
    vi.spyOn(schedulesApi, 'overview').mockResolvedValueOnce(overview());
    await draw(createElement(Probe, { ...shown, shown: false }));
    vi.spyOn(schedulesApi, 'overview').mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await act(async () => void state.refresh());
    await act(async () => state.put(view({ state: 'paused', why: 'paused_by_you' })));
    await act(async () => answer(overview()));
    expect(state.overview?.tasks[0]?.state).toBe('paused');
  });

  it('keeps what it knows while the Mac cannot be reached, and nothing after signing out', async () => {
    vi.spyOn(schedulesApi, 'overview').mockResolvedValueOnce(overview()).mockRejectedValue(new Error('offline'));
    await draw(createElement(Probe, { ...shown, shown: false }));
    await act(async () => state.refresh());
    expect(state.overview?.tasks).toHaveLength(1);
    await draw(createElement(Probe, { live: false, allowed: false, shown: false, openTask: null }));
    expect(state.overview).toBeNull();
  });

  it('is not there without a task, and says why a switch did not move', async () => {
    const toasts: string[] = [];
    const onRefresh = vi.fn();
    const list = (now: SchedulesOverview | null) =>
      createElement(TaskList, {
        overview: now, onAnswer: () => {}, onRefresh, onOpen: () => {}, onToast: (msg: string) => void toasts.push(msg),
      });
    await draw(list(overview({ tasks: [] })));
    expect(host.innerHTML).toBe('');
    vi.spyOn(schedulesApi, 'save').mockRejectedValue(unreachable());
    await draw(list(overview()));
    await tap('Learn a little');
    expect(toasts).toEqual(['Your Mac is needed for that, and it cannot be reached.']);
    expect(button('Learn a little').getAttribute('aria-checked')).toBe('true');
    expect(onRefresh).not.toHaveBeenCalled();
    vi.mocked(schedulesApi.save).mockRejectedValue(elsewhere());
    await tap('Learn a little');
    // The words promise the newer version, so it is asked for at once.
    expect(toasts.at(-1)).toMatch(/Here is the newer version\.$/);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('the sheet of a task', () => {
  const toasts: Array<{ msg: string; again?: () => void }> = [];
  const edited: EditedSchedule[] = [];
  const opened: string[] = [];
  const openedAis: (ProviderId | undefined)[] = [];
  beforeEach(() => {
    toasts.length = edited.length = opened.length = openedAis.length = 0;
  });
  type Props = ComponentProps<typeof ScheduleSheet>;
  const sheet = (more: Partial<Props> = {}) =>
    createElement(ScheduleSheet, {
      open: true, entries: [], access: access(), providers, onSaved: () => {}, onClose: () => {}, onOpenThread: (id: string) => void opened.push(id),
      onOpenAis: (id?: ProviderId) => void openedAis.push(id), onEdit: (one: EditedSchedule) => void edited.push(one),
      onToast: (msg: string, opts?: { onAction?: () => void }) => void toasts.push({ msg, again: opts?.onAction }), ...more,
    } as Props);
  const question = () => host.querySelector<HTMLTextAreaElement>('textarea')!;

  it('never offers those who cost money, and says so', async () => {
    await draw(sheet({ task: view() }));
    expect(button('ChatGPT').disabled).toBe(true);
    expect(button('Claude').disabled).toBe(false);
    expect(host.textContent).toContain('ChatGPT uses the paid API here. Scheduled tasks only use your plans.');
  });

  it('asks who should do it only when there is a choice', async () => {
    await draw(sheet({ task: view(), providers: providers.slice(0, 1) }));
    expect(host.textContent).not.toContain('Whoever has room');
    await draw(sheet({ open: false }));
    // One that was chosen before is not there any more, and that can be changed.
    await draw(sheet({ task: view({ task: { ...task, who: ['codex'] } }), providers: providers.slice(0, 1) }));
    expect(host.textContent).toContain('Whoever has room');
  });

  it('leads to the page of whoever could search the web, when nobody may', async () => {
    await draw(sheet({ task: view(), access: access(false) }));
    expect(host.textContent).toContain('No agent may search the web.');
    await tap('Allow it under Your AIs');
    expect(openedAis).toEqual(['claude']);
  });

  it('says where to read how a folder is added, when a task needs one and there is none', async () => {
    await draw(sheet({ task: view({ task: { ...task, needs: ['folder'] } }) }));
    expect(host.textContent).toContain('No folders yet. They are added on your Mac, and “Your AIs” says how.');
  });

  it('waits for what the Mac allows before anything can be switched on', async () => {
    const save = vi.spyOn(schedulesApi, 'save');
    await draw(sheet({ question: 'Water the plants?', access: null }));
    expect(button('Switch it on').disabled).toBe(true);
    expect(button('Try it once').disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps what was typed when saving fails, and saves the same task the next time', async () => {
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(unreachable());
    save.mockImplementation(async (id, { task: sent }) => view({ id, task: sent }));
    await draw(sheet({ question: 'Water the plants?' }));
    await type(question(), 'Which plants need water?');
    await tap('Switch it on');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Your Mac is needed for that, and it cannot be reached.');
    expect(question().value).toBe('Which plants need water?');
    await tap('Switch it on');
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
    expect(save.mock.calls[0]![1]).toMatchObject({
      on: true, task: { question: 'Which plants need water?' }, ceiling: { claude: { web: false, files: false, changes: false } },
    });
    expect(toasts.at(-1)?.msg).toMatch(/^On\. The first one comes /);
    await draw(sheet({ open: false }));
    expect(toasts).toHaveLength(1);
  });

  it('offers what was typed again after it was closed', async () => {
    await draw(sheet({ task: view() }));
    await type(question(), 'Italian');
    await draw(sheet({ open: false, task: view() }));
    expect(toasts.map(({ msg }) => msg)).toEqual(['“Learn a little” was not saved.']);
    toasts[0]!.again!();
    expect(edited[0]?.typed?.question).toBe('Italian');
    await draw(sheet({ ...edited[0] }));
    expect(question().value).toBe('Italian');
  });

  it('keeps what was typed when another device was faster, and writes over that only when asked again', async () => {
    const newer = view({ updatedAt: 7, task: { ...task, question: 'French' } });
    vi.spyOn(schedulesApi, 'overview').mockResolvedValue(overview({ tasks: [newer] }));
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(elsewhere()).mockResolvedValue(newer);
    await draw(sheet({ task: view() }));
    await type(question(), 'Italian');
    await tap('Save');
    expect(question().value).toBe('Italian');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'This was changed on another device a moment ago. Save again to keep yours, or close this to keep the other one.',
    );
    await tap('Save');
    expect(save.mock.calls[1]).toMatchObject(['learn', { basedOn: 7, task: { question: 'Italian' } }]);
  });

  it('shows the newer version when nothing was typed here', async () => {
    const newer = view({ updatedAt: 7, task: { ...task, question: 'French' } });
    vi.spyOn(schedulesApi, 'overview').mockResolvedValue(overview({ tasks: [newer] }));
    vi.spyOn(schedulesApi, 'save').mockRejectedValue(elsewhere());
    await draw(sheet({ task: view() }));
    await tap('Pause');
    expect(question().value).toBe('French');
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Here is the newer version\.$/);
  });

  it('can keep a task that was deleted on another device', async () => {
    const gone = new ApiClientError({ code: 'NOT_FOUND', message: sayProblem('gone'), status: 404, problem: 'gone' });
    const save = vi.spyOn(schedulesApi, 'save').mockRejectedValueOnce(gone).mockResolvedValue(view());
    await draw(sheet({ task: view() }));
    await type(question(), 'Italian');
    await tap('Save');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('This task was deleted on another device. Switch it on to keep it.');
    await tap('Switch it on');
    const [id, sent] = save.mock.calls[1]!;
    expect(id).not.toBe('learn');
    expect(sent).toMatchObject({ on: true, from: 'learn-a-little', task: { question: 'Italian' } });
    expect(sent.basedOn).toBeUndefined();
  });

  it('offers the newer words of the ready-made one, and saves them only when the owner does', async () => {
    const item = { ...emptyItem('schedule', 'learn-a-little'), text: 'One lesson, and **three** questions.' };
    const entry: LibraryEntry = { item, from: 'app', changed: false, newerOriginal: false, note: '', lastUsedAt: null, updatedAt: null };
    const save = vi.spyOn(schedulesApi, 'save').mockResolvedValue(view());
    await draw(sheet({ task: view(), entries: [entry] }));
    expect(host.textContent).toContain('There is a newer version of the words.');
    await tap('Look at it');
    expect(host.querySelector('.about-sample')?.textContent).toContain('One lesson, and three questions.');
    await tap('Use these words');
    expect(host.textContent).toContain('The newer words are in. Save to keep them.');
    expect(save).not.toHaveBeenCalled();
    await tap('Save');
    expect(save.mock.calls[0]![1].task).toMatchObject({ text: item.text, question: 'Spanish' });
    await draw(sheet({ open: false }));
    await draw(sheet({ task: view({ task: { ...task, text: item.text } }), entries: [entry] }));
    expect(host.textContent).not.toContain('newer version of the words');
  });

  it('says that pictures and files do not come along', async () => {
    const words = 'Only the words come along, not the pictures or files.';
    await draw(sheet({ question: 'What is on this picture?' }));
    expect(host.textContent).not.toContain(words);
    await draw(sheet({ open: false }));
    await draw(sheet({ question: 'What is on this picture?', hasFiles: true }));
    expect(host.textContent).toContain(words);
  });

  it('does it now without writing over anything when nothing was changed', async () => {
    const save = vi.spyOn(schedulesApi, 'save');
    const now = vi.spyOn(schedulesApi, 'doNow').mockResolvedValue(view());
    await draw(sheet({ task: view() }));
    await tap('Do it now');
    expect(save).not.toHaveBeenCalled();
    expect(now).toHaveBeenCalledWith('learn', { id: expect.any(String) });
    expect(opened).toEqual(['t']);
  });
});

it('the settings say which tasks pause when a device is signed out', async () => {
  const device = { deviceLabel: 'Phone', tailscaleLogin: null, createdAt: 1, lastSeenAt: 1, expiresAt: 2 };
  vi.spyOn(api, 'listSessions').mockResolvedValue([
    { ...device, id: 'here', current: true, tasks: 2 }, { ...device, id: 'tablet', tasks: 1 }, { ...device, id: 'old' },
  ]);
  const settings = (initialTab: 'general' | 'devices') =>
    draw(
      createElement(SettingsSheet, {
        key: initialTab, open: true, initialTab, activeThreadId: null, providers: [], themePref: 'system',
      } as unknown as ComponentProps<typeof SettingsSheet>),
    );
  await settings('general');
  expect(host.textContent).toContain('Signing out also pauses 2 scheduled tasks switched on here.');
  await settings('devices');
  expect(host.textContent).toContain('Signing out also pauses 1 scheduled task switched on there.');
  expect(host.textContent!.match(/Signing out also/g)).toHaveLength(2);
});
