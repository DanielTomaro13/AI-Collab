import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileOnBoot } from '../src/server/boot.js';
import { backupDatabase, DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { makeExcerpt, removeFromSearch, searchConversations } from '../src/server/db/search.js';
import { createLogger } from '../src/server/logger.js';
import { ThreadEventBus } from '../src/server/orchestrator/event-bus.js';
import { findTerms, readSearchTerms } from '../src/shared/search.js';
import { bootEngine, closeAll } from './engine-harness.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');

let dir = '';
let dbPath = '';
let client: DbClient;
let repo: Repository;

function open(migrationsDir?: string): void {
  client = new DbClient(dbPath, { migrationsDir });
  repo = new Repository(client);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-search-'));
  dbPath = path.join(dir, 'ai-collab.db');
});

afterEach(async () => {
  client?.close();
  fs.rmSync(dir, { recursive: true, force: true });
  await closeAll();
});

const thread = (title: string) => repo.createThread({ title }).id;
const ask = (threadId: string, content: string) =>
  repo.createMessage({ threadId, role: 'user', kind: 'prompt', content }).id;
const answer = (threadId: string, content: string) =>
  repo.createMessage({ threadId, role: 'assistant', kind: 'reply', agentId: 'claude', content }).id;

const search = (query: string, threadId?: string) => searchConversations(client, query, threadId);
const titles = (query: string) => search(query).conversations.map((c) => c.title);
const checkIndex = () => client.exec("INSERT INTO search_index (search_index, rank) VALUES ('integrity-check', 1)");

describe('what is found', () => {
  it('looks in titles, questions and answers', () => {
    open();
    const party = thread('Street party');
    ask(party, 'How much does a bouncy castle cost?');
    const reply = answer(party, 'About **200 euros** for a day.');
    thread('Holiday in Oslo');

    expect(search('oslo').conversations).toMatchObject([{ title: 'Holiday in Oslo', hits: [], moreHits: 0 }]);
    expect(titles('castle')).toEqual(['Street party']);
    expect(search('200 euros').conversations).toMatchObject([
      {
        threadId: party,
        hits: [{ messageId: reply, role: 'assistant', agentId: 'claude', excerpt: 'About 200 euros for a day.' }],
      },
    ]);
    expect(titles('submarine')).toEqual([]);
  });

  it('finds parts of words, in any spelling of capitals and accents', () => {
    open();
    ask(thread('German'), 'Die Straße nach München, eine Überraschung mit Öl');
    ask(thread('Greek'), 'Καλημέρα Αθήνα');
    for (const query of ['raschung', 'UBERRASCHUNG', 'überraschung', 'münch', 'munchen', 'STRAßE', 'öl', 'ÖL']) {
      expect(titles(query), query).toEqual(['German']);
    }
    for (const query of ['καλημέρα', 'ΑΘΉΝΑ']) expect(titles(query), query).toEqual(['Greek']);
  });

  it('finds words in languages without spaces, also when they are one or two characters long', () => {
    open();
    ask(thread('Chinese'), '我们需要在东京预订一家酒店，并且安排下周的会议。');
    ask(thread('Japanese'), '来週の会議を東京で予約してください');
    ask(thread('Thai'), 'ฉันต้องการจองโรงแรมในกรุงเทพ');
    expect(titles('东京')).toEqual(['Chinese']);
    expect(titles('东京预订')).toEqual(['Chinese']);
    expect(titles('酒')).toEqual(['Chinese']);
    expect(titles('東京')).toEqual(['Japanese']);
    expect(titles('โรงแรม')).toEqual(['Thai']);
  });

  it('needs every word, wherever in the conversation it stands, and shows the message that says most', () => {
    open();
    const party = thread('Street party');
    ask(party, 'Who brings the party tent?');
    const budget = answer(party, 'The budget is 500 euros.');
    ask(thread('Household'), 'Make a budget for March.');

    const [found, ...others] = search('party budget').conversations;
    expect(others).toEqual([]);
    expect(found!.hits[0]!.messageId).toBe(budget);
    expect(titles('"party tent"')).toEqual(['Street party']);
    expect(titles('“tent party”')).toEqual([]);
  });

  it('reads short words only where the long ones are, wherever each of them stands', () => {
    open();
    const [spread, titled, long, short] = ['One', 'Street party', 'Two', 'Three'].map(thread) as [string, string, string, string];
    const first = ask(spread, 'Who comes to the street party?');
    const second = answer(spread, 'All of OUR neighbours.');
    const third = ask(titled, 'Is it our turn?');
    ask(long, 'A party in the street');
    ask(short, 'It is our turn');
    // Half written, so it is not found.
    repo.createMessage({ threadId: titled, role: 'assistant', kind: 'reply', status: 'streaming', content: 'of our' });

    const all = vi.spyOn(client, 'all');
    const found = (query: string, threadId?: string) =>
      Object.fromEntries(search(query, threadId).conversations.map((c) => [c.threadId, c.hits.map((h) => h.messageId)]));
    expect(found('of street OU')).toEqual({ [spread]: [second] });
    expect(found('it street party ou')).toEqual({ [titled]: [third] });
    expect(found('street ou zz party')).toEqual({});
    expect(found('it is')).toEqual({ [titled]: [third], [short]: [expect.any(String)] });
    expect(found('of street', spread)).toEqual({ [spread]: [second, first] });
    expect(found('of street', short)).toEqual({});

    const read = all.mock.calls
      .filter(([sql]) => sql.includes('LIKE'))
      .map(([, ...params]) => (JSON.parse(String(params.at(-1))) as string[]).sort());
    const withStreet = [spread, titled, long].sort();
    const everything = [spread, titled, long, short].sort();
    expect(read).toEqual([withStreet, withStreet, withStreet, everything, [spread]]);
  });

  it('puts conversations with the words in their title first, then the newest', () => {
    open();
    const ids = ['Tent hire', 'Older', 'Newer'].map(thread);
    for (const id of ids.slice(1)) ask(id, 'Where is the tent?');
    ids.forEach((id, i) => client.run('UPDATE threads SET updated_at = ? WHERE id = ?', i, id));
    expect(titles('tent')).toEqual(['Tent hire', 'Newer', 'Older']);
  });

  it('shows three messages of a conversation and counts the rest, which can be asked for', () => {
    open();
    const id = thread('Street party');
    const messages = Array.from({ length: 5 }, (_, i) => ask(id, `Tent number ${i}`));
    const [found] = search('tent').conversations;
    expect(found!.hits.map((h) => h.messageId)).toEqual(messages.slice(2).reverse());
    expect(found!.moreHits).toBe(2);
    ask(thread('Another'), 'A tent');
    expect(search('tent', id).conversations).toMatchObject([{ threadId: id, hits: { length: 5 }, moreHits: 0 }]);
  });

  it('says when there are more conversations than it lists', () => {
    open();
    for (let i = 0; i < 31; i += 1) thread(`Tent ${i}`);
    expect(search('tent')).toMatchObject({ conversations: { length: 30 }, more: true });
  });
});

describe('whatever is typed', () => {
  const ODD = [
    '', ' ', '"', '""', '"tent', '*', 'tent*', '^tent', 'text:tent', 'NOT', 'a AND', 'OR OR', 'NEAR(', '(', ')',
    '{tent}', '-tent', "' OR 1=1 --", '%', '%%', '__', '\\', '\\%', '50%', 'C++', '\u0000', 'te\u0000nt', '\ud83d',
    '🎉', '👨‍👩‍👧', '???', 'x'.repeat(5000), 'word '.repeat(500), '[a](b)', '\u202Etent', "don't",
  ];

  it('never fails', () => {
    open();
    ask(thread('Party'), 'A tent for 50% less, written in C++ and don’t forget the 🎉.');
    for (const query of ODD) expect(() => search(query), JSON.stringify(query)).not.toThrow();
    for (const query of ['50%', 'C++', '🎉', "don't", 'tent*', '"tent', 'tent?', '(tent)']) {
      expect(titles(query), query).toEqual(query === 'tent*' ? [] : ['Party']);
    }
    // They stand for any text in a search of SQLite, but not here.
    for (const query of ['%%', '__', '5_', '%5']) expect(titles(query), query).toEqual([]);
    expect(search('? !')).toEqual({ terms: [], conversations: [], more: false });
  });

  it('leaves out what is in every text', () => {
    expect(readSearchTerms('a street  party? Street')).toEqual(['street', 'party']);
    expect(readSearchTerms('„große Feier“ (Zelt)')).toEqual(['große Feier', 'Zelt']);
  });
});

describe('keeping up', () => {
  it('finds everything that was there before the search', () => {
    const old = path.join(dir, 'old-migrations');
    fs.mkdirSync(old);
    for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '008')) {
      fs.copyFileSync(path.join(MIGRATIONS, file), path.join(old, file));
    }
    open(old);
    // As plain SQL, because the repository already knows the columns of later versions.
    const id = 'old';
    client.run('INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, 1, 1)', id, 'Street party');
    ask(id, 'Who brings the tent?');
    answer(id, 'The neighbours bring the tent.');
    const before = [client.all('SELECT * FROM threads'), client.all('SELECT * FROM messages')];
    client.close();

    open();
    const [threads, messages] = before;
    expect(client.all('SELECT * FROM threads')).toMatchObject(threads!);
    expect(client.all('SELECT * FROM messages')).toEqual(messages!.map((message) => ({ ...message, typed: 0 })));
    expect(search('tent').conversations).toMatchObject([{ title: 'Street party', hits: { length: 2 } }]);
    checkIndex();
  });

  it('adds an answer when it is finished, and follows every later change', () => {
    open();
    const id = thread('Party');
    const message = repo.createMessage({ threadId: id, role: 'assistant', kind: 'reply', agentId: 'grok', status: 'streaming' });
    repo.appendDeltaBatch([{ messageId: message.id, contentDelta: 'A tent and' }]);
    expect(titles('tent')).toEqual([]);
    repo.finalizeMessage(message.id, { status: 'completed', content: 'A tent and a table.' });
    expect(titles('table')).toEqual(['Party']);
    repo.finalizeMessage(message.id, { status: 'completed', content: 'Just chairs.' });
    expect([titles('table'), titles('chairs')]).toEqual([[], ['Party']]);
    checkIndex();

    const cutShort = repo.createMessage({ threadId: id, role: 'assistant', kind: 'reply', agentId: 'grok', status: 'streaming' });
    repo.appendDeltaBatch([{ messageId: cutShort.id, contentDelta: 'Half a lantern' }]);
    client.run("UPDATE messages SET status = 'interrupted' WHERE id = ?", cutShort.id);
    expect(titles('lantern')).toEqual(['Party']);
  });

  it('forgets a deleted conversation, also in the file itself', async () => {
    open();
    const [kept, once, step] = ['Kept', 'At once', 'Step by step'].map(thread);
    for (const id of [once!, step!]) {
      ask(id, 'Zebraquilt and wobblefjord');
      answer(id, 'Zebraquilt again');
    }
    ask(kept!, 'Something else');
    repo.deleteThread(once!);
    expect(titles('zebraquilt')).toEqual(['Step by step']);
    await removeFromSearch(client, step!);
    expect(titles('zebraquilt')).toEqual([]);
    repo.deleteThread(step!);
    expect(titles('something')).toEqual(['Kept']);
    checkIndex();

    client.checkpoint('TRUNCATE');
    const file = fs.readFileSync(dbPath);
    for (const trace of ['zebraquilt', 'Zebraquilt', 'zeb', 'fjo']) expect(file.includes(trace), trace).toBe(false);
  });

  it('finds a conversation again that stayed because the app was ended while it was deleted', async () => {
    open();
    const id = thread('Party');
    const cake = ask(id, 'Who bakes the cake?');
    answer(id, '');
    ask(thread('Holiday'), 'Which tent for the rain?');
    await removeFromSearch(client, id);
    expect(titles('cake')).toEqual([]);

    client.close();
    open();
    const start = () => reconcileOnBoot(repo, new ThreadEventBus(repo), createLogger('error'), 'boot');
    await start();
    expect(search('cake').conversations[0]!.hits.map((h) => h.messageId)).toEqual([cake]);
    await start();
    expect(client.all('SELECT * FROM search_entries')).toHaveLength(2);
    checkIndex();
  });

  it('still finds the right message in a copy of the database', () => {
    open();
    const gone = thread('Gone');
    for (let i = 0; i < 5; i += 1) ask(gone, `Number ${i}`);
    const id = thread('Party');
    const tent = ask(id, 'Who brings the tent?');
    const cake = ask(id, 'Who bakes the cake?');
    repo.deleteThread(gone);
    const copy = path.join(dir, 'copy.db');
    backupDatabase(client.db, copy);
    client.close();

    dbPath = copy;
    open();
    expect(search('tent').conversations[0]!.hits.map((h) => h.messageId)).toEqual([tent]);
    expect(search('cake').conversations[0]!.hits.map((h) => h.messageId)).toEqual([cake]);
    repo.deleteThread(id);
    checkIndex();
  });
});

describe('the excerpt', () => {
  const FILLER = 'Nothing to see in this sentence. '.repeat(20);

  it('shows the words where most of them stand together', () => {
    const text = `${FILLER}The tent is here. ${FILLER}## Costs\n\n- The **tent** costs [90 euros](https://example.com/a) a day.\n${FILLER}`;
    const excerpt = makeExcerpt(text, ['tent', 'euros']);
    expect(excerpt).toContain('Costs The tent costs 90 euros a day.');
    expect(excerpt).toMatch(/^….*…$/);
    expect(excerpt.length).toBeLessThan(170);
  });

  it('does not show the labels that agents know each other by', () => {
    open();
    const id = thread('Holiday');
    repo.createMessage({
      threadId: id,
      role: 'assistant',
      kind: 'critique',
      agentId: 'grok',
      content: 'The boat in proposal_B is too small.',
    });
    expect(search('boat').conversations[0]!.hits[0]!.excerpt).toBe('The boat in Proposal B is too small.');
  });

  it('is the beginning when the words are only in an address', () => {
    expect(makeExcerpt(`Start here. [Link](https://example.com/tent) ${FILLER}`, ['tent'])).toMatch(/^Start here\. Link/);
  });

  it('knows where the words are, whatever their spelling', () => {
    const mark = (text: string, terms: string[]) => findTerms(text, terms).map(([start, end]) => text.slice(start, end));
    expect(mark('Überraschung für über 80', ['uber'])).toEqual(['Über', 'über']);
    expect(mark('U\u0308ber İstanbul 🎉 Party', ['uber', 'party'])).toEqual(['U\u0308ber', 'Party']);
    expect(mark('streetparty', ['street', 'tpar'])).toEqual(['streetpar']);
  });
});

describe('through the app', () => {
  it('answers a search, and finds a conversation until it is deleted', async () => {
    const e = await bootEngine();
    const { id } = e.thread({ title: 'Street party' });
    const run = await e.start(id, 'collaborate');
    await e.finish(run.id);
    const find = async (query: string) =>
      (await e.api<ReturnType<typeof search>>(`/api/search?q=${encodeURIComponent(query)}`)).body;

    expect((await find('user_prompt plan')).conversations).toMatchObject([{ threadId: id, hits: [{ role: 'user' }] }]);
    expect((await find('merged answer')).conversations[0]!.hits).toMatchObject([{ kind: 'team_converge', excerpt: 'MERGED ANSWER' }]);
    expect(await find('"')).toEqual({ terms: [], conversations: [], more: false });
    expect((await e.api(`/api/threads/${id}`, 'DELETE')).status).toBe(200);
    expect((await find('merged')).conversations).toEqual([]);
  });
});
