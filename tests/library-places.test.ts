// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibraryEntry } from '../src/shared/library.js';
import type { RunExtras } from '../src/shared/run-extras.js';
import type { ScheduledTask, ScheduleView } from '../src/shared/schedules.js';
import type { MessageRecord, RunRecord } from '../src/shared/types.js';
import { Composer } from '../src/web/components/Composer.js';
import { Feed } from '../src/web/components/Feed.js';
import { ThreadDrawer } from '../src/web/components/ThreadDrawer.js';
import { api, ApiClientError } from '../src/web/lib/api.js';
import { libraryApi } from '../src/web/lib/api-library.js';
import { schedulesApi } from '../src/web/lib/api-schedules.js';
import { workflowsApi } from '../src/web/lib/api-workflows.js';
import { extrasOf, NO_EXTRAS } from '../src/web/lib/conversation-extras.js';
import { groupThreadTurns, turnKeyOf } from '../src/web/lib/format.js';

/** Where the library, workflows and scheduled tasks stand in the app, and that nobody sees them before they are there. */

const run = (id: string, startedAt: number, extras?: Partial<RunExtras>): RunRecord =>
  ({
    id,
    threadId: 't',
    mode: 'parallel',
    status: 'completed',
    quality: 'fast',
    selectedAgents: ['claude'],
    triggerMsgId: null,
    startedAt,
    finishedAt: startedAt + 1,
    configSnapshot: extras ? { extras } : {},
  }) as unknown as RunRecord;

const part = (id: string, startedAt: number, workflow: string, number: number): RunRecord =>
  run(id, startedAt, { partOf: { workflow, part: number, of: 3, title: 'Two readers' } });

const message = (id: string, runId: string, createdAt: number, kind: 'prompt' | 'reply' | 'interjection' = 'reply'): MessageRecord =>
  ({
    id,
    threadId: 't',
    runId,
    role: kind === 'reply' ? 'assistant' : 'user',
    kind,
    agentId: kind === 'reply' ? 'claude' : null,
    status: 'completed',
    content: `text of ${id}`,
    thinking: '',
    citations: [],
    activity: [],
    stepRoleLabel: null,
    parsedVerdictJson: null,
    createdAt,
  }) as unknown as MessageRecord;

describe('the parts of a workflow', () => {
  const runs = [part('p2', 40, 'w', 2), run('later', 60), part('p1', 10, 'w', 1), run('between', 30), part('p3', 80, 'w', 3)];
  const messages = [
    message('ask', 'p1', 10, 'prompt'),
    message('first', 'p1', 11),
    message('question', 'between', 30, 'prompt'),
    message('second', 'p2', 41),
    message('note', 'p2', 42, 'interjection'),
    message('third', 'p3', 81),
  ];

  it('are one turn, which stays where the first part is', () => {
    const turns = groupThreadTurns(runs, [], messages);
    expect(turns.map(({ key }) => key)).toEqual(['workflow-w', 'between', 'later']);
    const [turn] = turns;
    expect(turn!.workflow).toMatchObject({ id: 'w', runs: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] });
    expect(turn!.run?.id).toBe('p3');
    expect(turn!.promptMessage?.id).toBe('ask');
    expect(turn!.messages.map(({ id }) => id)).toEqual(['first', 'second', 'third']);
    expect(turn!.interjections.map(({ id }) => id)).toEqual(['note']);
  });

  it('do not mix with those of another one, and nothing else changes', () => {
    const two = groupThreadTurns([part('a1', 1, 'a', 1), part('b1', 2, 'b', 1), part('a2', 3, 'a', 2)], [], []);
    expect(two.map(({ key, workflow }) => [key, workflow?.runs.length])).toEqual([['workflow-a', 2], ['workflow-b', 1]]);
    const [plain] = groupThreadTurns([run('one', 1)], [], []);
    expect(plain).toEqual({ key: 'one', run: run('one', 1), promptMessage: null, interjections: [], rounds: [], messages: [], createdAt: 1 });
  });

  it('tell in which turn their changes to files are shown', () => {
    expect(turnKeyOf(part('p2', 1, 'w', 2))).toBe('workflow-w');
    expect(turnKeyOf(run('one', 1))).toBe('one');
  });
});

const entry: LibraryEntry = {
  item: {
    kind: 'role', id: 'editor', title: 'Editor', card: 'Improves your text.', description: '', ask: 'Paste your text…',
    example: '', sample: '', needs: [], helps: [], prefer: [], text: 'Improve it.',
  },
  from: 'app',
  changed: false,
  newerOriginal: false,
  note: '',
  lastUsedAt: null,
  updatedAt: null,
};
const nothing = () => {};

function draw(element: ReactNode): string {
  const place = document.createElement('div');
  const root = createRoot(place);
  act(() => root.render(element));
  const html = place.innerHTML;
  act(() => root.unmount());
  return html;
}

const feed = (props: Partial<ComponentProps<typeof Feed>>) =>
  draw(
    createElement(Feed, {
      load: 'ready',
      runs: [],
      rounds: [],
      messages: [],
      pictures: [],
      workItems: [],
      providers: [],
      entries: [],
      news: [],
      workflows: [],
      task: null,
      ...props,
    } as unknown as ComponentProps<typeof Feed>),
  );

describe('the screens', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('begin a conversation as always while there is nothing in the library', () => {
    const empty = feed({});
    expect(empty).toContain('empty-state-logo');
    expect(empty).toContain('Auto picks the best agent for your question');
    expect(empty.match(/class="preset-card"/g)).toHaveLength(4);
  });

  it('begin with what is ready to go as soon as there is something, and with news when there is some', () => {
    const ready = feed({ entries: [entry] });
    expect(ready).toContain('Type below, or start with something that is ready to go.');
    expect(ready).not.toContain('preset-card');
    expect(ready).toContain('empty-state-logo');
    const news = feed({ news: [{ taskId: 's', title: 'Briefing', threadId: 't', dueAt: 1, state: 'ready', why: null, times: 1, finishedAt: 1, at: '06:50', zone: 'Europe/London' }] });
    expect(news).not.toContain('empty-state-logo');
  });

  it('say what comes into the conversation of a task before anything has come', () => {
    const waiting = feed({ entries: [entry], task: { id: 's', task: { title: 'Briefing' }, history: [] } as unknown as ScheduleView });
    expect(waiting).toContain('The results of “Briefing” come here.');
    expect(waiting).not.toContain('Just ask');
  });

  it('name the role of an answer, and nothing where there is none', () => {
    const answered = (extras?: Partial<RunExtras>) =>
      feed({ runs: [run('one', 1, extras)], messages: [message('answer', 'one', 2)] });
    expect(answered()).toMatch(/agent-name-tag">Claude<\/span>/);
    expect(answered({ texts: [{ kind: 'role', id: 'editor', name: 'Editor', short: '', text: 'x' }] })).toMatch(
      /agent-name-tag">Claude as Editor<\/span>/,
    );
    expect(answered({ texts: [{ kind: 'skill', id: 'brief', name: 'Brief', short: '', text: 'x' }] })).toMatch(/agent-name-tag">Claude<\/span>/);
  });

  it('have a way into the library only when they are given one', () => {
    const shown = <P,>(view: (props: P) => ReactNode, props: object) => renderToStaticMarkup(createElement(view as never, props));
    const list = { open: true, threads: [], activeThreadId: null, saved: null, profiles: [], providers: [], online: true, isDeleted: () => false };
    expect(shown(ThreadDrawer, list)).not.toContain('Library');
    expect(shown(ThreadDrawer, { ...list, onOpenLibrary: nothing })).toContain('>Library</button>');
  });

  it('name who can be asked in an empty list, and where to begin when nobody can', () => {
    const list = (providers: object[]) =>
      renderToStaticMarkup(createElement(ThreadDrawer as never, { open: true, threads: [], activeThreadId: null, saved: null, profiles: [], providers, online: true, isDeleted: () => false }));
    const missing = { provider: 'claude', enabled: true, ready: false, authStatus: 'missing', circuitState: 'closed', capabilities: {} };
    expect(list([{ ...missing, ready: true, authStatus: 'ok' }])).toContain('Start one to ask Claude.');
    expect(list([missing])).toContain('Set up an AI first. “Your AIs” below says how.');
  });

  it('ask in the message box what the chosen thing asks', () => {
    const box = (question?: string) =>
      draw(
        createElement(Composer, {
          threadId: null, draft: '', putBack: null, intent: 'auto', question, quality: 'fast', selectedAgents: [], providers: [],
          activeRun: null, sending: false,
        } as unknown as ComponentProps<typeof Composer>),
      );
    expect(box('Which message do you want to answer?')).toContain('placeholder="Which message do you want to answer?"');
    expect(box()).toContain('placeholder="Ask anything');
  });
});

describe('what the devices ask the Mac', () => {
  const asked: Array<{ method: string; url: string; body: unknown }> = [];
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      asked.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    });
  afterEach(() => {
    asked.length = 0;
    vi.unstubAllGlobals();
  });

  it('uses the addresses and the words of the server', async () => {
    answer(200, { entries: [entry], version: 'v', entry, library: NO_EXTRAS.library, workflow: { id: 'w' }, task: { id: 's' } });
    expect((await libraryApi.list())?.entries).toEqual([entry]);
    expect(await libraryApi.save('role', 'my own', { note: 'British spelling.', basedOn: 3 })).toEqual(entry);
    await libraryApi.remove('skill', 'brief');
    expect(await libraryApi.choose('t', { role: null })).toEqual(NO_EXTRAS.library);
    await api.getExtras('t');
    const begin = { id: 'w', workflowId: 'two-readers', question: 'Is this fair?', agents: ['claude' as const] };
    expect(await workflowsApi.begin('t', begin)).toEqual({ id: 'w' });
    await workflowsApi.act('w', { do: 'from', part: 2, agent: 'grok' });
    const task = { title: 'Briefing' } as ScheduledTask;
    expect(await schedulesApi.save('s', { task, on: true })).toEqual({ id: 's' });
    await schedulesApi.doNow('s', { id: 'tap', dueAt: 5, anyway: true });
    await schedulesApi.wish('s', { add: 'No football.' });
    await schedulesApi.seen('s');
    await schedulesApi.pauseAll();
    await schedulesApi.goOnWithAll();
    await schedulesApi.remove('s');
    await schedulesApi.overview();
    expect(asked.map(({ method, url, body }) => [`${method} ${url}`, body])).toEqual([
      ['GET /api/library', undefined],
      ['PUT /api/library/role/my%20own', { note: 'British spelling.', basedOn: 3 }],
      ['DELETE /api/library/skill/brief', undefined],
      ['PATCH /api/threads/t', { role: null }],
      ['GET /api/threads/t/extras', undefined],
      ['POST /api/threads/t/workflows', begin],
      ['POST /api/workflows/w', { do: 'from', part: 2, agent: 'grok' }],
      ['PUT /api/schedules/s', { task, on: true }],
      ['POST /api/schedules/s/now', { id: 'tap', dueAt: 5, anyway: true }],
      ['POST /api/schedules/s/wishes', { add: 'No football.' }],
      ['POST /api/schedules/s/seen', {}],
      ['POST /api/schedules/pause', {}],
      ['POST /api/schedules/go-on', {}],
      ['DELETE /api/schedules/s', {}],
      ['GET /api/schedules', undefined],
    ]);
  });

  it('knows what is wrong with something from the library, and does not take it for a lost conversation', async () => {
    answer(404, { error: { code: 'NOT_FOUND', message: 'It is not there any more.', problem: 'gone' } });
    const refused = await libraryApi.choose('t', { role: 'editor' }).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiClientError);
    expect(refused).toMatchObject({ status: 404, problem: 'gone', message: 'It is not there any more.' });
  });

  it('reads the answer of an older Mac', () => {
    expect(extrasOf({})).toEqual(NO_EXTRAS);
    expect(extrasOf(undefined)).toEqual(NO_EXTRAS);
  });
});
