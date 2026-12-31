import crypto from 'node:crypto';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import {
  CHANGED_ELSEWHERE,
  MEMORY_LIMITS,
  TOO_LONG,
  charsFor,
  describeFull,
  tidyLine,
  type AnswerSuggestion,
  type MemoryLine,
  type MemorySuggestion,
  type MemoryView,
  type SaveLine,
  type SavedLine,
  type SuggestionAnswer,
} from '../../shared/memory.js';
import type { ProviderId, ThreadRecord } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import { bare } from './accept.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface LineRow {
  id: string;
  agent_id: ProviderId | null;
  text: string;
  came_from: MemoryLine['cameFrom'];
  thread_id: string | null;
  thread_title: string | null;
  message_id: string | null;
  created_at: number;
  updated_at: number;
}

interface SuggestionRow {
  id: string;
  run_id: string;
  thread_id: string;
  thread_title: string;
  message_id: string;
  agent_id: ProviderId | null;
  text: string;
  state: SuggestionAnswer['state'];
  created_at: number;
  decided_at: number | null;
}

interface StateRow {
  suggests: number;
  noes_in_row: number;
  offered_at: number | null;
}

export interface NewSuggestion {
  runId: string;
  threadId: string;
  /** The message of the owner that the sentence stands in. */
  messageId: string;
  agent: ProviderId | null;
  text: string;
}

/** What a run was asked, and whether the owner typed it. */
export interface AskedQuestion {
  threadId: string;
  messageId: string;
  text: string;
  typed: boolean;
  thread: Pick<ThreadRecord, 'useUserProfile' | 'profileId'>;
}

const LINES = 'SELECT l.*, t.title AS thread_title FROM memory_lines l LEFT JOIN threads t ON t.id = l.thread_id';
const SUGGESTIONS =
  'SELECT s.*, t.title AS thread_title FROM memory_suggestions s JOIN threads t ON t.id = s.thread_id';

const toLine = (row: LineRow): MemoryLine => ({
  id: row.id,
  agent: row.agent_id,
  text: row.text,
  cameFrom: row.came_from,
  threadId: row.thread_id,
  threadTitle: row.thread_title,
  messageId: row.message_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toSuggestion = (row: SuggestionRow): MemorySuggestion => ({
  id: row.id,
  runId: row.run_id,
  threadId: row.thread_id,
  threadTitle: row.thread_title,
  agent: row.agent_id,
  text: row.text,
  createdAt: row.created_at,
});

function refuse(message: string, status: 404 | 409 | 422, line?: MemoryLine): AppError {
  const code = status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR;
  return new AppError({ code, message, status, ...(line ? { line } : {}) });
}

/** The sentence itself is not kept after a no, so it is only known again by this. */
const digestOf = (text: string): string => crypto.createHash('sha256').update(bare(text)).digest('hex');

/** Everything that is remembered, on the Mac and nowhere else. */
export class MemoryStore {
  constructor(
    private readonly db: DbClient,
    private readonly now: () => number = Date.now,
  ) {}

  view(): MemoryView {
    return {
      lines: this.lines(),
      waiting: this.waiting(),
      suggests: this.state().suggests === 1,
      refused: this.count('SELECT COUNT(*) AS n FROM memory_refusals'),
    };
  }

  /** Oldest first. */
  lines(): MemoryLine[] {
    return this.db.all<LineRow>(`${LINES} ORDER BY l.created_at, l.rowid`).map(toLine);
  }

  /**
   * Adds a line, or changes the version `basedOn`. Repeating a request that already arrived changes nothing, and a change
   * made on another device in between is never written over.
   */
  save(id: string, { text, agent, basedOn, from, was }: SaveLine): SavedLine {
    return this.db.transaction(() => {
      const words = tidyLine(text);
      const line = this.line(id);
      if (line && line.text === words && line.agent === agent) return { line };
      if (line && line.updatedAt !== basedOn) throw refuse(CHANGED_ELSEWHERE, 409, line);
      if (!line && basedOn !== null) throw refuse('This was deleted on another device.', 404);
      this.assertMayStand({ id, text: words, agent });

      const now = this.now();
      if (line) {
        this.db.run(
          'UPDATE memory_lines SET text = ?, agent_id = ?, updated_at = ? WHERE id = ?',
          words,
          agent,
          Math.max(now, line.updatedAt + 1),
          id,
        );
        return { line: this.line(id)! };
      }
      this.insert({
        id,
        agent,
        text: words,
        cameFrom: was?.cameFrom ?? (from ? 'message' : 'written'),
        ...this.stillThere(from),
        createdAt: Math.min(was?.createdAt ?? now, now),
      });
      return { line: this.line(id)!, ...(!was && this.offerOnce() ? { offer: true as const } : {}) };
    });
  }

  /** Gives back what was deleted, so that it can be undone. Null: it was gone already. */
  remove(id: string): MemoryLine | null {
    return this.db.transaction(() => {
      const line = this.line(id);
      this.db.run('DELETE FROM memory_lines WHERE id = ?', id);
      return line;
    });
  }

  /**
   * Forgets every line and everything that waits. What the owner said no to stays, or it would be asked again. Gives back
   * the conversations in which something waited.
   */
  clear(): string[] {
    return this.db.transaction(() => {
      const threads = this.waiting().map(({ threadId }) => threadId);
      this.db.run('DELETE FROM memory_lines');
      this.db.run(`DELETE FROM memory_suggestions WHERE state = 'waiting'`);
      this.db.run(`UPDATE memory_suggestions SET text = ''`);
      return [...new Set(threads)];
    });
  }

  // --- Suggestions ---------------------------------------------------------------------------

  /** Whether the owner allows suggestions, and there is room for one more. */
  maySuggest(): boolean {
    if (this.state().suggests === 0 || this.waiting().length >= MEMORY_LIMITS.waiting) return false;
    const today = this.count('SELECT COUNT(*) AS n FROM memory_suggestions WHERE created_at > ?', this.now() - DAY_MS);
    return today < MEMORY_LIMITS.perDay;
  }

  /** Null when the conversation was deleted meanwhile. */
  questionOf(runId: string): AskedQuestion | null {
    const row = this.db.get<{ thread_id: string; id: string; content: string; typed: number; use_user_profile: number; profile_id: string | null }>(
      `SELECT r.thread_id, m.id, m.content, m.typed, t.use_user_profile, t.profile_id FROM runs r
       JOIN messages m ON m.id = r.trigger_msg_id JOIN threads t ON t.id = r.thread_id WHERE r.id = ? AND m.role = 'user'`,
      runId,
    );
    return row
      ? {
          threadId: row.thread_id,
          messageId: row.id,
          text: row.content,
          typed: row.typed === 1,
          thread: { useUserProfile: row.use_user_profile === 1, profileId: row.profile_id },
        }
      : null;
  }

  /** False when it is remembered or waits already, when the owner said no to it, or when there is no room for one more. */
  addSuggestion({ runId, threadId, messageId, agent, text }: NewSuggestion): boolean {
    return this.db.transaction(() => {
      const words = tidyLine(text);
      if (words === '' || words.length > MEMORY_LIMITS.line || !this.maySuggest()) return false;
      if (this.isKnown({ text: words, agent }) || this.isRefused(words)) return false;
      if (this.waiting().some((waiting) => bare(waiting.text) === bare(words))) return false;
      const { changes } = this.db.run(
        `INSERT OR IGNORE INTO memory_suggestions (id, run_id, thread_id, message_id, agent_id, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        runId,
        threadId,
        messageId,
        agent,
        words,
        this.now(),
      );
      return Number(changes) > 0;
    });
  }

  /** The answer of the owner. When it was answered on another device, that answer counts. */
  answer(id: string, given: AnswerSuggestion): { threadId: string; answer: SuggestionAnswer } {
    return this.db.transaction(() => {
      const row = this.db.get<SuggestionRow>(`${SUGGESTIONS} WHERE s.id = ?`, id);
      if (!row) throw refuse('This is no longer there.', 404);
      const say = (answer: SuggestionAnswer) => ({ threadId: row.thread_id, answer });

      if (given.act === 'back') {
        this.takeBack(row);
        return say({ state: 'waiting' });
      }
      if (row.state !== 'waiting') {
        const line = row.state === 'yes' ? this.line(id) : null;
        return say({ state: row.state, ...(line ? { line } : {}) });
      }
      return say(given.act === 'yes' ? this.remember(row, given) : this.refuseWords(row));
    });
  }

  /** The switch of the owner. Whoever moved it knows of it, so it is not offered any more. */
  setSuggests(on: boolean): void {
    this.db.run(
      'UPDATE memory_state SET suggests = ?, noes_in_row = 0, offered_at = COALESCE(offered_at, ?)',
      on ? 1 : 0,
      this.now(),
    );
  }

  isRefused(text: string): boolean {
    return this.db.get('SELECT 1 FROM memory_refusals WHERE digest = ?', digestOf(text)) !== undefined;
  }

  /** What the owner said no to may be asked again. */
  forgetRefusals(): void {
    this.db.run('DELETE FROM memory_refusals');
  }

  /** Lets go of what waited too long, and of the words of a suggestion once its answer can no longer be taken back. */
  tidy(): void {
    const now = this.now();
    this.db.transaction(() => {
      this.db.run(
        `DELETE FROM memory_suggestions WHERE state = 'waiting' AND created_at <= ?`,
        now - MEMORY_LIMITS.keepWaitingDays * DAY_MS,
      );
      this.db.run('DELETE FROM memory_suggestions WHERE decided_at <= ?', now - HOUR_MS - DAY_MS);
      this.db.run(`UPDATE memory_suggestions SET text = '' WHERE decided_at <= ? AND text <> ''`, now - HOUR_MS);
    });
  }

  // --- When a linked AI is removed -----------------------------------------------------------

  countOnlyFor(agent: ProviderId): number {
    return this.count('SELECT COUNT(*) AS n FROM memory_lines WHERE agent_id = ?', agent);
  }

  /** Forgets what only this AI was told. Gives back how many lines that were. */
  removeOnlyFor(agent: ProviderId): number {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM memory_suggestions WHERE agent_id = ?', agent);
      return Number(this.db.run('DELETE FROM memory_lines WHERE agent_id = ?', agent).changes);
    });
  }

  // -------------------------------------------------------------------------------------------

  private line(id: string): MemoryLine | null {
    const row = this.db.get<LineRow>(`${LINES} WHERE l.id = ?`, id);
    return row ? toLine(row) : null;
  }

  private waiting(): MemorySuggestion[] {
    return this.db
      .all<SuggestionRow>(
        `${SUGGESTIONS} WHERE s.state = 'waiting' AND s.created_at > ? ORDER BY s.created_at, s.rowid`,
        this.now() - MEMORY_LIMITS.keepWaitingDays * DAY_MS,
      )
      .map(toSuggestion);
  }

  private state(): StateRow {
    return this.db.get<StateRow>('SELECT suggests, noes_in_row, offered_at FROM memory_state')!;
  }

  private count(sql: string, ...values: (string | number)[]): number {
    return this.db.get<{ n: number }>(sql, ...values)!.n;
  }

  private insert(line: Omit<MemoryLine, 'threadTitle' | 'updatedAt'>): void {
    this.db.run(
      `INSERT INTO memory_lines (id, agent_id, text, came_from, thread_id, message_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      line.id,
      line.agent,
      line.text,
      line.cameFrom,
      line.threadId,
      line.messageId,
      line.createdAt,
      this.now(),
    );
  }

  /** The place it was said, or nothing when that was deleted meanwhile. */
  private stillThere(from: SaveLine['from']): Pick<MemoryLine, 'threadId' | 'messageId'> {
    const found =
      from &&
      this.db.get(
        `SELECT 1 FROM messages WHERE id = ? AND thread_id = ? AND role = 'user'`,
        from.messageId,
        from.threadId,
      );
    return found ? from : { threadId: null, messageId: null };
  }

  private isKnown({ id, text, agent }: { id?: string; text: string; agent: ProviderId | null }): boolean {
    const isSame = (line: MemoryLine) => bare(line.text) === bare(text);
    return this.lines().some((line) => line.id !== id && (line.agent === null || line.agent === agent) && isSame(line));
  }

  /** What every line has to pass, whoever wrote it and however it got here. */
  private assertMayStand(line: { id: string; text: string; agent: ProviderId | null }): void {
    if (line.text === '') throw refuse('Write something first.', 422);
    if (line.text.length > MEMORY_LIMITS.line) throw refuse(TOO_LONG, 422);
    if (this.isKnown(line)) throw refuse('This is remembered already.', 422);
    this.assertFits(line);
  }

  /** A line for all counts for every AI, so the one with the fullest memory decides. Making it shorter is always allowed. */
  private assertFits(line: { id: string; text: string; agent: ProviderId | null }): void {
    const before = this.lines();
    const after = [...before.filter(({ id }) => id !== line.id), line];
    const full = [...new Set([null, ...after.map(({ agent }) => agent)])]
      .map((agent) => ({ agent, was: charsFor(before, agent), is: charsFor(after, agent) }))
      .filter(({ was, is }) => is > MEMORY_LIMITS.perAi && is > was)
      .sort((a, b) => b.was - a.was)[0];
    if (full) throw refuse(describeFull(full.agent, full.was), 422);
  }

  /** True the one time that the app offers to suggest things: after the first line, unless the owner knows of it already. */
  private offerOnce(): boolean {
    return Number(this.db.run('UPDATE memory_state SET offered_at = ? WHERE offered_at IS NULL', this.now()).changes) > 0;
  }

  private decide(id: string, state: SuggestionAnswer['state']): void {
    const at = state === 'waiting' ? null : this.now();
    this.db.run('UPDATE memory_suggestions SET state = ?, decided_at = ? WHERE id = ?', state, at, id);
  }

  private remember(row: SuggestionRow, { text = row.text, agent = row.agent_id }: { text?: string; agent?: ProviderId | null }): SuggestionAnswer {
    const line = { id: row.id, text: tidyLine(text), agent };
    this.assertMayStand(line);
    this.insert({
      ...line,
      cameFrom: 'suggested',
      threadId: row.thread_id,
      messageId: row.message_id,
      createdAt: this.now(),
    });
    this.decide(row.id, 'yes');
    this.db.run('UPDATE memory_state SET noes_in_row = 0');
    return { state: 'yes', line: this.line(row.id)! };
  }

  /** After three noes in a row the app stops by itself. They count only while it suggests, or once it has stopped. */
  private refuseWords(row: SuggestionRow): SuggestionAnswer {
    this.db.run('INSERT OR IGNORE INTO memory_refusals (digest, refused_at) VALUES (?, ?)', digestOf(row.text), this.now());
    this.decide(row.id, 'no');
    const { suggests, noes_in_row: noes } = this.state();
    const stops = suggests === 1 && noes + 1 >= MEMORY_LIMITS.noesUntilOff;
    const counts = suggests === 1 || noes >= MEMORY_LIMITS.noesUntilOff;
    this.db.run('UPDATE memory_state SET noes_in_row = ?, suggests = ?', noes + Number(counts), stops ? 0 : suggests);
    return { state: 'no', ...(stops ? { stopped: true as const } : {}) };
  }

  /** Undo, for an hour. When the third no switched the suggestions off, they are on again. */
  private takeBack(row: SuggestionRow): void {
    if (row.state === 'waiting') return;
    if (row.text === '' || (row.decided_at ?? 0) <= this.now() - HOUR_MS) {
      throw refuse('This can no longer be undone. You can change what is remembered under Your AIs.', 409);
    }
    if (row.state === 'yes' && (this.line(row.id)?.updatedAt ?? 0) > row.decided_at!) {
      throw refuse('The words were changed since, so they stay. You can delete them under Your AIs.', 409);
    }
    this.decide(row.id, 'waiting');
    if (row.state === 'yes') {
      this.db.run('DELETE FROM memory_lines WHERE id = ?', row.id);
      return;
    }
    this.db.run('DELETE FROM memory_refusals WHERE digest = ?', digestOf(row.text));
    const { suggests, noes_in_row: noes } = this.state();
    const goesOn = noes === MEMORY_LIMITS.noesUntilOff;
    this.db.run(
      'UPDATE memory_state SET noes_in_row = ?, suggests = ?',
      Math.max(0, noes - 1),
      goesOn ? 1 : suggests,
    );
  }
}
