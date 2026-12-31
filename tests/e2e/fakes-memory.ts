import type { Page, Route } from '@playwright/test';
import { DbClient } from '../../src/server/db/client.js';
import { Repository } from '../../src/server/db/repo.js';
import { formatMemory } from '../../src/server/memory/file.js';
import { MemoryStore } from '../../src/server/memory/store.js';
import { AppError } from '../../src/shared/errors.js';
import type { GoesAlong, MemoryLine, MemoryView } from '../../src/shared/memory.js';
import type { ProviderId } from '../../src/shared/types.js';
import { emit, type FakeConversation } from './fakes.js';

const DAY = 24 * 60 * 60_000;

/**
 * The part of the server that remembers, for a conversation that the server does not know. It keeps things the way the
 * real one does and says no in the same words, but in a memory of its own.
 */
export class FakeMemory {
  /** Changes something as another device would. The page hears of it with `tell`. */
  readonly store: MemoryStore;
  /** What the page asked for, oldest first, such as `PUT /api/memory/suggests`. Looking at the memory is not in it. */
  readonly sent: { what: string; body: unknown }[] = [];
  /** How often the page looked at the memory. */
  looked = 0;
  /** While this is true nothing answers, as when the Mac sleeps. */
  isAway = false;
  /** What goes along with the next question of each AI. */
  goesAlong: (agent: ProviderId, threadId: string | null) => GoesAlong = (agent) => ({
    parts: [{ title: 'Remembered', text: this.store.lines().filter((one) => one.agent === null || one.agent === agent).map(({ text }) => `- ${text}`).join('\n') }]
      .filter(({ text }) => text !== ''),
    leftOut: 0,
  });

  private readonly repo = new Repository(new DbClient(':memory:'));
  /** What was done long ago is written down on that day. */
  private daysAgo = 0;
  private made = 0;

  /** With a conversation, lines can come from its messages, and suggestions from its questions. */
  constructor(private readonly conversation?: Pick<FakeConversation, 'thread' | 'runs' | 'messages'>) {
    this.store = new MemoryStore(this.repo.db, () => Date.now() - this.daysAgo * DAY);
    if (!conversation) return;
    const { thread, runs, messages } = conversation;
    this.repo.createThread({ id: thread.id, title: thread.title });
    for (const { id, mode, quality, selectedAgents } of runs) {
      this.repo.createRun({ id, threadId: thread.id, mode, quality, selectedAgents, status: 'completed' });
    }
    for (const { id, runId, role, kind, content } of messages) {
      this.repo.createMessage({ id, threadId: thread.id, runId, role, kind, content });
    }
  }

  get view(): MemoryView {
    return this.store.view();
  }

  private onDay<T>(daysAgo: number, work: () => T): T {
    this.daysAgo = daysAgo;
    try {
      return work();
    } finally {
      this.daysAgo = 0;
    }
  }

  /** Something that is remembered already. `messageId`: it was taken from this message of the conversation. */
  remember(text: string, more: { agent?: ProviderId; daysAgo?: number; messageId?: string } = {}): MemoryLine {
    const id = `line-${String((this.made += 1)).padStart(4, '0')}`;
    const from = more.messageId ? { from: { threadId: this.conversation!.thread.id, messageId: more.messageId } } : {};
    return this.onDay(more.daysAgo ?? 0, () => {
      const { line } = this.store.save(id, { text, agent: more.agent ?? null, basedOn: null, ...from });
      return line;
    });
  }

  /** A sentence that waits for a yes or a no, below the answers to a question. Three can come on one day, five can wait. */
  suggest(text: string, more: { agent?: ProviderId; daysAgo?: number; runId?: string } = {}): string {
    const run = this.conversation!.runs.find(({ id }) => id === (more.runId ?? this.conversation!.runs[0]!.id))!;
    const question = this.conversation!.messages.find(({ runId, role }) => runId === run.id && role === 'user')!;
    this.store.setSuggests(true);
    const isNew = this.onDay(more.daysAgo ?? 0, () =>
      this.store.addSuggestion({ runId: run.id, threadId: run.threadId, messageId: question.id, agent: more.agent ?? null, text }),
    );
    if (!isNew) throw new Error(`This cannot be suggested: ${text}`);
    return this.view.waiting.find(({ runId }) => runId === run.id)!.id;
  }

  /** What the server says after a suggestion or an answer to one. */
  async tell(page: Page): Promise<void> {
    await emit(page, 'memory.updated', {});
  }

  /** Several pages of one test can have the same memory, as several devices do. */
  async serve(page: Page): Promise<void> {
    await page.route(/\/api\/memory([/?]|$)/, (route) => this.handle(route));
  }

  private async handle(route: Route): Promise<void> {
    if (this.isAway) return route.abort('connectionrefused');
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const what = `${request.method()} ${pathname}`;
    const body = request.postDataJSON() as never;
    if (what === 'GET /api/memory') this.looked += 1;
    else this.sent.push({ what, body });
    try {
      if (what === 'GET /api/memory/file') {
        const text = formatMemory(this.store.lines(), searchParams.get('timeZone') ?? undefined);
        return await route.fulfill({ contentType: 'text/markdown; charset=utf-8', body: text });
      }
      return await route.fulfill({ json: this.answer(what, body, searchParams) });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      return route.fulfill({ status: err.status, json: err.toEnvelope() });
    }
  }

  private answer(what: string, body: never, query: URLSearchParams): unknown {
    const id = what.split('/').at(-1)!;
    if (what === 'GET /api/memory') return this.view;
    if (what === 'GET /api/memory/goes-along') return this.goesAlong(query.get('agent') as ProviderId, query.get('threadId'));
    if (what.startsWith('PUT /api/memory/lines/')) return this.store.save(id, body);
    if (what.startsWith('DELETE /api/memory/lines/')) return { removed: this.store.remove(id) };
    if (what.startsWith('POST /api/memory/suggestions/')) return this.store.answer(id, body).answer;
    if (what === 'PUT /api/memory/suggests') this.store.setSuggests((body as { on: boolean }).on);
    else if (what === 'DELETE /api/memory/refusals') this.store.forgetRefusals();
    else if (what === 'DELETE /api/memory') this.store.clear();
    else throw new Error(`Nothing answers ${what}.`);
    return this.view;
  }
}

/** A memory as somebody has it who uses the app for some weeks. */
export function someMemory(conversation?: ConstructorParameters<typeof FakeMemory>[0]): FakeMemory {
  const memory = new FakeMemory(conversation);
  memory.remember('Answer in British English and keep it short.', { daysAgo: 41 });
  memory.remember('Prices are always in euros, with the tax in them.', { daysAgo: 30 });
  memory.remember('We are a small bakery in Leeds with four people.', { daysAgo: 29 });
  memory.remember('Never propose anything that needs a new computer.', { daysAgo: 12 });
  memory.remember('Be the critic when we work together.', { agent: 'grok', daysAgo: 12 });
  memory.remember('Say where you found it, with the date.', { agent: 'grok', daysAgo: 3 });
  memory.remember('Write code without comments that repeat it.', { agent: 'claude', daysAgo: 1 });
  return memory;
}
