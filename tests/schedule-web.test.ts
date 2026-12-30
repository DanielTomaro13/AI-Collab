// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { ScheduledTask, ScheduleNews, SchedulesOverview, ScheduleView } from '../src/shared/schedules.js';
import type { ProviderHealth } from '../src/shared/types.js';
import { ScheduleSheet, type EditedSchedule } from '../src/web/components/schedules/ScheduleSheet.js';
import { TaskList } from '../src/web/components/schedules/TaskList.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { schedulesApi } from '../src/web/lib/api-schedules.js';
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

  it('shows three pieces of news at most, and puts all of them away together', async () => {
    const looked = vi.spyOn(schedulesApi, 'overview').mockResolvedValue(overview({ news: ['a', 'b', 'c', 'd'].map(news) }));
    const seen = vi.spyOn(schedulesApi, 'seen').mockResolvedValue();
    await draw(createElement(Probe, { live: true, allowed: true, shown: true }));
    expect(state.news.map(({ taskId }) => taskId)).toEqual(['a', 'b', 'c']);
    looked.mockResolvedValue(overview());
    await act(async () => state.dismissNews());
    expect(seen.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'c', 'd']);
    expect(state.news).toEqual([]);
  });

  it('does not show a list that was asked for before the last change', async () => {
    let answer = (_: SchedulesOverview) => {};
    vi.spyOn(schedulesApi, 'overview').mockResolvedValueOnce(overview());
    await draw(createElement(Probe, { live: true, allowed: true, shown: false }));
    vi.spyOn(schedulesApi, 'overview').mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await act(async () => void state.refresh());
    await act(async () => state.put(view({ state: 'paused', why: 'paused_by_you' })));
    await act(async () => answer(overview()));
    expect(state.overview?.tasks[0]?.state).toBe('paused');
  });

  it('keeps what it knows while the Mac cannot be reached, and nothing after signing out', async () => {
    vi.spyOn(schedulesApi, 'overview').mockResolvedValueOnce(overview()).mockRejectedValue(new Error('offline'));
    await draw(createElement(Probe, { live: true, allowed: true, shown: false }));
    await act(async () => state.refresh());
    expect(state.overview?.tasks).toHaveLength(1);
    await draw(createElement(Probe, { live: false, allowed: false, shown: false }));
    expect(state.overview).toBeNull();
  });

  it('is not there without a task, and says why a switch did not move', async () => {
    const toasts: string[] = [];
    const list = (now: SchedulesOverview | null) =>
      createElement(TaskList, { overview: now, onAnswer: () => {}, onOpen: () => {}, onToast: (msg: string) => void toasts.push(msg) });
    await draw(list(overview({ tasks: [] })));
    expect(host.innerHTML).toBe('');
    vi.spyOn(schedulesApi, 'save').mockRejectedValue(unreachable());
    await draw(list(overview()));
    await tap('Learn a little');
    expect(toasts).toEqual(['Your Mac is needed for that, and it cannot be reached.']);
    expect(button('Learn a little').getAttribute('aria-checked')).toBe('true');
  });
});

describe('the sheet of a task', () => {
  const toasts: Array<{ msg: string; again?: () => void }> = [];
  const edited: EditedSchedule[] = [];
  const opened: string[] = [];
  let settings = 0;
  beforeEach(() => {
    toasts.length = edited.length = opened.length = settings = 0;
  });
  type Props = ComponentProps<typeof ScheduleSheet>;
  const sheet = (more: Partial<Props> = {}) =>
    createElement(ScheduleSheet, {
      open: true, access: access(), providers, onSaved: () => {}, onClose: () => {}, onOpenThread: (id: string) => void opened.push(id),
      onOpenSettings: () => void (settings += 1), onEdit: (one: EditedSchedule) => void edited.push(one),
      onToast: (msg: string, opts?: { onAction?: () => void }) => void toasts.push({ msg, again: opts?.onAction }), ...more,
    } as Props);
  const question = () => host.querySelector<HTMLTextAreaElement>('textarea')!;

  it('never offers those who cost money, and says so', async () => {
    await draw(sheet({ task: view() }));
    expect(button('ChatGPT').disabled).toBe(true);
    expect(button('Claude').disabled).toBe(false);
    expect(host.textContent).toContain('ChatGPT uses the paid API here. Scheduled tasks only use your plans.');
  });

  it('leads to the settings when nobody may search the web', async () => {
    await draw(sheet({ task: view(), access: access(false) }));
    expect(host.textContent).toContain('No agent may search the web.');
    await tap('Allow it in Settings');
    expect(settings).toBe(1);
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
