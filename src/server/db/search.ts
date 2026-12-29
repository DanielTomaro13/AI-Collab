import type { SQLInputValue } from 'node:sqlite';
import {
  findTerms,
  readSearchTerms,
  type SearchAnswer,
  type SearchConversation,
  type SearchHit,
} from '../../shared/search.js';
import type { MessageRecord } from '../../shared/types.js';
import { namePeers, visibleText } from '../../web/lib/readable.js';
import type { DbClient } from './client.js';

const MAX_CONVERSATIONS = 30;
const HITS_PER_CONVERSATION = 3;
const HITS_IN_ONE_CONVERSATION = 50;
const EXCERPT_CHARS = 160;
const EXCERPT_LEAD = 50;
/** The index holds three letters at a time, so shorter words are looked up in the texts. */
const MIN_INDEXED_CHARS = 3;

interface ThreadRow {
  id: string;
  title: string;
  archived: number;
  updated_at: number;
}

interface FoundMessage {
  entry: number;
  /** One bit for each term it holds. */
  terms: number;
}

/**
 * Finds the conversations that hold every term, in their title or in any of their messages. Those
 * with all of them in the title come first, then the newest. `threadId` looks into one conversation.
 */
export function searchConversations(db: DbClient, query: string, threadId?: string): SearchAnswer {
  const terms = readSearchTerms(query);
  if (terms.length === 0) return { terms, conversations: [], more: false };

  const messages = findMessages(db, terms, threadId);
  const everyTerm = (1 << terms.length) - 1;
  const threads = db.all<ThreadRow>(
    `SELECT id, title, archived, updated_at FROM threads ${threadId ? 'WHERE id = ?' : ''}`,
    ...(threadId ? [threadId] : []),
  );
  const matches = threads
    .map((thread) => ({
      thread,
      inTitle: toBits(terms.map((term) => findTerms(thread.title, [term]).length > 0)),
      found: messages.get(thread.id) ?? [],
    }))
    .filter(({ inTitle, found }) => found.reduce((bits, m) => bits | m.terms, inTitle) === everyTerm)
    .sort(
      (a, b) =>
        Number(b.inTitle === everyTerm) - Number(a.inTitle === everyTerm) ||
        b.thread.updated_at - a.thread.updated_at,
    );

  const limit = threadId ? HITS_IN_ONE_CONVERSATION : HITS_PER_CONVERSATION;
  return {
    terms,
    conversations: matches.slice(0, MAX_CONVERSATIONS).map(({ thread, inTitle, found }): SearchConversation => {
      // What the title already says tells less than the rest. Later messages have higher numbers.
      const adds = (m: FoundMessage) => countBits(m.terms & ~inTitle);
      const most = Math.max(0, ...found.map(adds));
      const good = found
        .filter((m) => adds(m) === most)
        .sort((a, b) => countBits(b.terms) - countBits(a.terms) || b.entry - a.entry);
      const best = good.slice(0, limit);
      return {
        threadId: thread.id,
        title: thread.title,
        archived: thread.archived === 1,
        updatedAt: thread.updated_at,
        hits: readHits(db, best.map((m) => m.entry), terms),
        moreHits: good.length - best.length,
      };
    }),
    more: matches.length > MAX_CONVERSATIONS,
  };
}

/** The messages that hold at least one of the terms, by conversation. */
function findMessages(
  db: DbClient,
  terms: readonly string[],
  threadId: string | undefined,
): Map<string, FoundMessage[]> {
  const byEntry = new Map<number, FoundMessage>();
  const byThread = new Map<string, FoundMessage[]>();
  terms.forEach((term, i) => {
    const { where, params } = matchTerm(term);
    const rows = db.all<{ id: number; thread_id: string }>(
      `SELECT e.id, e.thread_id FROM ${where} ${threadId ? 'AND e.thread_id = ?' : ''}`,
      ...params,
      ...(threadId ? [threadId] : []),
    );
    for (const row of rows) {
      const known = byEntry.get(row.id);
      if (known) {
        known.terms |= 1 << i;
        continue;
      }
      const message = { entry: row.id, terms: 1 << i };
      byEntry.set(row.id, message);
      const others = byThread.get(row.thread_id);
      if (others) others.push(message);
      else byThread.set(row.thread_id, [message]);
    }
  });
  return byThread;
}

/**
 * Takes a conversation out of the search before it is deleted. That happens by itself as well, but
 * then all at once, and removing a very long one takes seconds in which nobody else gets an answer.
 */
export async function removeFromSearch(db: DbClient, threadId: string): Promise<void> {
  const entries = db.all<{ id: number }>('SELECT id FROM search_entries WHERE thread_id = ?', threadId);
  for (const { id } of entries) {
    db.transaction(() => {
      db.run(
        `INSERT INTO search_index (search_index, rowid, text)
         SELECT 'delete', id, text FROM search_texts WHERE id = ?`,
        id,
      );
      db.run('DELETE FROM search_entries WHERE id = ?', id);
    });
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function matchTerm(term: string): { where: string; params: SQLInputValue[] } {
  const letters = term.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if ([...letters].length >= MIN_INDEXED_CHARS) {
    return {
      where: 'search_index s JOIN search_entries e ON e.id = s.rowid WHERE search_index MATCH ?',
      // Between quotes nothing has a meaning of its own except the quote itself.
      params: [`"${term.replaceAll('"', '""')}"`],
    };
  }
  // LIKE knows small and capital letters of the English alphabet only.
  const spellings = [...new Set([term, term.toLowerCase(), term.toUpperCase(), capitalize(term)])];
  return {
    where: `search_entries e JOIN messages m ON m.id = e.message_id
            WHERE (${spellings.map(() => "m.content LIKE ? ESCAPE '\\'").join(' OR ')})`,
    params: spellings.map((spelling) => `%${spelling.replace(/[\\%_]/g, '\\$&')}%`),
  };
}

function capitalize(term: string): string {
  const [first = '', ...rest] = term;
  return first.toUpperCase() + rest.join('').toLowerCase();
}

type HitRow = Pick<MessageRecord, 'role' | 'kind' | 'agentId' | 'stepRoleLabel' | 'status' | 'content' | 'createdAt'> & {
  entry: number;
  messageId: string;
  team: string | null;
};

function readHits(db: DbClient, entries: readonly number[], terms: readonly string[]): SearchHit[] {
  if (entries.length === 0) return [];
  const rows = db.all<HitRow>(
    `SELECT e.id AS entry, m.id AS messageId, m.role, m.kind, m.agent_id AS agentId,
            m.step_role_label AS stepRoleLabel, m.status, m.content, m.created_at AS createdAt,
            CASE WHEN m.kind = 'prompt' AND json_valid(r.config_snapshot)
              THEN r.config_snapshot ->> '$.team.name' END AS team
     FROM search_entries e JOIN messages m ON m.id = e.message_id LEFT JOIN runs r ON r.id = m.run_id
     WHERE e.id IN (${entries.map(() => '?').join()})`,
    ...entries,
  );
  return rows
    .sort((a, b) => entries.indexOf(a.entry) - entries.indexOf(b.entry))
    .map(({ entry: _entry, status, content, team, ...row }) => {
      const text = visibleText({ kind: row.kind, status, content });
      const excerpt = makeExcerpt(row.kind === 'critique' ? namePeers(text, {}) : text, terms);
      return { ...row, excerpt, ...(team ? { team } : {}) };
    });
}

/** A piece of the text around the place where most of the terms stand together, on one line. */
export function makeExcerpt(markdown: string, terms: readonly string[]): string {
  const text = plainText(markdown);
  if (text.length <= EXCERPT_CHARS) return text;
  let place = 0;
  let most = 0;
  for (const [start] of findTerms(text, terms).slice(0, 20)) {
    const near = text.slice(start, start + EXCERPT_CHARS - EXCERPT_LEAD);
    const count = terms.filter((term) => findTerms(near, [term]).length > 0).length;
    if (count > most) [place, most] = [start, count];
  }

  // Whole words look better, but some languages have no spaces to stop at.
  let start = Math.max(0, Math.min(place - EXCERPT_LEAD, text.length - EXCERPT_CHARS));
  let end = start + EXCERPT_CHARS;
  const before = text.indexOf(' ', start);
  if (start > 0 && before !== -1 && before < Math.min(place, start + 20)) start = before + 1;
  const after = text.lastIndexOf(' ', end);
  if (end < text.length && after > end - 20) end = after;
  // Not half a picture sign at either end.
  const piece = text.slice(start, end).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '');
  return `${start > 0 ? '…' : ''}${piece}${end < text.length ? '…' : ''}`;
}

function plainText(markdown: string): string {
  return markdown
    .replace(/^\s*(?:```|~~~).*$/gm, ' ')
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/^[\s>#|+-]+/gm, ' ')
    .replace(/[*`|]|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const toBits = (flags: readonly boolean[]) => flags.reduce((bits, on, i) => (on ? bits | (1 << i) : bits), 0);

function countBits(bits: number): number {
  let count = 0;
  for (let left = bits; left > 0; left &= left - 1) count += 1;
  return count;
}

/** Puts back what `removeFromSearch` took out of a conversation that then was not deleted, because the app was ended. */
export function completeSearch(db: DbClient): void {
  db.transaction(() => {
    const last = db.get<{ id: number }>('SELECT coalesce(max(id), 0) AS id FROM search_entries')!.id;
    db.run(
      `INSERT INTO search_entries (message_id, thread_id)
       SELECT id, thread_id FROM messages
       WHERE id IN (SELECT id FROM messages EXCEPT SELECT message_id FROM search_entries)
         AND status <> 'streaming' AND role <> 'system' AND content <> ''
       ORDER BY created_at, rowid`,
    );
    db.run('INSERT INTO search_index (rowid, text) SELECT id, text FROM search_texts WHERE id > ?', last);
  });
}
