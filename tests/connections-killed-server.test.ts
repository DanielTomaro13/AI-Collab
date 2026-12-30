import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStore } from '../src/server/connections/store.js';
import { Widen } from '../src/server/connections/store-widen.js';
import type { CallRow } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';
import type { CallReason, CallState } from '../src/shared/connections.js';
import { RAW } from './connected-engine.js';
import { connect } from './connections-harness.js';
import type { ConnectionsServerTask } from './connections-server-child.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { notebook, startStandInService, type StandInService } from './stand-in-service.js';

/** The real server is killed in every state of a step, and starts again on what it left. */

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  await closeAll();
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Moment = NonNullable<ConnectionsServerTask['diesWhen']> | 'waiting' | 'sent';
const CHANGE = '[[tool notes_create_page {"title":"Plan"}]]';
const LOOK = '[[tool notes_search {"query":"offsite"}]]';

/** A service that holds its answer until the end when a server is to be killed while it waits for it. */
async function openService(moment: Moment): Promise<StandInService> {
  const held = new Promise<string>(() => {});
  const service = await startStandInService({
    tools: notebook().map((tool) => (moment === 'sent' ? { ...tool, answer: () => held } : tool)),
  });
  cleanups.push(() => service.close());
  return service;
}

async function serve(task: ConnectionsServerTask): Promise<{ child: ChildProcess; ended: Promise<unknown[]>; url: string }> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--disable-warning=ExperimentalWarning', 'tests/connections-server-child.ts', JSON.stringify(task)],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  cleanups.push(() => child.kill('SIGKILL'));
  const ended = once(child, 'exit');
  const { value: url } = (await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next()) as { value: string };
  return { child, ended, url };
}

/** Lets an agent do this until the server is killed at that moment. Returns the data that is left. */
async function killedAt(moment: Moment, content: string, service: StandInService) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-killed-connections-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const db = new DbClient(path.join(root, 'app/data/ai-collab.db'));
  const [store, widen] = [new ConnectionStore(db), new Widen(db)];
  const { id } = connect(db, { tools: RAW, url: service.url, atHome: true, rules: { search: 'free', create_page: 'ask' } });
  const { child, ended, url } = await serve({ root, diesWhen: moment === 'waiting' || moment === 'sent' ? null : moment });
  const post = <T>(route: string, body: object): Promise<T | null> =>
    fetch(`${url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(
      (res) => res.json() as T,
      () => null,
    );
  const thread = (await post<{ thread: { id: string } }>('/api/threads', {}))!.thread.id;
  widen.switchOn(thread, id);
  void post(`/api/threads/${thread}/runs`, { content, mode: 'parallel', routing: 'manual', selectedAgents: ['claude'] });
  if (content === CHANGE) {
    const question = await vi.waitFor(() => {
      const call = store.callsOf(thread).find(({ state }) => state === 'waiting');
      expect(call).toBeDefined();
      return call!;
    }, 10_000);
    if (moment === 'waiting') child.kill('SIGKILL');
    else expect(widen.allow(question.id, question.digest, 'once', 'This Mac')).toBe('taken');
  }
  if (moment === 'sent') {
    await vi.waitFor(() => expect(service.calls).toHaveLength(1), 10_000);
    child.kill('SIGKILL');
  }
  expect((await ended)[1]).toBe('SIGKILL');
  db.close();
  return { root, thread };
}

describe.each<{ moment: Moment; content: string; left: CallState; end: [CallState, CallReason | null]; wentOut: number }>([
  { moment: 'waiting', content: CHANGE, left: 'waiting', end: ['stopped', 'restarted'], wentOut: 0 },
  { moment: 'allowed', content: CHANGE, left: 'allowed', end: ['stopped', 'restarted'], wentOut: 0 },
  // Nobody can know whether a change was made, so it counts as if it was.
  { moment: 'begun', content: CHANGE, left: 'running', end: ['unknown', 'lost'], wentOut: 0 },
  { moment: 'sent', content: CHANGE, left: 'running', end: ['unknown', 'lost'], wentOut: 1 },
  { moment: 'answered', content: CHANGE, left: 'running', end: ['unknown', 'lost'], wentOut: 1 },
  { moment: 'noted', content: CHANGE, left: 'done', end: ['done', null], wentOut: 1 },
  { moment: 'allowed', content: LOOK, left: 'allowed', end: ['stopped', 'restarted'], wentOut: 0 },
  { moment: 'sent', content: LOOK, left: 'running', end: ['failed', 'lost'], wentOut: 1 },
])('a server that is killed when a step is $moment ($left): $content', ({ moment, content, left, end, wentOut }) => {
  it('sends nothing by itself at the next start, and a change needs a new yes', async () => {
    const service = await openService(moment);
    const { root, thread } = await killedAt(moment, content, service);
    const stateOf = ({ state, reason }: CallRow) => [state, reason];
    const db = new DbClient(path.join(root, 'app/data/ai-collab.db'));
    const [before] = new ConnectionStore(db).callsOf(thread);
    db.close();
    expect(before!.state).toBe(left);
    expect(service.calls).toHaveLength(wentOut);

    const t = await bootEngine({ root });
    const [store, widen] = [new ConnectionStore(t.server.db), new Widen(t.server.db)];
    expect(store.callsOf(thread).map(stateOf)).toEqual([end]);
    expect(widen.allow(before!.id, before!.digest, 'once', 'This Mac')).not.toBe('taken');
    expect(store.callsOf(thread).map(stateOf)).toEqual([end]);

    const run = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: `Once more ${content === LOOK ? CHANGE : content}` });
    const question = await t.waitFor(() => store.callsOf(thread).find(({ state }) => state === 'waiting'), 'the question');
    const mayBeDone = content === CHANGE && ['unknown', 'done'].includes(end[0]);
    expect(question.askedBecause).toBe(mayBeDone ? 'again' : 'rule');
    expect(service.calls).toHaveLength(wentOut);
    await t.api(`/api/tool-calls/${question.id}/answer`, 'POST', { answer: 'no' });
    await t.finish(run.id);
    expect(service.calls).toHaveLength(wentOut);
  }, 60_000);
});
