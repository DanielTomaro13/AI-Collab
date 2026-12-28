import type { ThreadRecord } from '../../shared/types.js';
import type { Repository } from '../db/repo.js';
import { scanForSecrets } from '../hooks/secret-guard.js';
import type { ThreadEventBus } from './event-bus.js';

/** The title of a conversation that nobody named and in which nothing was asked. */
const UNTITLED = 'New Conversation';
const MENTION_RE = /(^|\s)@\w+/g;

/** The first words of a question, or null when it has none that a title may show. */
export function titleFromQuestion(question: string): string | null {
  if (scanForSecrets(question).hasSecrets) return null;
  const cleaned = question
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(MENTION_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').slice(0, 6).join(' ');
  const trimmed = words.length > 52 ? `${words.slice(0, 49).trimEnd()}...` : words;
  return trimmed.replace(/[.!?:;,\s]+$/, '') || null;
}

/** Takes the title out of what a model wrote. Null when there is none. */
export function readGeneratedTitle(raw: string): string | null {
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const cleaned = (line ?? '')
    .replace(/^["'`#*\-\s]+/, '')
    .replace(/["'`.\s!?]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length < 2 ? null : cleaned.slice(0, 64).trimEnd();
}

/**
 * Names conversations. The first words of a question are the title at once, so that a conversation
 * can be told from others while its answer is written, and also when that fails. A better title takes
 * their place after the first answer. A title the owner chose is never changed.
 */
export class ThreadTitles {
  /** Titles given here, for questions that were not stored because nobody could answer them. */
  private readonly given = new Map<string, string>();

  constructor(
    private readonly repo: Repository,
    private readonly eventBus: ThreadEventBus,
  ) {}

  nameAfterQuestion(thread: ThreadRecord, question: string): void {
    const open = thread.title === UNTITLED || this.given.get(thread.id) === thread.title;
    if (!open || (thread.title !== UNTITLED && this.repo.listRuns(thread.id, 1).length > 0)) return;
    const title = titleFromQuestion(question);
    if (!title || title === thread.title) return;
    this.given.set(thread.id, title);
    this.rename(thread.id, title);
  }

  /** Whether the first answer is there and the title is still the one from the question. */
  wantsBetterTitle(thread: ThreadRecord): boolean {
    if (thread.title !== UNTITLED && this.given.get(thread.id) !== thread.title) {
      const first = this.repo.listMessages(thread.id).find((m) => m.kind === 'prompt');
      if (!first || titleFromQuestion(first.content) !== thread.title) return false;
    }
    const answered = this.repo
      .listRuns(thread.id, 200)
      .filter((run) => run.status === 'completed' || run.status === 'completed_degraded');
    return thread.title === UNTITLED || answered.length === 1;
  }

  /** Replaces a title that was not changed since. Without a better one, only a missing title is replaced. */
  improve(before: ThreadRecord, better: string | null, question: string, runId: string): void {
    const now = this.repo.getThread(before.id);
    const title = better ?? (before.title === UNTITLED ? (titleFromQuestion(question) ?? 'Conversation') : before.title);
    if (!now || now.title !== before.title || title === now.title) return;
    this.given.delete(before.id);
    this.rename(before.id, title, runId);
  }

  private rename(threadId: string, title: string, runId?: string): void {
    this.repo.renameThread(threadId, title);
    this.eventBus.publish({
      threadId,
      ...(runId ? { runId } : {}),
      type: 'thread.updated',
      payload: { threadId, title },
    });
  }
}
