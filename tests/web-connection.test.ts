// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord, ThreadSSEEvent } from '../src/shared/types.js';
import {
  ApiClientError,
  ThreadEventStream,
  api,
  onAuthLost,
  type ConnectionState,
} from '../src/web/lib/api.js';
import { LiveText } from '../src/web/lib/live-text.js';

class FakeEventSource {
  static readonly OPEN = 1;
  static all: FakeEventSource[] = [];
  static get last(): FakeEventSource {
    return FakeEventSource.all.at(-1)!;
  }
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (e: MessageEvent) => void>();

  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (e: MessageEvent) => void) {
    this.listeners.set(type, listener);
  }
  close() {
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(event: Partial<ThreadSSEEvent>) {
    this.listeners.get(event.type!)!({ data: JSON.stringify(event) } as MessageEvent);
  }
}

type Answer = () => Promise<Response>;
const json = (body: unknown, status = 200): Answer => () =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  );
const noAnswer: Answer = () => Promise.reject(new TypeError('Failed to fetch'));

let answers: Record<string, Answer>;
let stream: ThreadEventStream | null;
let states: ConnectionState[];
let events: ThreadSSEEvent[];
let syncs: number;

function openStream(initialSeq = 10): FakeEventSource {
  stream = new ThreadEventStream({
    threadId: 'thread',
    initialSeq,
    onEvent: (e) => events.push(e),
    onSyncRequired: () => (syncs += 1),
    onStateChange: (s) => states.push(s),
  });
  return FakeEventSource.last;
}

/** Breaks the open connection. Resolves to how long it took until the next try. */
async function dropAndWait(): Promise<number> {
  const count = FakeEventSource.all.length;
  const from = Date.now();
  FakeEventSource.last.onerror!();
  while (FakeEventSource.all.length === count) await vi.advanceTimersByTimeAsync(100);
  return Date.now() - from;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.all = [];
  states = [];
  events = [];
  syncs = 0;
  stream = null;
  answers = {
    '/api/health': json({ status: 'ok' }),
    '/api/auth/status': json({ authenticated: true }),
  };
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init?: RequestInit) =>
      Promise.race([
        (answers[path] ?? noAnswer)(),
        new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      ])
    )
  );
});

afterEach(() => {
  stream?.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ThreadEventStream', () => {
  it('starts after the loaded conversation, skips what is known and goes on where it stopped', async () => {
    const first = openStream(10);
    expect(first.url).toContain('afterSeq=10');
    first.open();
    first.send({ type: 'run.started', seq: 10, payload: {} });
    first.send({ type: 'run.started', seq: 12, payload: {} });
    first.send({ type: 'run.started', seq: 11, payload: {} });
    expect(events.map((e) => e.seq)).toEqual([12]);

    first.onerror!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.last.url).toContain('afterSeq=12');
    // Nothing of the closed one counts any more.
    first.send({ type: 'run.started', seq: 13, payload: {} });
    expect(events).toHaveLength(1);
  });

  it('brings news of what is remembered', () => {
    const source = openStream();
    source.open();
    source.send({ type: 'memory.updated', seq: 11, payload: {} });
    expect(events.map((e) => e.type)).toEqual(['memory.updated']);
  });

  it('brings news of workflows and of scheduled tasks', () => {
    const source = openStream();
    source.open();
    source.send({ type: 'workflow.updated', seq: 11, payload: { id: 'w', state: 'working' } });
    source.send({ type: 'schedule.updated', seq: 12, payload: { id: 's' } });
    expect(events.map((e) => e.type)).toEqual(['workflow.updated', 'schedule.updated']);
  });

  describe('without a network', () => {
    const network = (isThere: boolean) => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(isThere);
      window.dispatchEvent(new Event(isThere ? 'online' : 'offline'));
      return vi.advanceTimersByTimeAsync(0);
    };
    afterEach(() => vi.restoreAllMocks());

    it('goes on where the app runs on the same computer', async () => {
      const source = openStream();
      source.open();
      await network(false);
      expect(source.readyState).toBe(FakeEventSource.OPEN);
      expect(states).toEqual(['connected']);
      stream!.close();

      states = [];
      const count = FakeEventSource.all.length;
      openStream();
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeEventSource.all).toHaveLength(count + 1);
      FakeEventSource.last.open();
      expect(states).toEqual(['connected']);
    });

    it('is offline where the Mac cannot be reached, until it can', async () => {
      const source = openStream();
      source.open();
      answers['/api/health'] = noAnswer;
      await network(false);
      expect(source.readyState).toBe(2);
      expect(states.at(-1)).toBe('offline');
      const count = FakeEventSource.all.length;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(FakeEventSource.all).toHaveLength(count);
      expect(states.at(-1)).toBe('offline');

      // Some browsers do not say that there is a network again.
      answers['/api/health'] = json({ status: 'ok' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeEventSource.all).toHaveLength(count + 1);
      FakeEventSource.last.open();
      expect(states.at(-1)).toBe('connected');
    });

    it('does not say offline any more when the network is back before the Mac was asked', async () => {
      openStream().open();
      let answer: (response: Response) => void = () => {};
      answers['/api/health'] = () => new Promise((resolve) => { answer = resolve; });
      await network(false);
      await network(true);
      answer(new Response(null, { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(states).not.toContain('offline');
    });
  });

  it('asks for the conversation again when the server says that events are missing', () => {
    const source = openStream();
    source.open();
    source.send({ type: 'sync_required', payload: {} });
    expect(syncs).toBe(1);
    expect(events).toEqual([]);
  });

  it('gives up on a request that stays open without an answer', async () => {
    answers['/api/health'] = () => new Promise(() => {});
    const stuck = openStream();
    await vi.advanceTimersByTimeAsync(8000);
    expect(stuck.readyState).toBe(2);
    await vi.advanceTimersByTimeAsync(4500);
    expect(states.at(-1)).toBe('unreachable');
  });

  it('waits longer for the stream when the Mac does answer other requests', async () => {
    openStream();
    await vi.advanceTimersByTimeAsync(9_500);
    const second = FakeEventSource.last;
    expect(FakeEventSource.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    second.open();
    expect(states).toEqual(['connected']);
  });

  it('says that the Mac cannot be reached until it can, not something new with every try', async () => {
    answers['/api/health'] = noAnswer;
    openStream();
    for (let i = 0; i < 4; i++) await dropAndWait();
    expect(states).toEqual(['unreachable']);
    FakeEventSource.last.open();
    expect(states).toEqual(['unreachable', 'connected']);
  });

  it('has the conversation loaded again, and stops trying, when it is not there any more', async () => {
    answers['/api/threads/thread'] = json(null, 404);
    openStream().onerror!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncs).toBe(1);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it('waits longer between tries while the Mac does not answer', async () => {
    answers['/api/health'] = noAnswer;
    openStream();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) waits.push(await dropAndWait());
    expect(waits[0]).toBeLessThanOrEqual(1100);
    expect(waits[2]).toBeGreaterThan(waits[1]!);
    expect(Math.max(...waits)).toBeLessThanOrEqual(12_100);
  });

  it('opens a new stream when the open one has gone silent', async () => {
    openStream().open();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(FakeEventSource.all.length).toBeGreaterThan(1);
  });

  it('stops and reports it when the Mac signed this device out', async () => {
    const lost = vi.fn();
    const stop = onAuthLost(lost);
    answers['/api/auth/status'] = json({ authenticated: false });
    openStream().open();
    FakeEventSource.last.onerror!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.all).toHaveLength(1);
    stop();
  });
});

describe('Requests', () => {
  it('end when the Mac does not answer', async () => {
    answers['/api/threads'] = () => new Promise(() => {});
    const failed = api.listThreads().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await failed).toMatchObject({ code: 'NETWORK_ERROR', status: 0 });
  });

  it('give the Mac time to delete a very long conversation', async () => {
    answers['/api/threads/long'] = () =>
      new Promise((resolve) => setTimeout(() => void json({ ok: true })().then(resolve), 50_000));
    const deleted = api.deleteThread('long').catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await deleted).toEqual({ ok: true });
  });

  it('treat an error page from in between like a Mac that does not answer', async () => {
    answers['/api/threads'] = () => Promise.resolve(new Response('Bad Gateway', { status: 502 }));
    await expect(api.listThreads()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('report a lost sign-in, but not a wrong PIN', async () => {
    const lost = vi.fn();
    const stop = onAuthLost(lost);
    const refused = json({ error: { code: 'AUTH_UNPAIRED', message: 'No.' } }, 401);
    answers['/api/auth/pair'] = refused;
    answers['/api/threads'] = refused;
    await expect(api.pairWithPin('000000')).rejects.toBeInstanceOf(ApiClientError);
    expect(lost).not.toHaveBeenCalled();
    await expect(api.listThreads()).rejects.toBeInstanceOf(ApiClientError);
    expect(lost).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('LiveText', () => {
  const piece = (messageId: string, text: string, seq: number, type = 'message.delta') =>
    ({ type, seq, payload: { messageId, text } }) as unknown as ThreadSSEEvent;

  function collect() {
    const seen: { messages: MessageRecord[]; seq: number }[] = [];
    let messages = ['a', 'b', 'done'].map(
      (id) =>
        ({ id, content: '', thinking: '', status: id === 'done' ? 'completed' : 'streaming' }) as MessageRecord
    );
    const live = new LiveText((grow, seq) => {
      messages = grow(messages);
      seen.push({ messages, seq });
    });
    return { live, seen };
  }

  it('shows many pieces at once, in order', async () => {
    const { live, seen } = collect();
    for (let i = 0; i < 20; i++) expect(live.add(piece(i % 2 ? 'b' : 'a', `${i} `, i + 1))).toBe(true);
    live.add(piece('a', 'hm', 21, 'message.thinking'));
    live.add(piece('done', 'late', 22));
    await vi.advanceTimersByTimeAsync(150);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.seq).toBe(22);
    const [a, b, done] = seen[0]!.messages;
    expect(a!.content).toBe('0 2 4 6 8 10 12 14 16 18 ');
    expect(a!.thinking).toBe('hm');
    expect(b!.content).toBe('1 3 5 7 9 11 13 15 17 19 ');
    expect(done!.content).toBe('');
  });

  it('shows waiting text at once when something else happens', async () => {
    const { live, seen } = collect();
    live.add(piece('a', 'Hello', 1));
    expect(live.add({ type: 'message.done', seq: 2, payload: {} } as unknown as ThreadSSEEvent)).toBe(false);
    live.flush();
    live.flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.messages[0]!.content).toBe('Hello');
  });
});
