// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { ChosenView, LibraryEntry, LibraryItem, LibraryKind } from '../src/shared/library.js';
import type { ProviderId } from '../src/shared/types.js';
import { castWorkflow, type Cast, type WorkflowStep } from '../src/shared/workflows.js';
import { ChosenLine } from '../src/web/components/library/ChosenLine.js';
import { LibrarySheet } from '../src/web/components/library/LibrarySheet.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { libraryApi, type LibraryChange } from '../src/web/lib/api-library.js';
import { clearAllDrafts, readUnsavedNotes, writeUnsavedNotes } from '../src/web/lib/drafts.js';
import {
  canHave, completeItem, countQuestions, describeCast, describeNeeds, describeRow, describeWay, describeWho, emptyItem, emptyStep, itemProblem,
  removeStep, SEARCH_FROM, searchEntries, sectionsOf,
} from '../src/web/lib/library.js';
import { suggest } from '../src/web/lib/suggest.js';
import { useLibrary, type Chosen, type LibraryState } from '../src/web/lib/use-library.js';
import { openItem, useLibrarySheet, type LibrarySheetState } from '../src/web/lib/use-library-sheet.js';

const item = (kind: LibraryKind, id: string, more: Partial<LibraryItem> = {}): LibraryItem => ({
  ...emptyItem(kind, id), title: id.charAt(0).toUpperCase() + id.slice(1), card: `About ${id}.`, ask: `Ask ${id}`, text: `Words of ${id}`, ...more,
});
const entry = (one: LibraryItem, more: Partial<LibraryEntry> = {}): LibraryEntry => ({
  item: one, from: 'app', changed: false, newerOriginal: false, note: '', lastUsedAt: null, updatedAt: null, ...more,
});
const step = (title: string, more: Partial<WorkflowStep> = {}): WorkflowStep => ({
  title, agents: 1, who: 'any', reads: 'conversation', text: 'Do it.', ...more,
});
const cast = (...agents: [number, ProviderId][]): Cast => ({
  seats: agents.map(([number, agent], place) => ({ step: number, place, agent })),
  parts: [],
});

describe('the list', () => {
  const entries = [
    entry(item('role', 'mine'), { from: 'own' }),
    entry(item('role', 'editor'), { changed: true }),
    entry(item('schedule', 'briefing', { needs: ['web'] })),
    entry(item('workflow', 'three-drafts', { steps: [step('Draft', { agents: 3 }), step('Pick')], minAgents: 2 })),
    entry(item('schedule', 'check', { group: 'code' })),
    entry(item('role', 'critic')),
    entry(item('skill', 'complaint')),
    entry(item('role', 'reviewer', { group: 'code', helps: ['folder'] })),
    entry(item('role', 'bug-hunter', { group: 'code' }), { changed: true }),
  ];

  it('holds everything once, with what is mine first and what is for code together', () => {
    expect(sectionsOf(entries).map(({ title, entries: list }) => [title, list.map((one) => one.item.id)])).toEqual([
      ['Mine', ['mine', 'editor', 'bug-hunter']],
      ['For one message', ['complaint', 'three-drafts']],
      ['Roles: they stay on in a conversation', ['critic']],
      ['Scheduled tasks: they come by themselves', ['briefing']],
      ['For code projects', ['reviewer', 'check']],
    ]);
    expect(sectionsOf([])).toEqual([]);
  });

  it('finds a thing by its name, its sentence or its kind', () => {
    const find = (query: string) => searchEntries(entries, query).map((one) => one.item.id);
    expect(find('ABOUT crit')).toEqual(['critic']);
    expect(find('workflow')).toEqual(['three-drafts']);
    expect(find(' ')).toHaveLength(entries.length);
    expect(find('nowhere')).toEqual([]);
  });

  it('says in small what it is, what it uses and what it wishes for', () => {
    const say = (id: string, ready: ProviderId[] = ['claude', 'grok']) => describeRow(entries.find((one) => one.item.id === id)!, ready);
    expect(say('critic')).toBe('Role');
    expect(say('briefing')).toBe('Scheduled task · Needs web search');
    expect(say('reviewer')).toBe('Role · Works better with a project folder');
    expect(say('three-drafts')).toBe('Workflow · like 4 questions');
    expect(say('three-drafts', ['claude'])).toBe('Workflow · like 4 questions · Needs 2 agents');
    expect(say('three-drafts', [])).toContain('Needs 2 agents');
    expect(say('critic', [])).toBe('Role');
  });

  it('does not say again in a row what stands above the list', () => {
    const rows = sectionsOf(entries).map((section) => section.entries.map((one) => describeRow(one, ['claude', 'grok'], section)));
    const [mine, forOneMessage, roles, tasks, code] = rows;
    expect(mine).toEqual(['Role', 'Role', 'Role']);
    expect(forOneMessage).toEqual(['Skill', 'Workflow · like 4 questions']);
    expect(roles).toEqual(['']);
    expect(tasks).toEqual(['Needs web search']);
    expect(code).toEqual(['Role', 'Scheduled task']);
  });

  it('says on the page of a thing what has to be there for it', () => {
    const needs = (more: Partial<LibraryItem>, kind: LibraryKind = 'role') => describeNeeds(item(kind, 'x', more));
    expect(needs({ needs: ['web', 'folder'] })).toBe('Web search and a project folder.');
    expect(needs({ helps: ['connection:notion'] })).toBe('Nothing. It works better with the connection Notion.');
    expect(needs({ minAgents: 2, helps: ['web'] }, 'workflow')).toBe('2 agents.');
    expect(needs({}, 'schedule')).toBe('Nothing.');
    expect(needs({ ask: 'Paste your text…' })).toBe('Nothing. Paste a text and go.');
    expect(needs({ ask: 'What is on your mind?' })).toBe('Nothing. Just write.');
  });
});

describe('who does which step', () => {
  const steps = [step('Collect', { agents: 2 }), step('Pick')];

  it('is told by name, and that one agent does it all', () => {
    const two = cast([1, 'claude'], [1, 'grok'], [2, 'codex']);
    expect(describeCast(steps, two)).toBe('Collect: Claude and Grok · Pick: ChatGPT');
    expect(describeWay(steps, two)).toBe('Claude and Grok → ChatGPT · like 3 questions');
    const alone = cast([1, 'claude'], [1, 'claude'], [2, 'claude']);
    expect(describeCast(steps, alone)).toBe('only Claude is ready, so it does every step, each time fresh');
    const ideas = item('workflow', 'ideas', { steps });
    expect(describeWho(ideas, two, ['claude', 'grok', 'codex'])).toBe('Collect: Claude and Grok · Pick: ChatGPT.');
    expect(describeWho(ideas, alone, ['claude'])).toBe('Only Claude is ready, so it does every step, each time fresh.');
    // It cannot begin, so nobody does every step.
    expect(describeWho({ ...ideas, minAgents: 2 }, alone, ['claude'])).toBe('Ideas needs 2 agents. Only Claude can answer now.');
    expect(describeWho(ideas, cast(), [])).toBe('No agent is ready to answer.');
    expect(describeWho(item('role', 'x', { prefer: ['claude', 'codex'] }), cast(), [])).toBe('Whoever answers here. Best with Claude or ChatGPT.');
  });

  it('counts everybody as at least three', () => {
    expect(countQuestions([step('All', { agents: 'all' }), step('End')], 1)).toBe(4);
    expect(countQuestions([step('All', { agents: 'all' })], 4)).toBe(4);
    expect(describeWay([step('One')], cast())).toBe('like 1 question');
  });
});

describe('something of one’s own', () => {
  it('needs a name and its words, and gets the rest from them', () => {
    const role = { ...emptyItem('role', 'x'), title: ' Planner ' };
    expect(itemProblem(emptyItem('role', 'x'))).toBe('Give it a name.');
    expect(itemProblem(role)).toBe('Say in a line or two what it should do.');
    expect(itemProblem({ ...role, text: 'Plan it.' })).toBeNull();
    expect(completeItem({ ...role, text: 'Plan it.' })).toMatchObject({ title: 'Planner', card: 'Plan it.', ask: 'Ask anything…', text: 'Plan it.' });
    expect(completeItem({ ...role, text: 'Plan it. '.repeat(40) }).card.length).toBeLessThanOrEqual(120);
    expect(completeItem({ ...role, card: 'Mine', ask: 'What?', text: 'x' })).toMatchObject({ card: 'Mine', ask: 'What?' });
    expect(itemProblem({ ...emptyItem('workflow', 'w'), title: 'W' })).toBe('Say for each step what happens in it.');
  });

  it('is never cut when it is too long, and says how long it is', () => {
    const role = { ...emptyItem('role', 'x'), title: 'Planner', text: 'x'.repeat(4_321) };
    expect(itemProblem(role)).toBe('This text is too long. 4,000 characters are possible. It has 4,321.');
    expect(itemProblem(role, 4_321)).toBeNull();
    const steps = [step('Look'), step('', { text: 'x'.repeat(3_001) })];
    expect(itemProblem({ ...emptyItem('workflow', 'w'), title: 'W', steps })).toBe(
      'Step 2: This text is too long. 3,000 characters are possible. It has 3,001.',
    );
  });

  it('needs one agent only once nobody works side by side in it', () => {
    const ideas = item('workflow', 'ideas', { steps: [step('Collect', { agents: 2 }), step('Pick')], minAgents: 2 });
    expect(completeItem(ideas).minAgents).toBe(2);
    expect(completeItem({ ...ideas, steps: [step('Collect'), step('Pick')] }).minAgents).toBeUndefined();
  });

  it('gives a step without a name its number', () => {
    const steps = [step(' Look '), step('  ')];
    expect(completeItem({ ...emptyItem('workflow', 'w'), title: 'W', steps }).steps!.map(({ title }) => title)).toEqual(['Look', 'Step 2']);
  });

  it('keeps the steps of a workflow right when one of them goes', () => {
    expect(emptyStep(1)).toMatchObject({ who: 'any', reads: 'conversation' });
    expect(emptyStep(3)).toMatchObject({ title: 'Step 3', who: { not: [2] }, reads: [2] });
    const steps = [
      step('A'), step('B', { who: { not: [1] }, reads: [1] }), step('C', { who: { same: 1 }, reads: [1, 2] }), step('D', { who: { not: [2, 3] }, reads: [3] }),
    ];
    expect(removeStep(steps, 1).map(({ title, who, reads }) => [title, who, reads])).toEqual([
      ['B', 'any', 'conversation'], ['C', 'any', [1]], ['D', { not: [1, 2] }, [2]],
    ]);
    expect(removeStep(steps, 2)[1]).toMatchObject({ title: 'C', who: { same: 1 }, reads: [1] });
  });
});

describe('what the empty conversation offers', () => {
  const at = (hour: number, day = 1) => new Date(2027, 0, day, hour);
  const all = ['editor', 'critic', 'sounding-board', 'patient-teacher', 'troubleshooter'].map((id) => entry(item('role', id)));
  const briefing = entry(item('schedule', 'morning-briefing', { needs: ['web'] }));
  const ideas = entry(item('workflow', 'fresh-ideas', { steps: [step('A')], minAgents: 2 }));
  const code = entry(item('skill', 'plan-a-change', { group: 'code', helps: ['folder'] }));
  const everything = { ready: 4, can: () => true };
  const ids = (list: LibraryEntry[]) => list.map((one) => one.item.id);

  it('is the one used last, one for the hour, and one that was never used', () => {
    const used = [{ ...all[1]!, lastUsedAt: 5 }, { ...all[4]!, lastUsedAt: 9 }];
    const entries = [...used, all[0]!, all[2]!, all[3]!, briefing];
    const morning = ids(suggest(entries, { time: at(8), ...everything }));
    expect(morning.slice(0, 2)).toEqual(['troubleshooter', 'morning-briefing']);
    expect(['editor', 'sounding-board', 'patient-teacher']).toContain(morning[2]);
    expect(ids(suggest(entries, { time: at(12), ...everything }))[1]).toBe('editor');
    expect(ids(suggest(entries, { time: at(23), ...everything }))[1]).toBe('sounding-board');
  });

  it('is always three different ones, and others on another day', () => {
    const seen = new Set<string>();
    for (let day = 1; day <= 5; day += 1) {
      const three = ids(suggest(all, { time: at(8, day), ...everything }));
      expect(new Set(three).size).toBe(3);
      expect(ids(suggest(all, { time: at(10, day), ...everything }))).toEqual(three);
      three.forEach((id) => seen.add(id));
    }
    expect(seen.size).toBe(5);
    expect(ids(suggest([all[0]!], { time: at(8), ...everything }))).toEqual(['editor']);
    expect(suggest([], { time: at(8), ...everything })).toEqual([]);
  });

  it('leaves out what cannot work now', () => {
    const nothing = { time: at(8), ready: 1, can: () => false };
    expect(ids(suggest([briefing, ideas, code, all[1]!], nothing))).toEqual(['critic']);
    // While nobody is signed in, there is still something to look at.
    expect(ids(suggest([ideas, ...all], { ...nothing, ready: 0 }))).toHaveLength(3);
  });

  it('knows what is possible from what the owner allows', () => {
    const access = (web: boolean, available: boolean) =>
      ({
        agents: [{ provider: 'claude', limit: { web }, supported: { web: true } }],
        projects: [{ id: 'p', name: 'Garden', available }],
      }) as unknown as AccessOverview;
    expect(canHave('web', null)).toBe(false);
    expect(canHave('web', access(false, true))).toBe(false);
    expect(canHave('web', access(true, false))).toBe(true);
    expect(canHave('folder', access(true, false))).toBe(false);
    expect(canHave('folder', access(false, true))).toBe(true);
    expect(canHave('connection:notion', access(true, true))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// What is chosen, and what is saved
// ---------------------------------------------------------------------------

const EDITOR = entry(item('role', 'editor'));
const COMPLAINT = entry(item('skill', 'complaint'));
const SIGN = entry(item('skill', 'sign'));
const PLAN = entry(item('skill', 'plan'));
const DRAFTS = entry(item('workflow', 'drafts', { steps: [step('Draft'), step('Pick')] }));
const NOTHING_ON: ChosenView = { role: null, skills: [] };

/** A Mac with one conversation "t", and a device that shows it. */
function boot(start: { threadId?: string | null; live?: boolean } = {}) {
  const mac = { entries: [EDITOR, COMPLAINT, SIGN, PLAN, DRAFTS], version: 1, on: { t: NOTHING_ON } as Record<string, ChosenView> };
  const asked: string[] = [];
  const toasts: { message: string; act?: () => void }[] = [];
  let fail: ApiClientError | null = null;
  const orFail = () => {
    if (fail) throw fail;
  };
  const replace = (next: LibraryEntry) => {
    mac.version += 1;
    mac.entries = mac.entries.map((one) => (one.item.id === next.item.id ? next : one));
    return next;
  };
  vi.spyOn(libraryApi, 'list').mockImplementation(async (known) => {
    orFail();
    const version = String(mac.version);
    return known === version ? null : { entries: mac.entries, version };
  });
  vi.spyOn(libraryApi, 'save').mockImplementation(async (_kind: LibraryKind, id: string, { note, item: words, basedOn }: LibraryChange) => {
    orFail();
    asked.push(`save ${id} ${note ?? words?.text}`);
    const now = mac.entries.find((one) => one.item.id === id);
    if (now && (now.updatedAt ?? undefined) !== basedOn) {
      throw new ApiClientError({ code: 'CONFLICT', message: 'Changed.', status: 409, problem: 'changed_elsewhere' });
    }
    const next = entry(words ?? now!.item, { ...now, item: words ?? now!.item, from: now?.from ?? 'own', note: note ?? now?.note ?? '', updatedAt: (now?.updatedAt ?? 0) + 1 });
    if (!now) mac.entries = [next, ...mac.entries];
    return replace(next);
  });
  vi.spyOn(libraryApi, 'remove').mockImplementation(async (_kind, id) => {
    orFail();
    const removed = mac.entries.find((one) => one.item.id === id)!;
    mac.version += 1;
    if (removed.from === 'app') return { entry: replace({ ...removed, item: item('role', id), changed: false, updatedAt: null }), removed };
    mac.entries = mac.entries.filter((one) => one !== removed);
    return { entry: null, removed };
  });
  vi.spyOn(libraryApi, 'choose').mockImplementation(async (thread, choice) => {
    asked.push(`choose ${thread} ${JSON.stringify(choice)}`);
    orFail();
    const named = (id: string) => ({ id, name: mac.entries.find((one) => one.item.id === id)!.item.title });
    const { role, skills } = mac.on[thread] ?? NOTHING_ON;
    const left = skills.filter(({ id }) => id !== choice.dropSkill);
    mac.on[thread] = {
      role: choice.role === undefined ? role : choice.role === null ? null : named(choice.role),
      skills: [...left, ...[choice.keepSkill ?? []].flat().map(named)],
    };
    return mac.on[thread]!;
  });

  const props = { threadId: start.threadId === undefined ? 't' : start.threadId, createdThreadId: null as string | null, live: start.live ?? true };
  const shown: Record<string, ChosenView> = {};
  let state!: LibraryState;
  const place = document.createElement('div');
  const root: Root = createRoot(place);
  roots.push(root);
  const onToast = (message: string, opts?: { onAction?: () => void }) => void toasts.push({ message, act: opts?.onAction });
  const Device = () => {
    state = useLibrary({
      ...props,
      allowed: true,
      shown: true,
      stored: shown[props.threadId ?? ''] ?? NOTHING_ON,
      onStored: (thread, stored) => {
        shown[thread] = stored;
        draw();
      },
      onToast,
    });
    return null;
  };
  const draw = () => root.render(createElement(Device));
  const rest = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  return {
    mac, asked, toasts, shown, rest,
    get now() {
      return state;
    },
    names: () => [state.chosen.role?.name, ...state.chosen.skills.map((skill) => `${skill.name}${skill.staysOn ? '!' : ''}`), state.chosen.workflow?.item.title].filter(Boolean),
    failWith: (status: number | null, problem?: 'gone' | 'too_long_together') => {
      fail = status === null ? null : new ApiClientError({ code: 'X', message: `No ${status}`, status, problem });
    },
    show: async (next: Partial<typeof props> = {}) => {
      Object.assign(props, next);
      await act(async () => draw());
      await rest();
    },
    do: async (what: (library: LibraryState) => void) => {
      await act(async () => what(state));
      await rest();
    },
  };
}
const roots: Root[] = [];

describe('the library on a device', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
  });
  afterEach(() => {
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('comes from the Mac, and is asked again only for what has changed', async () => {
    const device = boot();
    await device.show();
    expect(device.now.entries).toHaveLength(5);
    const before = device.now.entries;
    await device.rest(15_000);
    expect(device.now.entries).toBe(before);
    expect(vi.mocked(libraryApi.list).mock.calls.at(-1)).toEqual(['1']);
    device.mac.version += 1;
    device.mac.entries = [EDITOR];
    await device.rest(15_000);
    expect(device.now.entries).toEqual([EDITOR]);
    // An answer that holds no list changes nothing.
    vi.mocked(libraryApi.list).mockResolvedValueOnce({} as never);
    await device.rest(15_000);
    expect(device.now.entries).toEqual([EDITOR]);
  });

  it('turns on a role at once, and tells the Mac', async () => {
    const device = boot();
    await device.show();
    await device.do(({ choose }) => choose(EDITOR));
    expect(device.names()).toEqual(['Editor']);
    expect(device.now.question).toBe('Ask editor');
    expect(device.asked).toEqual(['choose t {"role":"editor"}']);
    expect(await device.now.settled()).toBe(true);
    await device.do(({ sent }) => sent('t'));
    expect(device.now.question).toBeUndefined();
    expect(device.names()).toEqual(['Editor']);
    await device.do(({ takeOff }) => takeOff('editor'));
    expect(device.names()).toEqual([]);
    expect(device.mac.on.t).toEqual(NOTHING_ON);
  });

  it('takes a role off again when the Mac does not want it, and says why', async () => {
    const device = boot();
    await device.show();
    device.failWith(422, 'too_long_together');
    let settled: Promise<boolean> | undefined;
    await device.do((library) => {
      library.choose(EDITOR);
      settled = library.settled();
    });
    expect(await settled).toBe(false);
    expect(device.names()).toEqual([]);
    expect(device.now.question).toBeUndefined();
    expect(device.toasts.map(({ message }) => message)).toEqual(['No 422']);
    device.failWith(0);
    await device.do(({ choose }) => choose(EDITOR));
    expect(device.toasts.at(-1)!.message).toBe('Your Mac cannot be reached, so nothing was changed.');
  });

  it('shows what the Mac has when several changes one after the other do not reach it', async () => {
    const device = boot();
    device.shown.t = { role: { id: 'editor', name: 'Editor' }, skills: [] };
    await device.show();
    await device.do(({ choose }) => choose(SIGN));
    device.failWith(0);
    let settled: Promise<boolean> | undefined;
    await act(async () => device.now.keep('sign'));
    await act(async () => {
      device.now.takeOff('editor');
      settled = device.now.settled();
    });
    await device.rest();
    expect(await settled).toBe(false);
    expect(device.names()).toEqual(['Editor', 'Sign']);

    // One that fails holds the message back, also when the one after it gets through.
    vi.mocked(libraryApi.choose).mockRejectedValueOnce(new ApiClientError({ code: 'X', message: 'No', status: 500 }));
    device.failWith(null);
    await device.do((library) => {
      library.choose(EDITOR);
      library.keep('sign');
      settled = library.settled();
    });
    expect(await settled).toBe(false);
    expect(device.names()).toContain('Sign!');
    expect(await device.now.settled()).toBe(true);
  });

  it('keeps a role for when the connection is back', async () => {
    const device = boot();
    await device.show();
    await device.show({ live: false });
    await device.do(({ choose }) => choose(EDITOR));
    expect(device.names()).toEqual([]);
    expect(device.asked).toEqual([]);
    expect(device.toasts.map(({ message }) => message)).toEqual(['A role can be chosen when the connection is back.']);
  });

  it('takes a skill for the next message only, or lets it stay on', async () => {
    const device = boot();
    await device.show();
    await device.do(({ choose }) => choose(COMPLAINT));
    await device.do(({ choose }) => choose(COMPLAINT));
    await device.do(({ choose }) => choose(SIGN));
    expect(device.names()).toEqual(['Complaint', 'Sign']);
    expect(device.now.forMessage).toEqual({ skills: ['complaint', 'sign'] });
    await device.do(({ choose }) => choose(PLAN));
    expect(device.toasts.map(({ message }) => message)).toEqual(['2 skills can be on at once. Take one off first.']);
    expect(device.asked).toEqual([]);
    await device.do(({ keep }) => keep('sign'));
    expect(device.names()).toEqual(['Sign!', 'Complaint']);
    expect(device.asked).toEqual(['choose t {"keepSkill":"sign"}']);
    await device.do(({ sent }) => sent('t'));
    expect(device.names()).toEqual(['Sign!']);
    expect(device.now.forMessage).toEqual({});
    await device.do(({ takeOff }) => takeOff('sign'));
    expect(device.asked.at(-1)).toBe('choose t {"dropSkill":"sign"}');
  });

  it('goes on with a workflow that was deleted elsewhere, so that the Mac can say so', async () => {
    const device = boot();
    await device.show();
    await device.do(({ choose }) => choose(DRAFTS));
    device.mac.version += 1;
    device.mac.entries = [EDITOR];
    await device.do(({ refresh }) => void refresh());
    expect(device.now.entries).toEqual([EDITOR]);
    expect(device.names()).toEqual(['Drafts']);
    await device.do(({ sent }) => sent('t'));
    expect(device.names()).toEqual([]);
  });

  it('takes a workflow or skills, never both', async () => {
    const device = boot();
    await device.show();
    await device.do(({ choose }) => choose(COMPLAINT));
    await device.do(({ choose }) => choose(DRAFTS));
    expect(device.names()).toEqual(['Drafts']);
    expect(device.now.question).toBe('Ask drafts');
    await device.do(({ choose }) => choose(SIGN));
    expect(device.names()).toEqual(['Sign']);
  });

  it('does not take off what was chosen while the message was on its way', async () => {
    const device = boot();
    await device.show();
    await device.do(({ choose }) => choose(COMPLAINT));
    const { sent } = device.now;
    await device.do(({ choose }) => choose(SIGN));
    await device.do(() => sent('t'));
    expect(device.names()).toEqual(['Sign']);
    expect(device.now.question).toBe('Ask sign');
  });

  it('keeps for each conversation what is chosen there', async () => {
    const device = boot();
    await device.show();
    await device.do(({ choose }) => choose(COMPLAINT));
    await device.show({ threadId: 'other' });
    expect(device.names()).toEqual([]);
    await device.show({ threadId: 't' });
    expect(device.names()).toEqual(['Complaint']);
    await device.do(({ putBack }) => putBack(['sign', 'unknown']));
    expect(device.names()).toEqual(['Sign']);
    await device.do(({ putBack }) => putBack([], 'Drafts'));
    expect(device.names()).toEqual(['Drafts']);
    await device.do(({ putBack }) => putBack([], 'Not there any more'));
    expect(device.names()).toEqual([]);
  });

  it('takes what was chosen on the empty screen into the conversation that is made of it', async () => {
    const device = boot({ threadId: null });
    await device.show();
    await device.do(({ choose }) => choose(EDITOR));
    await device.do(({ choose }) => choose(COMPLAINT));
    await device.do(({ choose }) => choose(SIGN));
    await device.do(({ keep }) => keep('sign'));
    expect(device.names()).toEqual(['Editor', 'Sign!', 'Complaint']);
    expect(device.asked).toEqual([]);
    expect(device.now.forThread).toEqual({ role: 'editor', keepSkill: ['sign'] });
    expect(device.now.forMessage).toEqual({ skills: ['complaint'] });
    const { sent } = device.now;
    await device.show({ threadId: 'new', createdThreadId: 'new' });
    expect(device.names()).toEqual(['Editor', 'Sign!', 'Complaint']);
    await device.do(() => sent('new'));
    expect(device.names()).toEqual(['Editor', 'Sign!']);
    await device.show({ threadId: null });
    expect(device.names()).toEqual([]);
    expect(device.now.forThread).toEqual({});
  });

  it('forgets what was chosen on the empty screen when another conversation is opened', async () => {
    const device = boot({ threadId: null });
    await device.show();
    await device.do(({ choose }) => choose(EDITOR));
    await device.do(({ choose }) => choose(COMPLAINT));
    await device.show({ threadId: 't' });
    expect(device.names()).toEqual([]);
    await device.show({ threadId: null });
    expect(device.names()).toEqual([]);
  });

  it('saves the two lines by itself, before the role is taken with them', async () => {
    const device = boot();
    await device.show();
    await device.do(({ notes }) => notes.type(EDITOR, 'I run'));
    await device.rest(500);
    await device.do(({ notes }) => notes.type(EDITOR, 'I run a bakery.'));
    await device.rest(900);
    expect(device.asked).toEqual([]);
    expect(device.now.notes.stateOf(EDITOR)).toBe('typing');
    await device.rest(100);
    expect(device.asked).toEqual(['save editor I run a bakery.']);
    expect(device.now.notes.stateOf(EDITOR)).toBe('saved');
    expect(readUnsavedNotes()).toBeNull();

    const saved = device.now.entries[0]!;
    await device.do(({ notes }) => notes.type(saved, 'I run two bakeries.'));
    await device.do(({ choose }) => choose(saved));
    expect(device.asked.slice(1, 3)).toEqual(['save editor I run two bakeries.', 'choose t {"role":"editor"}']);
    // New words of what is on count from the next answer.
    const count = device.asked.length;
    await device.do(({ notes }) => notes.type(device.now.entries[0]!, 'I run three.'));
    await device.rest(1000);
    expect(device.asked.slice(count)).toEqual(['save editor I run three.', 'choose t {"role":"editor"}']);
  });

  it('keeps the two lines on the device while the Mac is away, also after the app was closed', async () => {
    const device = boot();
    await device.show();
    device.failWith(0);
    await device.do(({ notes }) => notes.type(EDITOR, 'I run a bakery.'));
    await device.rest(1000);
    expect(device.now.notes.stateOf(EDITOR)).toBe('offline');
    expect(readUnsavedNotes()).toContain('I run a bakery.');
    // The next try comes by itself.
    device.failWith(null);
    await device.rest(15_000);
    expect(device.now.notes.stateOf(EDITOR)).toBe('saved');
    expect(device.asked).toEqual(['save editor I run a bakery.']);
    device.failWith(0);
    await device.do(({ notes }) => notes.type(device.now.entries[0]!, 'I run two.'));
    await device.rest(1000);

    const later = boot({ live: false });
    await later.show();
    later.mac.entries = [{ ...EDITOR, note: 'I run a bakery.', updatedAt: 1 }];
    expect(later.now.notes.textOf(EDITOR)).toBe('I run two.');
    expect(later.now.notes.stateOf(EDITOR)).toBe('offline');
    await later.show({ live: true });
    expect(later.asked).toEqual(['save editor I run two.']);
    expect(readUnsavedNotes()).toBeNull();
    writeUnsavedNotes('{}');
    clearAllDrafts();
    expect(readUnsavedNotes()).toBeNull();
  });

  it('asks which lines stay when another device has written some too, and only then', async () => {
    const device = boot();
    await device.show();
    const elsewhere = (more: Partial<LibraryEntry>) => {
      device.mac.version += 1;
      device.mac.entries = [{ ...device.mac.entries[0]!, ...more }, ...device.mac.entries.slice(1)];
    };
    elsewhere({ updatedAt: 40 });
    await device.do(({ notes }) => notes.type(EDITOR, 'Mine.'));
    await device.rest(1000);
    expect(device.now.notes.stateOf(EDITOR)).toBe('saved');

    elsewhere({ updatedAt: 90, note: 'Theirs.' });
    await device.do(({ notes }) => notes.type(device.now.entries[0]!, 'Mine again.'));
    await device.rest(1000);
    expect(device.now.notes.stateOf(EDITOR)).toBe('asks');
    expect(device.now.entries[0]!.note).toBe('Theirs.');
    await device.do(({ notes }) => notes.decide(EDITOR, true));
    expect(device.mac.entries[0]!.note).toBe('Mine again.');

    elsewhere({ updatedAt: 200, note: 'Theirs again.' });
    await device.do(({ notes }) => notes.type(device.now.entries[0]!, 'Third.'));
    await device.rest(1000);
    await device.do(({ notes }) => notes.decide(EDITOR, false));
    expect(device.now.notes.textOf(device.now.entries[0]!)).toBe('Theirs again.');
  });

  it('brings back what was deleted or put back to the original', async () => {
    const device = boot();
    await device.show();
    await device.do(({ save }) => void save('role', 'editor', { item: item('role', 'editor', { text: 'Mine' }) }));
    await device.do(({ remove }) => void remove(device.now.entries[0]!));
    expect(device.now.entries[0]!.item.text).toBe('Words of editor');
    expect(device.toasts.at(-1)!.message).toBe('It is the original again.');
    await device.do(() => device.toasts.at(-1)!.act!());
    expect(device.now.entries[0]!.item.text).toBe('Mine');

    // Another device wrote something newer a moment ago, which was not seen here yet.
    const seen = device.now.entries[0]!;
    device.mac.entries = [{ ...seen, changed: true, item: { ...seen.item, text: 'Theirs' }, updatedAt: 77 }, ...device.mac.entries.slice(1)];
    await device.do(({ remove }) => void remove({ ...seen, changed: true }));
    await device.do(() => device.toasts.at(-1)!.act!());
    expect(device.now.entries[0]!.item.text).toBe('Theirs');

    await device.do(({ save }) => void save('role', 'own', { item: item('role', 'own') }));
    expect(device.now.entries.map((one) => one.item.id)).toContain('own');
    await device.do(({ remove }) => void remove(device.now.entries.find((one) => one.item.id === 'own')!));
    expect(device.now.entries.map((one) => one.item.id)).not.toContain('own');
    await device.do(() => device.toasts.at(-1)!.act!());
    expect(device.now.entries.map((one) => one.item.id)).toContain('own');
    device.failWith(0);
    await device.do(({ remove }) => void remove(device.now.entries.find((one) => one.item.id === 'own')!));
    expect(device.now.entries.map((one) => one.item.id)).toContain('own');
    expect(device.toasts.at(-1)!.message).toBe('Your Mac is needed for that, and it cannot be reached.');
  });
});

describe('words that change while they are on', () => {
  beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
  afterEach(() => {
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('count in the conversation too, whether they are new, the original again, or back after Undo', async () => {
    vi.useFakeTimers();
    const device = boot();
    device.shown.t = { role: { id: 'editor', name: 'Editor' }, skills: [] };
    await device.show();
    const chosen = () => device.asked.filter((what) => what.startsWith('choose')).length;
    await device.do(({ save }) => void save('role', 'editor', { item: item('role', 'editor', { text: 'Mine' }) }));
    expect(chosen()).toBe(1);
    await device.do(({ remove }) => void remove(device.now.entries[0]!));
    expect(chosen()).toBe(2);
    await device.do(() => device.toasts.at(-1)!.act!());
    expect(chosen()).toBe(3);
    await device.do(({ save }) => void save('skill', 'plan', { note: 'Not on here.' }));
    expect(chosen()).toBe(3);
  });
});

describe('the line above the message box', () => {
  const nothing = () => {};
  const line = (chosen: Partial<Chosen>, ready: ProviderId[] = ['claude', 'grok'], entries = [EDITOR, COMPLAINT, IDEAS]) =>
    renderToStaticMarkup(
      createElement(ChosenLine, {
        chosen: { role: null, skills: [], workflow: null, isNew: false, ...chosen },
        entries,
        ready,
        agents: ready,
        cast: chosen.workflow ? castWorkflow(chosen.workflow.item.steps!, ready) : null,
        has: () => true, onSwitchOn: nothing, onAbout: nothing, onKeep: nothing, onTakeOff: nothing,
      }),
    );
  const IDEAS = entry(item('workflow', 'ideas', { steps: [step('Collect', { agents: 2 }), step('Pick')], minAgents: 2 }));
  const GONE = 'This is not in your library any more.';

  it('says who does the steps, or only why it cannot begin', () => {
    expect(line({ workflow: IDEAS })).toContain('Collect: Claude and Grok');
    const alone = line({ workflow: IDEAS }, ['claude']);
    expect(alone).toContain('Ideas needs 2 agents. Only Claude can answer now.');
    expect(alone).not.toContain('it does every step');
    expect(line({ workflow: IDEAS }, [])).toContain('No agent is ready to answer.');
  });

  it('says which one was deleted elsewhere, and opens no page for it', () => {
    const skills = [{ id: 'gone', name: 'Table', staysOn: false }, { id: 'complaint', name: 'Complaint', staysOn: false }];
    const html = line({ skills });
    expect(html.split(GONE)).toHaveLength(2);
    expect(html.indexOf(GONE)).toBeLessThan(html.indexOf('Complaint'));
    expect(html).not.toContain('About Table');
    expect(html).not.toContain('Keep Table on');
    expect(html).toContain('Take Table off');
    expect(html).toContain('About Complaint');
    expect(line({ workflow: { ...IDEAS, item: { ...IDEAS.item, id: 'gone' } } })).toContain(GONE);
  });

  it('leaves alone what a conversation has a copy of', () => {
    const role = { id: 'gone', name: 'Planner' };
    expect(line({ role })).not.toContain(GONE);
    expect(line({ role })).not.toContain('About Planner');
    expect(line({ role, isNew: true })).toContain(GONE);
  });
});

describe('the sheet of the library', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // jsdom does not open dialogs.
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
  });
  afterEach(() => {
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    vi.unstubAllGlobals();
  });

  function openSheet(connections: ReactNode = null, entries = [entry(item('role', 'critic'))]) {
    const notes = { textOf: () => '', stateOf: () => null } as unknown as LibraryState['notes'];
    let library = { entries, notes } as LibraryState;
    const nothing = () => {};
    const place = document.createElement('div');
    const root = createRoot(place);
    roots.push(root);
    let sheet!: LibrarySheetState;
    const Sheet = () => {
      sheet = useLibrarySheet();
      return createElement(LibrarySheet, {
        sheet, library, connections, providers: [], usage: null, onUse: nothing, onPutInBox: nothing, onNewSchedule: nothing,
        onTeams: nothing, onToast: nothing,
      });
    };
    act(() => root.render(createElement(Sheet)));
    act(() => sheet.show());
    const tabs = () => [...place.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    return {
      place, tabs,
      title: () => place.querySelector('h2')!.textContent,
      act: (what: (sheet: LibrarySheetState) => void) => act(() => what(sheet)),
      panels: () => sheet.panels,
      show: (tab?: 'connections') => act(() => sheet.show(tab)),
      setEntries: (next: LibraryEntry[]) => {
        library = { ...library, entries: next };
        act(() => root.render(createElement(Sheet)));
      },
      type: (field: string, value: string) =>
        act(() => {
          const input = place.querySelector<HTMLInputElement>(field)!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }),
    };
  }

  it('does not go on hiding things once it is too short to be searched', () => {
    const many = Array.from({ length: SEARCH_FROM }, (_, i) => entry(item('role', `role ${i}`)));
    const { place, type, setEntries } = openSheet(null, many);
    const rows = () => place.querySelectorAll('.library-row').length;
    expect(rows()).toBe(SEARCH_FROM);
    type('input[type="search"]', 'role 23');
    expect(rows()).toBe(1);
    type('input[type="search"]', 'nowhere');
    expect(place.textContent).toContain('Nothing here has these words.');
    setEntries(many.slice(1));
    expect(place.querySelector('input[type="search"]')).toBeNull();
    expect(rows()).toBe(SEARCH_FROM - 1);
    expect(place.textContent).not.toContain('Nothing here has these words.');
  });

  it('goes back to the list by itself when another device deletes what is on screen', () => {
    const own = entry(item('role', 'own'), { from: 'own' });
    const critic = entry(item('role', 'critic'));
    const sheet = openSheet(null, [own, critic]);
    sheet.act(({ openAbout }) => openAbout('own'));
    expect(sheet.title()).toBe('Own');
    sheet.setEntries([critic]);
    expect(sheet.title()).toBe('Library');
    // One step back leads to the conversation, not to the list again.
    expect(sheet.panels().about!.open).toBe(false);
  });

  it('shows a sample only beside the words that it was made with', () => {
    const critic = item('role', 'critic', { sample: 'It does not work as it stands.' });
    const sheet = openSheet(null, [entry(critic)]);
    sheet.act(({ openAbout }) => openAbout('critic'));
    const shown = () => [sheet.place.textContent!.includes('It does not work'), sheet.place.textContent!.includes('Tried with Claude')];
    expect(shown()).toEqual([true, true]);
    sheet.setEntries([entry({ ...critic, text: 'Mine' }, { changed: true, original: critic })]);
    expect(shown()).toEqual([false, false]);
    sheet.setEntries([entry(critic, { from: 'own', source: { link: 'https://example.com', leftOut: [] } })]);
    expect(shown()).toEqual([true, false]);
  });

  it('asks for two lines when something is new, and shows the sentence of a copy', () => {
    const sheet = openSheet();
    const labels = () => [...sheet.place.querySelectorAll('label')].map((label) => label.textContent);
    const open = (one: LibraryItem, isNew: boolean) => sheet.act(({ edit }) => edit(openItem({ item: one, isNew })));
    open(emptyItem('role', 'x'), true);
    expect(labels()).toEqual(['Name', 'What should it do? Two lines are enough.', 'What does it ask you?']);
    for (const isNew of [true, false]) {
      open(item('role', 'critic'), isNew);
      expect(labels()).toEqual(['Name', 'In one sentence, for the list', 'What should it do?', 'What does it ask you?']);
    }
  });

  it('has no tabs while there is nothing about connections', () => {
    const { place, tabs } = openSheet(null);
    expect(tabs()).toEqual([]);
    expect(place.textContent).toContain('About critic.');
  });

  it('has tabs that lead to the connections and back', () => {
    const { place, tabs, show } = openSheet('What is connected');
    expect(tabs().map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ['Ready to go', 'true'],
      ['Connections', 'false'],
    ]);
    expect(place.textContent).not.toContain('What is connected');
    act(() => tabs()[1]!.click());
    expect(place.textContent).toContain('What is connected');
    expect(place.textContent).not.toContain('About critic.');
    act(() => tabs()[0]!.click());
    expect(place.textContent).toContain('About critic.');
    show('connections');
    expect(place.textContent).toContain('What is connected');
  });
});
