// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview, AgentAccess } from '../src/shared/access.js';
import type { ConnectionsOverview, ConnectionView, ToolView } from '../src/shared/connections.js';
import type { LinkedView } from '../src/shared/linked.js';
import type { MachinesOverview } from '../src/shared/machines.js';
import { EMPTY_MEMORY, type MemoryLine, type MemoryView } from '../src/shared/memory.js';
import { PROVIDER_IDS, type LinkedId, type ProfileRecord, type ProviderHealth, type ProviderId } from '../src/shared/types.js';
import type { UsageOverview, UsageWindow } from '../src/shared/usage.js';
import type { ActiveRun, AgentJob, AgentWork, WorkloadOverview } from '../src/shared/workload.js';
import { viewOf } from '../src/server/linked/view.js';
import { NEVER_COMMANDS } from '../src/web/components/AccessSheet.js';
import { AiDoor } from '../src/web/components/ais/AiDoor.js';
import { AisSheet, type AisSheetProps } from '../src/web/components/ais/AisSheet.js';
import { besideWords, jobDay, toolWords } from '../src/web/lib/ais.js';
import { MemoryHere, ShowAi } from '../src/web/lib/ais-context.js';
import { api } from '../src/web/lib/api.js';
import { readProviders } from '../src/web/lib/linked.js';
import type { ConnectionsState } from '../src/web/lib/use-connections.js';
import { useAisSheet, type AisSheetState } from '../src/web/lib/use-ais-sheet.js';
import { NO_MEMORY_STATE } from '../src/web/lib/use-memory.js';
import { NO_WORKSPACE_HERE, WorkspaceHere } from '../src/web/lib/use-workspaces.js';
import { CLOUD, GARAGE, STUDY, linkedAi } from './linked-harness.js';

const HOUR = 3_600_000;
const NOW = Date.now();
const STUDY_ID = STUDY.id as LinkedId;
const CLOUD_ID = CLOUD.id as LinkedId;

const health = (provider: ProviderId, news: Partial<ProviderHealth> = {}): ProviderHealth => ({
  provider, enabled: true, transport: 'cli-oneshot', ready: true, authStatus: 'ok', circuitState: 'closed', resetsAtMs: null,
  cooldownUntilMs: null, hasApiFallback: false, lastCheckedAt: NOW,
  capabilities: { supportsImages: false, supportsJsonSchema: false, models: { fast: `${provider}-small`, deep: `${provider}-large` } },
  ...news,
});
const MISSING = { ready: false, authStatus: 'missing' } as const;
const SIGNED_OUT = { ready: false, authStatus: 'expired' } as const;
const THE_FOUR = PROVIDER_IDS.map((id) => health(id));
const NOBODY = PROVIDER_IDS.map((id) => health(id, MISSING));
const linkedViewsOf = (news: Partial<LinkedView> = {}): LinkedView[] => {
  const ais = [STUDY, GARAGE, CLOUD].map((input) => linkedAi(input));
  return ais.map((ai) => ({ ...viewOf(ai, { state: 'ready' }, ais, 50_000), ...news }));
};
const mac = (four: ProviderHealth[], ais: LinkedView[]) => readProviders({ providers: four, linked: { ais, gone: [] } });

const limit = (label: string, utilization: number | null, resetsAtMs: number | null = NOW + HOUR): UsageWindow =>
  ({ key: label, label, utilization, resetsAtMs, updatedAt: NOW });
const used = (provider: ProviderId, windows: UsageWindow[] = [], more: { messages?: number; costUsd?: number; note?: string } = {}) => ({
  provider, windows, canRefresh: windows.length > 0, note: more.note,
  last7Days: { messages: more.messages ?? 0, inputTokens: 0, outputTokens: 0, costUsd: more.costUsd },
});
const USAGE: UsageOverview = {
  providers: [
    used('claude', [limit('5 hours', 0.42), limit('Week', 0.3), limit('Old', 0.99, NOW - HOUR)]),
    used('grok', [], { note: 'Grok does not share its limits.' }), used('antigravity'), used('codex'),
  ],
};

const work = (agentId: ProviderId, steps: number, workingMs: number): AgentWork =>
  ({ agentId, steps, failed: 0, workingMs, words: 1, inputTokens: 1, outputTokens: 1, toolUses: 0, byKind: {} });
const run = (threadTitle: string, agentId: ProviderId, state: 'working' | 'waiting', waitsForYes = false): ActiveRun => ({
  runId: threadTitle, threadId: `t-${threadTitle}`, threadTitle, mode: 'parallel', agentCount: 1, status: 'running', startedAt: NOW,
  steps: [{ agentId, kind: 'answer', title: null, state, startedAt: NOW, waitsForYes, messageId: 'now', workItemId: null, waitsFor: [] }],
});
const week = (more: Partial<WorkloadOverview> = {}): WorkloadOverview =>
  ({ since: 0, now: [], agents: [work('claude', 14, 22 * 60_000), work('grok', 0, 0)], days: [], shares: { claude: 'normal' }, ...more });
const job = (n: number, more: Partial<AgentJob> = {}): AgentJob => ({
  messageId: `m${n}`, threadId: `t${n}`, threadTitle: `Menu prices ${n}`, kind: 'answer', status: 'completed', startedAt: NOW - 1000,
  workingMs: 120_000, modelId: 'claude-opus-5', byItself: null, ...more,
});

const may: AgentAccess = { web: true, files: true, changes: true };
const ACCESS: AccessOverview = {
  agents: [
    ...PROVIDER_IDS.map((provider) => ({ provider, limit: { ...may, files: provider === 'claude' }, supported: may })),
    { provider: STUDY_ID, limit: may, supported: { web: false, files: false, changes: true } },
    { provider: CLOUD_ID, limit: may, supported: { web: false, files: false, changes: true } },
  ],
  projects: [
    { id: 'recipes', name: 'recipes', available: true, changes: true }, { id: 'letters', name: 'letters', available: true, changes: false },
    { id: 'old', name: 'old', available: false, changes: false },
  ] as AccessOverview['projects'],
};
const tool = (rule: ToolView['rule'], looks: boolean): ToolView => ({ name: 'x', title: 'x', description: '', looks, rule });
const NOTES: ConnectionView = {
  id: 'notes', name: 'Notes', service: 'notes', kind: 'web', isOn: true, problem: null, agents: ['claude', 'grok'],
  tools: [tool('free', true), tool('free', true), tool('ask', false), tool('off', false)],
};
const connected = (connections: ConnectionView[], agents: ConnectionsOverview['agents'] = { claude: 'yes', grok: 'yes' }): ConnectionsState => {
  const state = { overview: { connections, agents, yesKey: null, waiting: [] }, failed: false, refresh: vi.fn(async () => {}), lower: vi.fn(async () => null) };
  return state as unknown as ConnectionsState;
};
const line = (n: number): MemoryLine => ({ id: `l${n}`, text: `Line ${n}`, agent: null, createdAt: n, updatedAt: n }) as unknown as MemoryLine;
const note = (kind: ProfileRecord['kind'], contentMd: string): ProfileRecord =>
  ({ id: contentMd, name: 'x', kind, contentMd, createdAt: 1, updatedAt: 1 });

const roots: Root[] = [];
const nothing = async () => {};

async function open(news: Partial<AisSheetProps> & { memory?: Partial<MemoryView> | null; machines?: MachinesOverview } = {}, page?: ProviderId | 'memory') {
  const { memory = {}, machines = null, ...changed } = news;
  const place = document.createElement('div');
  document.body.append(place);
  const root = createRoot(place);
  roots.push(root);
  const app = {
    providers: THE_FOUR, usage: USAGE, access: ACCESS, accessFailed: false, services: connected([NOTES]), profiles: [], threadId: null,
    change: '', online: true, onCheckAgain: vi.fn(async () => true), onReconnect: vi.fn(nothing), onSwitchLinked: vi.fn(nothing),
    onRefreshUsage: vi.fn(nothing), onChangeLimit: vi.fn(nothing), onReloadAccess: vi.fn(), onOpenNotes: vi.fn(),
    onOpenConnections: vi.fn(), onLowered: vi.fn(), onOpenWork: vi.fn(), onOpenThread: vi.fn(), onToast: vi.fn(), ...changed,
  };
  let sheet!: AisSheetState;
  const App = (props: typeof app) => {
    sheet = useAisSheet();
    return createElement(AisSheet, { ...props, sheet });
  };
  const draw = (more: Partial<typeof app> = {}) =>
    act(async () => {
      const props = { ...app, ...more };
      const state = { ...NO_MEMORY_STATE, online: props.online, loaded: memory !== null, view: { ...EMPTY_MEMORY, ...memory } };
      const all = createElement(MemoryHere.Provider, { value: state }, createElement(App, props));
      root.render(createElement(WorkspaceHere.Provider, { value: { ...NO_WORKSPACE_HERE, overview: machines } }, all));
    });
  await draw();
  await act(async () => (page === 'memory' ? sheet.showMemory() : page ? sheet.showAi(page) : sheet.show()));
  const seen = () => place.querySelector<HTMLElement>('.sheet-body:not([hidden])')!;
  const buttons = () => [...seen().querySelectorAll<HTMLElement>('button, summary')];
  const nameOf = (one: HTMLElement) => one.getAttribute('aria-label') ?? one.textContent!;
  return {
    app, draw, place, seen,
    sheet: () => sheet,
    text: () => seen().textContent!.replaceAll('\u00a0', ' '),
    card: (label: string) => seen().querySelector<HTMLElement>(`section[aria-label="${label}"]`),
    rows: () => [...seen().querySelectorAll('section[aria-label="Your AIs"] li > .ai-row')].map((one) => one.getAttribute('aria-label')),
    button: (name: string) => buttons().find((one) => nameOf(one) === name) as HTMLButtonElement,
    tap: (name: string) => act(async () => buttons().find((one) => nameOf(one) === name)!.click()),
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  vi.spyOn(api, 'getWorkload').mockResolvedValue(week());
  vi.spyOn(api, 'getAgentJobs').mockImplementation(async (_, count) => Array.from({ length: count }, (_, i) => job(i)));
});
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the list of all AIs', () => {
  it('says of each whether it can answer and how full it is, in one sentence for a screen reader', async () => {
    const providers = [health('grok', SIGNED_OUT), health('claude'), health('antigravity', { ready: false, circuitState: 'open_quota' }), health('codex', MISSING)];
    const list = await open({ providers });
    expect(list.rows()).toEqual(['Antigravity. Limit reached. No figures yet.', 'Claude. Ready. 5 hours, 42% used.', 'Grok. Log in. No figures yet.']);
    // The bar is the fullest one that still counts.
    expect(list.seen().querySelectorAll('progress')).toHaveLength(1);
    expect(list.seen().querySelector('progress')!.value).toBe(42);
  });

  it('says that one is at work only while a step of it runs, and where', async () => {
    vi.mocked(api.getWorkload).mockResolvedValue(
      week({ now: [run('Menu prices', 'claude', 'working'), run('Later', 'grok', 'waiting'), run('Trip', 'antigravity', 'working', true)] }),
    );
    const list = await open();
    expect(list.rows()).toEqual([
      'Antigravity. Waits for your yes in “Trip”. No figures yet.', 'Claude. At work in “Menu prices”. 5 hours, 42% used.',
      'Grok. Ready. No figures yet.', 'ChatGPT. Ready. No figures yet.',
    ]);
  });

  it('claims nothing before the Mac has said it', async () => {
    vi.mocked(api.getWorkload).mockRejectedValue(new Error('away'));
    const list = await open({ providers: [], usage: null, access: null, profiles: null, memory: null });
    expect(list.rows()).toEqual(['Antigravity', 'Claude', 'Grok']);
    expect(list.text()).not.toContain('Nothing yet');
    expect(list.text()).not.toContain('No folders yet');
    expect(list.text()).not.toContain('No AI is set up');
  });

  it('has only linked AIs without a word about anything that is missing', async () => {
    const list = await open({ providers: mac(NOBODY, linkedViewsOf()), usage: { providers: [used(CLOUD_ID, [], { messages: 3, costUsd: 0.12 })] } });
    expect(list.rows()).toEqual(['Study. Ready. This Mac, costs nothing.', 'Garage. Ready. Your computer, costs nothing.', 'Cloud Example. Ready. Cloud Example, about 12 cents in 7 days.']);
    expect(list.text()).not.toMatch(/No AI is set up/);
    expect(list.seen().querySelector<HTMLDetailsElement>('.add-an-ai')!.open).toBe(false);
  });

  it('tells of workspaces only somebody who has an AI that could use one', async () => {
    const machines: MachinesOverview = { setup: null, machines: [], waits: [], bytes: 0 };
    const fold = async (providers: ProviderHealth[]) => (await open({ providers, machines })).seen().querySelector('.give-them-one') !== null;
    expect(await fold(THE_FOUR)).toBe(true);
    expect(await fold(mac(PROVIDER_IDS.map((id) => (id === 'grok' ? health(id) : health(id, MISSING))), linkedViewsOf()))).toBe(true);
    expect(await fold(mac(NOBODY, linkedViewsOf()))).toBe(false);
    expect(await fold([health('claude', { transport: 'api', hasApiFallback: true })])).toBe(false);
    expect(await fold(NOBODY)).toBe(false);
  });

  it('switches a linked AI on again right there', async () => {
    const [study, garage] = linkedViewsOf();
    const off = { ...garage!, state: 'off', isOn: false } as LinkedView;
    const list = await open({ providers: mac(THE_FOUR, [study!, off]) });
    expect([...list.seen().querySelectorAll('li > .pill-btn')].map((one) => one.getAttribute('aria-label'))).toEqual(['Switch on Garage']);
    await list.tap('Switch on Garage');
    expect(list.app.onSwitchLinked).toHaveBeenCalledExactlyOnceWith(GARAGE.id, true);
    await list.draw({ online: false });
    expect(list.button('Switch on Garage')).toBeUndefined();
  });

  it('keeps a linked AI that is switched off, and what a removed one has cost', async () => {
    const [study, garage] = linkedViewsOf({ state: 'off', isOn: false });
    const list = await open({ providers: mac([health('claude')], [study!, garage!]), usage: { providers: [used(CLOUD_ID, [], { messages: 3, costUsd: 0.03 }), used('grok', [], { messages: 9 })] } });
    expect(list.rows()).toEqual([
      'Claude. Ready. No figures yet.', 'Study. Off. This Mac, costs nothing.', 'Garage. Off. Your computer, costs nothing.',
      'Cloud Example. Not linked any more. About 3 cents in 7 days.',
    ]);
  });

  it('shows how to begin when nobody is set up', async () => {
    const list = await open({ providers: NOBODY });
    expect(list.text()).toMatch(/^No AI is set up yet\. You do it once, on your Mac\./);
    const fold = list.seen().querySelector<HTMLDetailsElement>('.add-an-ai')!;
    expect(fold.open).toBe(true);
    for (const words of ['claude auth login', 'agy login', 'npm run grok:login', 'npm run codex:login', 'npm run ais']) {
      expect(fold.textContent).toContain(words);
    }
    // It is what helps now, so it does not stand below everything else.
    const cards = (one: typeof list) => [...one.seen().children].map((el) => el.getAttribute('aria-label') ?? el.querySelector('summary')!.textContent);
    expect(cards(list)).toEqual(['Your AIs', 'Add an AI', 'What they all know', 'Project folders']);
    expect(cards(await open())).toEqual(['Your AIs', 'What they all know', 'Project folders', 'Add an AI']);
  });

  it('has only names while the Mac cannot be reached', async () => {
    const list = await open({ online: false, providers: [health('claude'), health('grok', SIGNED_OUT)], profiles: [note('user_default', 'Teacher')] });
    expect(list.text()).toContain('Your Mac cannot be reached. This is shown again when it is back.');
    expect(list.rows()).toEqual(['Claude', 'Grok']);
    expect(list.text()).not.toMatch(/Ready|Log in|used|recipes|Teacher|Check again/);
  });

  it('looks at all of them again, and says when that was not possible', async () => {
    const list = await open();
    await list.tap('Check again');
    expect(list.app.onToast).toHaveBeenLastCalledWith('Checked again');
    await list.draw({ onCheckAgain: async () => false });
    await list.tap('Check again');
    expect(list.app.onToast).toHaveBeenLastCalledWith('Could not reach your Mac, so nothing was checked.');
  });

  it('says what they all know, and how much waits for a yes', async () => {
    const waiting = [{ id: 's1' }, { id: 's2' }] as unknown as MemoryView['waiting'];
    const list = await open({
      profiles: [note('project', 'Shop'), note('user_default', '\n# Teacher in Leeds\nPrefers short answers.'), note('project', 'Garden')],
      memory: { lines: [1, 2, 3].map(line), waiting },
    });
    const known = list.card('What they all know')!;
    expect([...known.querySelectorAll('li')].map((one) => one.textContent)).toEqual([
      'About youTeacher in Leeds', 'Remembered3 things22 things to remember wait for you', 'Your projects2 notes',
    ]);
    const empty = await open();
    expect(empty.card('What they all know')!.textContent).toBe(
      'What they all knowAbout youNothing yet. A few words about you help every answer.RememberedNothing yet.Your projectsNo notes yet.',
    );
  });

  it('leads to the notes that were tapped', async () => {
    const onOpenNotes = vi.fn();
    const list = await open({ onOpenNotes });
    const rows = () => [...list.card('What they all know')!.querySelectorAll('button')];
    await act(async () => rows()[0]!.click());
    await act(async () => rows()[2]!.click());
    expect(onOpenNotes.mock.calls).toEqual([['user_default'], ['project']]);
  });

  it('has the folders with what may happen in them, and the commands for the Mac', async () => {
    const folders = (await open()).card('Project folders')!;
    expect([...folders.querySelectorAll('li')].map((one) => one.textContent)).toEqual([
      'recipesChanges can be suggested', 'lettersAgents can only read it', 'oldNot found on the Mac any more',
    ]);
    expect(folders.textContent).toContain('npm run projects -- add <folder>');
    expect(folders.textContent).toContain('npm run projects -- changes <name> on');
    const failed = await open({ access: null, accessFailed: true });
    await failed.tap('Try again');
    expect(failed.app.onReloadAccess).toHaveBeenCalledOnce();
  });
});

describe('the page of an AI', () => {
  it('has its parts in one order, and the one about memory in the middle', async () => {
    const page = await open({}, 'claude');
    expect([...page.seen().querySelectorAll('section > h3, section > .settings-row > h3, .settings-card > h3')].map((one) => one.textContent)).toEqual([
      'How full it is', 'What it did', 'What it may use', 'What it remembers', 'Its models', 'Beside this app',
    ]);
    expect(page.card('Can it answer now')!.textContent).toMatch(/^ReadyYour subscription\. Checked .+Check again$/);
  });

  it('sets a command in what the Mac says about it apart from the words', async () => {
    const detail = 'Runs without the macOS sandbox, which does not work here. `npm run doctor` shows why.';
    const now = (await open({ providers: [health('claude', { detail })] }, 'claude')).card('Can it answer now')!;
    expect(now.querySelector('code')!.textContent).toBe('npm run doctor');
    expect(now.textContent).not.toContain('`');
  });

  it('gives no two things one name when pages stand behind one another', async () => {
    const list = await open({ memory: { lines: [line(1)] } });
    for (const id of ['claude', 'grok'] as const) await act(async () => list.sheet().showAi(id));
    await act(async () => list.sheet().showMemory());
    const ids = [...list.place.querySelectorAll('[id]')].map(({ id }) => id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    // Lines stand in cards, as everything on the other pages does.
    expect(list.seen().querySelector('.settings-card > .card-heading')!.textContent).toBe('For all AIs');
  });

  it('has the way back in only for itself', async () => {
    const providers = [health('claude', SIGNED_OUT), health('grok', SIGNED_OUT)];
    const page = await open({ providers }, 'claude');
    expect(page.text()).toContain('claude auth login');
    expect(page.text()).not.toContain('grok:login');
    await page.tap("I've logged in, try again");
    expect(page.app.onReconnect).toHaveBeenCalledExactlyOnceWith('claude');
    expect((await open({}, 'claude')).text()).not.toContain('claude auth login');
  });

  it('says where it is at work, and leads there', async () => {
    vi.mocked(api.getWorkload).mockResolvedValue(week({ now: [run('Menu prices', 'claude', 'working')] }));
    const page = await open({}, 'claude');
    expect(page.card('Can it answer now')!.textContent).toContain('At work in “Menu prices”');
    await page.tap('Open');
    expect(page.app.onOpenThread).toHaveBeenCalledWith('t-Menu prices', 'now');
  });

  it('does not say that one is at work when the Mac did not answer the last time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getWorkload).mockResolvedValueOnce(week({ now: [run('Menu prices', 'claude', 'working')] })).mockRejectedValue(new Error('away'));
    const page = await open({}, 'claude');
    expect(page.text()).toContain('At work in');
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(page.text()).not.toContain('At work in');
  });

  it('shows every limit, and that nobody knows what filled it', async () => {
    const card = (await open({}, 'claude')).card('How full it is')!;
    expect([...card.querySelectorAll('progress')].map((one) => one.getAttribute('aria-label'))).toEqual(['Claude, 5 hours', 'Claude, Week']);
    expect(card.textContent).toContain('Your provider only says how full it is, not what filled it.');
    expect((await open({}, 'grok')).card('How full it is')!.textContent).toContain('Grok does not share its limits.');
    expect((await open({}, 'codex')).card('How full it is')!.textContent).toContain('No figures yet. They appear after the next answer.');
  });

  it('changes how much it should do, and takes that back when the Mac did not save it', async () => {
    const saved = vi.spyOn(api, 'setWorkShare').mockResolvedValueOnce({ claude: 'less' }).mockRejectedValue(new Error('away'));
    const page = await open({}, 'claude');
    const chosen = () => page.seen().querySelector('[role="radio"][aria-checked="true"]')!.textContent;
    expect(chosen()).toBe('Normal');
    await page.tap('Less');
    expect(saved).toHaveBeenCalledWith('claude', 'less');
    expect(chosen()).toBe('Less');
    await page.tap('More');
    expect(chosen()).toBe('Less');
    expect(page.app.onToast).toHaveBeenLastCalledWith('Could not save that. Try again.');
  });

  it('names what it did, five and then twenty, and leads to the answer', async () => {
    vi.mocked(api.getAgentJobs).mockImplementation(async (_, count) =>
      [
        job(0), job(1, { byItself: 'Morning briefing', workingMs: 60_000 }), job(2, { kind: 'review', status: 'error' }), job(3, { status: 'streaming' }),
        ...Array.from({ length: count - 4 }, (_, i) => job(i + 4)),
      ].slice(0, count),
    );
    const page = await open({}, 'claude');
    const card = () => page.card('What it did')!;
    const rows = () => [...card().querySelectorAll<HTMLElement>('li button')];
    expect(card().textContent!.replaceAll('\u00a0', ' ')).toContain('Last 7 days: 14 answers, 22 min of work');
    expect(rows().map((one) => one.querySelector('.ai-row-text > .option-card-desc')!.textContent!.replaceAll('\u00a0', ' '))).toEqual([
      'Answer, 2 min', 'By itself, 1 min', 'Check, did not finish', 'Answer, at work now', 'Answer, 2 min',
    ]);
    await act(async () => rows()[1]!.click());
    expect(page.app.onOpenThread).toHaveBeenCalledWith('t1', 'm1');
    await page.tap('Show 20');
    expect(rows()).toHaveLength(20);
    expect(document.activeElement).toBe(rows()[5]);
    expect(page.button('Show 20')).toBeUndefined();
    await page.tap('Who does what');
    expect(page.app.onOpenWork).toHaveBeenCalledOnce();
  });

  it('asks for what it did once, and again when it has done something', async () => {
    const page = await open({}, 'claude');
    expect(api.getAgentJobs).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getWorkload).mockResolvedValue(week({ agents: [work('claude', 15, 1)] }));
    await page.draw({ change: 'finished' });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(api.getAgentJobs).toHaveBeenCalledTimes(2);
  });

  it('says so when it did nothing, and when that could not be loaded', async () => {
    vi.mocked(api.getAgentJobs).mockResolvedValueOnce([]).mockRejectedValue(new Error('away'));
    expect((await open({}, 'grok')).card('What it did')!.textContent).toContain('Nothing in the last 7 days.');
    const page = await open({}, 'grok');
    expect(page.card('What it did')!.textContent).toContain('Could not load what it did.');
  });

  it('has the switches for what it may use at most, with what stands in the way of one', async () => {
    const page = await open({}, 'grok');
    const switches = [...page.seen().querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(switches.map((one) => [one.getAttribute('aria-label'), one.getAttribute('aria-checked')])).toEqual([
      ['Grok: Web search', 'true'], ['Grok: Project files', 'false'], ['Grok: Suggest file changes', 'true'],
    ]);
    expect(page.text()).toContain('Works only with “Project files” on.');
    expect(page.text()).toContain(NEVER_COMMANDS);
    expect(page.text()).not.toContain('could end up in searches');
    await page.tap('Grok: Web search');
    expect(page.app.onChangeLimit).toHaveBeenCalledWith('grok', { web: false });
    expect((await open({}, 'claude')).text()).toContain('text from files could end up in searches');

    // What it cannot do at all is not shown as allowed.
    const study = await open({ providers: mac(THE_FOUR, linkedViewsOf()) }, STUDY_ID);
    expect(study.button('Study: Web search').getAttribute('aria-checked')).toBe('false');
    expect(study.button('Study: Web search').disabled).toBe(true);
    expect(study.text()).toContain('Cannot search the web.');
  });

  it('takes a connection away after a second tap, and never gives one', async () => {
    const services = connected([NOTES]);
    const page = await open({ services }, 'claude');
    expect(page.card('What it may use')!.textContent).toContain('Notes2 tools look things up, 1 asks firstTake away');
    await page.tap('Take away: Notes');
    expect(page.text()).toContain('Take Notes away from Claude?');
    expect(services.lower).not.toHaveBeenCalled();
    await page.tap('Not now');
    expect(document.activeElement).toBe(page.button('Take away: Notes'));
    await page.tap('Take away: Notes');
    await act(() => new Promise((done) => setTimeout(done, 650)));
    await page.tap('Take away');
    expect(services.lower).toHaveBeenCalledWith('notes', { withoutAgents: ['claude'] });
    expect(page.app.onToast).toHaveBeenLastCalledWith('Claude cannot use Notes any more.');
    expect(page.app.onLowered).toHaveBeenCalledOnce();
    await page.tap('What each one can do');
    expect(page.app.onOpenConnections).toHaveBeenCalledOnce();
  });

  it('does not say that a connection was taken away when it was not', async () => {
    const services = connected([NOTES]);
    vi.mocked(services.lower).mockResolvedValue('Could not reach your Mac. Nothing was changed.');
    const page = await open({ services }, 'claude');
    await page.tap('Take away: Notes');
    await act(() => new Promise((done) => setTimeout(done, 650)));
    await page.tap('Take away');
    expect(page.app.onToast).toHaveBeenCalledExactlyOnceWith('Could not reach your Mac. Nothing was changed.');
    expect(page.app.onLowered).not.toHaveBeenCalled();
    expect(page.button('Take away: Notes')).toBeDefined();
  });

  it('says why it has no connections', async () => {
    const uses = async (services: ConnectionsState | null, agent: ProviderId = 'claude', providers = THE_FOUR) =>
      (await open({ services, providers }, agent)).card('What it may use')!.textContent!;
    expect(await uses(connected([]))).toContain('None. You connect services on your Mac: npm run connections');
    expect(await uses(connected([{ ...NOTES, agents: ['grok'] }]))).toContain('None. Here you can only allow less. To allow more, use your Mac: npm run connections');
    expect(await uses(connected([NOTES], { claude: 'too_old' }))).toContain('Update Claude on your Mac to use connections.');
    expect(await uses(connected([{ ...NOTES, problem: { kind: 'sign_in', at: 1 } }]))).toContain('Needs your sign-in on the Mac');
    expect(await uses(connected([NOTES]), STUDY_ID, mac(THE_FOUR, linkedViewsOf()))).toContain('It cannot use connections.');
    expect(await uses(null)).not.toContain('Connections');
  });

  it('names its models, where they are set, and which one answered last', async () => {
    const providers = [health('claude'), health('grok', { transport: 'api' }), health('codex', { capabilities: { supportsImages: false, supportsJsonSchema: false, models: { fast: 'default', deep: 'default' } } })];
    vi.mocked(api.getAgentJobs).mockResolvedValue([job(1, { status: 'streaming', modelId: 'not-this-one' }), job(2)]);
    const models = async (agent: ProviderId) => (await open({ providers }, agent)).card('Its models')!.textContent!;
    expect(await models('claude')).toContain('Fastclaude-smallDeepclaude-largeThe last answer came from claude-opus-5.');
    expect(await models('claude')).toContain('in the file .env: CLAUDE_MODEL_FAST and CLAUDE_MODEL_DEEP. Then start the app again.');
    expect(await models('grok')).toContain('GROK_API_MODEL_FAST');
    expect(await models('codex')).toContain('Fastchosen by the ChatGPT programDeepchosen by the ChatGPT program');
    vi.mocked(api.getAgentJobs).mockResolvedValue([]);
    expect(await models('claude')).not.toContain('The last answer');
  });

  it('has the switch of a linked AI on top, which works only where it can help', async () => {
    const page = async (news: Partial<LinkedView>) => open({ providers: mac(THE_FOUR, linkedViewsOf(news)) }, STUDY_ID);
    const study = await page({});
    const card = study.card('Can it answer now')!;
    expect(card.firstElementChild!.textContent).toMatch(/Ask StudyOn this MacCosts nothing$/);
    expect(study.text()).toContain('Changed on your Mac with npm run ais.');
    await study.tap('Ask Study');
    expect(study.app.onSwitchLinked).toHaveBeenCalledWith(STUDY_ID, false);
    const untested = await page({ isTested: false, isOn: false, state: 'off' });
    expect(untested.text()).toContain('Not tested yet. Test it on your Mac.');
    expect(untested.button('Ask Study').disabled).toBe(true);
    expect((await page({ state: 'not_here' })).button('Ask Study').disabled).toBe(true);
  });

  it('says what a company costs and gets', async () => {
    const cloud = await open({ providers: mac(THE_FOUR, linkedViewsOf()), usage: { providers: [used(CLOUD_ID, [], { messages: 3, costUsd: 0.03 })] } }, CLOUD_ID);
    expect(cloud.card('What it costs')!.textContent).toContain('About 3 cents in 7 days');
    expect(cloud.text()).toContain('the app sends the texts of files to Cloud Example (api.example.com).');
    expect(cloud.text()).toContain('It gets only what this app sends. What Cloud Example keeps of it is up to Cloud Example.');
  });

  it('says how to set up one that is not there, and still what it did and remembers', async () => {
    const page = await open({ providers: [health('claude'), health('grok', MISSING)] }, 'grok');
    expect(page.text()).toMatch(/^Not set up/);
    expect(page.text()).toContain('npm run grok:login');
    expect(page.card('What it did')).not.toBeNull();
    expect(page.text()).toContain('What it remembers');
    expect(page.card('What it may use')).toBeNull();
    const gone = await open({ providers: THE_FOUR }, STUDY_ID);
    expect(gone.text()).toContain('Not linked any more');
    expect(gone.text()).toContain('npm run ais');
    expect(gone.card('What it costs')).toBeNull();
    // What it has cost still counts, but there is no work left to give it.
    const cost = await open({ usage: { providers: [used(STUDY_ID, [], { messages: 3, costUsd: 0.03 })] } }, STUDY_ID);
    expect(cost.card('What it costs')!.textContent).toBe('What it costsAbout 3 cents in 7 days');
  });

  it('shows nothing old while the Mac cannot be reached, and asks it for nothing', async () => {
    const page = await open({ online: false }, 'claude');
    expect(page.text()).toMatch(/^Your Mac cannot be reached\. This is shown again when it is back\./);
    expect(page.seen().querySelector('[role="switch"], progress, [role="radio"]')).toBeNull();
    expect(api.getAgentJobs).not.toHaveBeenCalled();
    await page.draw({ online: true });
    expect(api.getAgentJobs).toHaveBeenCalledOnce();
    expect(page.card('What it may use')).not.toBeNull();
  });

  it('says only once that the Mac cannot be reached', async () => {
    const page = await open({ online: false, memory: null }, 'claude');
    expect(page.text().match(/Your Mac cannot be reached/g)).toHaveLength(1);
    expect(page.card('What it remembers')).toBeNull();
    await page.draw({ online: true });
    expect(page.card('What it remembers')).not.toBeNull();
  });

  it('keeps a line that is being written when the Mac is gone for a moment', async () => {
    const page = await open({}, 'claude');
    await page.tap('Add something');
    const field = () => page.card('What it remembers')!.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), 'Prices are in');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.draw({ online: false });
    expect(field().value).toBe('Prices are in');
    await page.draw({ online: true });
    expect(field().value).toBe('Prices are in');
  });

  it('stays as it was while "Remembered" lies on it', async () => {
    const page = await open({}, 'claude');
    await page.tap('Show 20');
    const before = page.seen();
    await act(async () => page.sheet().showMemory());
    expect(page.seen()).not.toBe(before);
    await act(async () => page.sheet().back());
    expect(page.seen()).toBe(before);
    expect(before.querySelectorAll('.ai-job')).toHaveLength(20);
  });
});

describe('the words', () => {
  it('beside this app are right for each of them', () => {
    expect(besideWords('claude', health('claude'))).toBe('Claude does not read your own Claude settings or rules here, and it cannot write into its own memory.');
    expect(besideWords('grok', health('grok'))).toBe('Grok works here in a folder of its own. Its own memory is switched off.');
    expect(besideWords('codex', health('codex'))).toBe('ChatGPT works here in a folder of its own. Its own memory is switched off.');
    const antigravity = besideWords('antigravity', health('antigravity'));
    expect(antigravity).toContain('reads its own settings on your Mac (`~/.gemini`)');
    expect(antigravity).toContain('It keeps a record there of what it was asked here. AI-Collab cannot see or change that.');
    expect(besideWords('claude', health('claude', { transport: 'api' }))).toBe('It gets only what this app sends.');
  });

  it('promise nothing that is not there', async () => {
    const providers = mac(THE_FOUR, linkedViewsOf());
    for (const page of [undefined, ...PROVIDER_IDS, STUDY_ID, CLOUD_ID]) {
      const text = (await open({ providers }, page)).text();
      expect(text).not.toMatch(/\bsoon\b|\bcoming\b|\bmachine\b|\bworkspace\b|\u2014/i);
      expect(text).not.toMatch(/in Settings/);
    }
  });

  it('say how the tools of a connection behave', () => {
    const say = (...tools: ToolView[]) => toolWords({ tools });
    expect(say(tool('free', true), tool('free', true), tool('ask', true), tool('ask', false))).toBe('2 tools look things up, 2 ask first');
    expect(say(tool('free', true), tool('free', false))).toBe('1 tool looks things up, 1 changes things without asking');
    expect(say(tool('ask', false), { ...tool('ask', false), news: 'changed' } as unknown as ToolView)).toBe('1 tool asks first');
    expect(say(tool('off', true))).toBe('All its tools are off');
    expect(say()).toBe('No tools');
  });

  it('say the day as people do, also after midnight and in another year', () => {
    const at = (text: string) => new Date(text).getTime();
    expect(jobDay(at('2026-03-02T10:12'), at('2026-03-02T23:00'))).toMatch(/^today 10:12/);
    expect(jobDay(at('2026-03-01T23:59'), at('2026-03-02T00:05'))).toBe('yesterday');
    expect(jobDay(at('2025-12-30T10:00'), at('2026-01-02T10:00'))).toMatch(/2025/);
  });
});

describe('the name of an AI', () => {
  const draw = async (showAi: ((id: ProviderId) => void) | null, agent: ProviderId | null, name: ReactNode) => {
    const place = document.createElement('div');
    const root = createRoot(place);
    roots.push(root);
    await act(async () => root.render(createElement(ShowAi.Provider, { value: showAi }, createElement(AiDoor, { agent, children: name }))));
    return place;
  };

  it('is a button to its page, and only a name where a tap chooses or nobody is meant', async () => {
    const showAi = vi.fn();
    const door = await draw(showAi, 'grok', 'Grok');
    door.querySelector('button')!.click();
    expect(showAi).toHaveBeenCalledExactlyOnceWith('grok');
    expect((await draw(null, 'grok', 'Grok')).innerHTML).toBe('Grok');
    expect((await draw(showAi, null, 'Assistant')).innerHTML).toBe('Assistant');
  });
});
