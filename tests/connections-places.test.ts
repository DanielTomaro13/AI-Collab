// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallView } from '../src/shared/connections.js';
import type { RunRecord } from '../src/shared/types.js';
import { AccessSheet } from '../src/web/components/AccessSheet.js';
import { Feed } from '../src/web/components/Feed.js';
import { connectionsApi } from '../src/web/lib/api-connections.js';
import { NEW_CONVERSATION } from '../src/web/lib/access.js';
import { api, ApiClientError } from '../src/web/lib/api.js';

/** Where the connections stand in the app, and that nobody sees or asks for them before they are there. */

const drawn = vi.hoisted(() => [] as { calls: { id: string }[]; online: boolean }[]);
vi.mock('../src/web/components/connections/QuestionCard.js', () => ({
  QuestionCard: (props: (typeof drawn)[number]) => (drawn.push(props), null),
}));

function draw(element: ReactNode): string {
  const place = document.createElement('div');
  const root = createRoot(place);
  act(() => root.render(element));
  const html = place.innerHTML;
  act(() => root.unmount());
  return html;
}

const run = (id: string, startedAt: number): RunRecord =>
  ({
    id, threadId: 't', mode: 'parallel', status: 'completed', quality: 'fast', selectedAgents: ['claude'],
    triggerMsgId: null, startedAt, finishedAt: startedAt + 1, configSnapshot: {},
  }) as unknown as RunRecord;

describe('the screens', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    drawn.length = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  const feed = (toolCalls?: Partial<ToolCallView>[]) =>
    draw(
      createElement(Feed, {
        load: 'ready', runs: [run('one', 1), run('two', 2)], rounds: [], messages: [], pictures: [], workItems: [], providers: [],
        entries: [], news: [], workflows: [], task: null, toolCalls, changesOnline: true,
      } as unknown as ComponentProps<typeof Feed>),
    );

  it('show the steps of an answer under it, and nothing where there are none', () => {
    feed();
    feed([]);
    expect(drawn).toEqual([]);
    feed([{ id: 'a', runId: 'one' }, { id: 'b', runId: 'two' }, { id: 'c', runId: 'one' }]);
    expect(drawn.map(({ calls, online }) => [calls.map(({ id }) => id), online])).toEqual([[['a', 'c'], true], [['b'], true]]);
  });

  it('have the switches for services below the folder, when they are given some', () => {
    const sheet = (connections?: ReactNode) =>
      renderToStaticMarkup(
        createElement(AccessSheet, {
          open: true, choices: { ...NEW_CONVERSATION }, overview: null, loadFailed: false, agents: [], autoPicks: true, canWrite: true,
          hasChatGpt: false, answering: false, connections,
        } as unknown as ComponentProps<typeof AccessSheet>),
      );
    expect(sheet(createElement('p', null, 'SWITCHES'))).toBe(sheet().replace('</fieldset>', '</fieldset><p>SWITCHES</p>'));
  });

  it('say that switching one off counts at once, also for the answer that is being written', () => {
    const sheet = (connections: unknown[], answering = true) =>
      renderToStaticMarkup(
        createElement(AccessSheet, {
          open: true, choices: { ...NEW_CONVERSATION }, overview: null, loadFailed: false, agents: [], autoPicks: true, canWrite: true,
          hasChatGpt: false, answering, services: { on: [], overview: { connections } },
        } as unknown as ComponentProps<typeof AccessSheet>),
      );
    expect(sheet([{ id: 'c' }])).toContain('Lower limits under Your AIs count at once. So does switching a connection off.');
    expect(sheet([{ id: 'c' }], false)).not.toContain('switching a connection off');
    expect(sheet([])).not.toContain('switching a connection off');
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
  const proof = { clientData: 'a', authData: 'b', signature: 'c' };

  it('uses the addresses of the server', async () => {
    answer(200, { connections: [], connection: { id: 'c' }, calls: [], call: { id: 'x' }, result: 'taken', thread: { id: 't' } });
    await connectionsApi.overview();
    await connectionsApi.overview('new');
    expect(await connectionsApi.lower('c', { isOn: false })).toEqual({ id: 'c' });
    expect(await connectionsApi.switchOn(null, 'c', proof)).toBe('taken');
    await connectionsApi.switchOff('t', 'c');
    expect(await connectionsApi.calls('t')).toEqual([]);
    expect(await connectionsApi.call('x')).toEqual({ id: 'x' });
    expect(await connectionsApi.answer('x', { answer: 'no', why: 'Not now' })).toBe('taken');
    await connectionsApi.setYesKey({ code: '123456', credentialId: 'i', spki: 's', alg: -7 });
    await api.createThread({ connections: ['c'] });
    expect(asked.map(({ method, url, body }) => [`${method} ${url}`, body])).toEqual([
      ['GET /api/connections', undefined],
      ['GET /api/connections?thread=new', undefined],
      ['PATCH /api/connections/c', { isOn: false }],
      ['POST /api/connections/use', { thread: null, connection: 'c', proof }],
      ['DELETE /api/threads/t/connections/c', undefined],
      ['GET /api/threads/t/tool-calls', undefined],
      ['GET /api/tool-calls/x', undefined],
      ['POST /api/tool-calls/x/answer', { answer: 'no', why: 'Not now' }],
      ['POST /api/yes-key', { code: '123456', credentialId: 'i', spki: 's', alg: -7 }],
      ['POST /api/threads', { connections: ['c'] }],
    ]);
  });

  it('knows what became of an answer that came too late, and does not hide any other problem', async () => {
    const yes = () => connectionsApi.answer('x', { answer: 'once', digest: 'd', proof });
    answer(409, { result: 'already' });
    expect(await yes()).toBe('already');
    answer(403, { result: 'no_key' });
    expect(await yes()).toBe('no_key');
    answer(409, { error: { code: 'VALIDATION_ERROR', message: 'That would be 72 tools.', problem: 'too_many_tools' } });
    const refused = await yes().catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiClientError);
    expect(refused).toMatchObject({ problem: 'too_many_tools', message: 'That would be 72 tools.' });
  });
});
