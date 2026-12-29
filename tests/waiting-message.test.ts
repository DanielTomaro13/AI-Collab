import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { DbClient } from '../src/server/db/client.js';
import type { ProviderId, RunRecord } from '../src/shared/types.js';
import type { MessageForLater, WaitingMessage } from '../src/shared/waiting.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

type Server = Awaited<ReturnType<typeof bootEngine>>;
type Reply = { waiting: WaitingMessage | null; error?: { message: string } };

const later = (overrides: Record<string, unknown> = {}) => ({
  id: 'wait-1',
  content: 'And now in English',
  mode: 'parallel',
  routing: 'manual',
  selectedAgents: ['claude'],
  quality: 'fast',
  waitsFor: 'answer',
  ...overrides,
});

const queue = (t: Server, threadId: string, body: Record<string, unknown> = {}) =>
  t.api<Reply>(`/api/threads/${threadId}/waiting`, 'POST', later(body));
const shown = async (t: Server, threadId: string) =>
  (await t.api<Reply>(`/api/threads/${threadId}/waiting`)).body.waiting;
const sentRun = (t: Server, threadId: string, id = 'wait-1') =>
  t.server.repo.getRunByIdempotencyKey(threadId, id);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An answer that is being written until `finish` is called. */
async function writing(t: Server, threadId: string): Promise<{ run: RunRecord; finish: () => void }> {
  let finish = () => {};
  const held = new Promise<void>((resolve) => (finish = resolve));
  // The prompt of a later answer has the first question in it as well.
  t.h.before = ({ phase, prompt }) =>
    phase === 'direct' && prompt.includes('FIRST') && !prompt.includes('And now in English') ? held : undefined;
  const run = await t.start(threadId, 'parallel', { content: 'FIRST question', selectedAgents: ['claude'] });
  return { run, finish };
}

function limit(t: Server, agent: ProviderId, forMs: number): void {
  t.server.adapters.getCircuitBreaker().recordQuotaCap(agent, Date.now() + forMs, { mode: 'mock' });
}

async function untilUnsent(t: Server, threadId: string): Promise<string> {
  for (let i = 0; i < 400; i += 1) {
    const problem = (await shown(t, threadId))?.problem;
    if (problem) return problem;
    await pause(10);
  }
  throw new Error('The message still waits.');
}

afterEach(closeAll);

const textFile = (filename: string, text: string) => ({
  filename,
  mimeType: 'text/plain',
  sizeBytes: Buffer.byteLength(text),
  dataBase64: Buffer.from(text).toString('base64'),
});

describe('text files of a message that waits', () => {
  it('reach the agents when it is sent, and costs nothing extra', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    const first = await writing(t, thread.id);
    const reply = await queue(t, thread.id, { attachments: [textFile('list.csv', 'apples;3')] });
    expect(reply.body.waiting).toMatchObject({ pictures: 0, files: 1 });
    first.finish();
    await t.finish(first.run.id);
    for (let i = 0; i < 400 && !sentRun(t, thread.id); i += 1) await pause(10);
    await t.finish(sentRun(t, thread.id)!.id);
    const call = t.of('direct', 'claude').at(-1)!;
    expect(call.prompt).toContain('apples;3');
    expect(call.req.attachments).toBeUndefined();
  });

  it.each(['block', 'redact'])('are checked for keys before they are stored (%s)', async (mode) => {
    const t = await bootEngine({ env: { SECRET_GUARD_MODE: mode } });
    const thread = t.openThread();
    const first = await writing(t, thread.id);
    const key = `sk-ant-${'a1B2'.repeat(8)}`;
    const { status } = await queue(t, thread.id, { attachments: [textFile('notes.txt', `my key is ${key}`)] });
    const row = t.server.repo.db.get<{ input_json: string }>('SELECT input_json FROM waiting_messages');
    if (mode === 'block') {
      expect(status).toBe(422);
      expect(row).toBeUndefined();
    } else {
      const { attachments } = JSON.parse(row!.input_json) as MessageForLater;
      const text = Buffer.from(attachments![0]!.dataBase64, 'base64').toString();
      expect(text).toContain('my key is');
      expect(text).not.toContain(key);
    }
    first.finish();
    await t.finish(first.run.id);
  });
});

it.each(['block', 'redact'])('the text of a message for later is checked for keys before it is stored (%s)', async (mode) => {
  const t = await bootEngine({ env: { SECRET_GUARD_MODE: mode } });
  const thread = t.thread();
  const first = await writing(t, thread.id);
  const key = `sk-ant-${'a1B2'.repeat(8)}`;
  const { status } = await queue(t, thread.id, { content: `Use ${key} please` });
  const rows = JSON.stringify(t.server.repo.db.all('SELECT * FROM waiting_messages'));
  expect(rows).not.toContain(key);
  expect([status, rows.includes('Use ')]).toEqual(mode === 'block' ? [422, false] : [202, true]);
  first.finish();
  await t.finish(first.run.id);
});

describe('a message that waits for the answer before it', () => {
  it('is sent once when the answer is done, with what was chosen for it', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    const first = await writing(t, thread.id);
    const reply = await queue(t, thread.id, {
      mode: 'council',
      quality: 'deep',
      selectedAgents: ['grok', 'antigravity'],
      attachments: [{ filename: 'a.png', mimeType: 'image/png', sizeBytes: 70, dataBase64: PNG }],
    });
    expect(reply.status).toBe(202);
    expect(reply.body.waiting).toEqual({
      id: 'wait-1',
      text: 'And now in English',
      pictures: 1,
      files: 0,
      waitsFor: 'answer',
      agents: [],
      untilMs: null,
      problem: null,
    });
    // Another device that opens the conversation sees the same line, without the picture itself.
    const other = await t.api<Reply>(`/api/threads/${thread.id}`);
    expect(other.body.waiting).toEqual(reply.body.waiting);
    await pause(1200);
    expect(sentRun(t, thread.id)).toBeUndefined();

    first.finish();
    const run = await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    expect(run).toMatchObject({ mode: 'council', quality: 'deep', selectedAgents: ['grok', 'antigravity'] });
    expect(run.configSnapshot.access).toMatchObject({ web: true, projectName: 'Corner shop' });
    expect(t.server.repo.listAttachmentsByMessage(run.triggerMsgId!)).toHaveLength(1);
    await t.finish(run.id);
    await pause(1200);
    expect(await shown(t, thread.id)).toBeNull();
    expect(t.server.repo.listRuns(thread.id, -1)).toHaveLength(2);
  });

  it('is never sent twice: not by a repeated tap, and not after a stop in the wrong moment', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    expect((await queue(t, thread.id)).body.waiting?.id).toBe('wait-1');
    const [row] = t.server.repo.db.all<Record<string, string>>('SELECT * FROM waiting_messages');
    first.finish();
    const run = await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    await t.finish(run.id);
    await t.waitFor(() => t.server.repo.db.all('SELECT 1 FROM waiting_messages').length === 0, 'the line to go');

    expect((await queue(t, thread.id)).body.waiting).toBeNull();
    // As it is when the server stops after sending the message and before removing it.
    const columns = Object.keys(row!);
    t.server.repo.db.run(
      `INSERT INTO waiting_messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      ...Object.values(row!),
    );
    const again = await bootEngine({ root: t.root });
    await again.waitFor(
      () => again.server.repo.db.all('SELECT 1 FROM waiting_messages').length === 0,
      'the line to go',
    );
    expect(again.server.repo.listRuns(thread.id, -1)).toHaveLength(2);
  });

  it('is sent when there is room on the disk again, and holds up no other conversation', async () => {
    const t = await bootEngine();
    const [full, other] = [t.thread(), t.thread()];
    limit(t, 'claude', 1500);
    for (const { id } of [full, other]) await queue(t, id, { waitsFor: 'agents', agents: ['claude'] });
    const { db } = t.server.repo;
    const noRoom = (what: string, when: string) =>
      db.exec(`CREATE TEMP TRIGGER full_${what.split(' ')[0]} BEFORE ${what} WHEN ${when} = '${full.id}'
               BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    noRoom('INSERT ON runs', 'new.thread_id');
    noRoom('UPDATE ON waiting_messages', 'old.thread_id');

    await t.waitFor(() => sentRun(t, other.id), 'the message of the other conversation');
    expect(sentRun(t, full.id)).toBeUndefined();
    db.exec('DROP TRIGGER full_INSERT; DROP TRIGGER full_UPDATE');
    await t.waitFor(() => sentRun(t, full.id), 'the message to be sent');
  });

  it('is tried less often while the disk stays full', async () => {
    const t = await bootEngine();
    const { db } = t.server.repo;
    for (const what of ['INSERT ON runs', 'UPDATE ON waiting_messages']) {
      db.exec(`CREATE TEMP TRIGGER full_${what.split(' ')[0]} BEFORE ${what}
               BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    }
    const { engine } = t.server;
    const startRun = engine.startRun.bind(engine);
    const tries: number[] = [];
    engine.startRun = (options) => {
      tries.push(Date.now());
      return startRun(options);
    };
    await queue(t, t.thread().id);
    await t.waitFor(() => tries.length === 2, 'the second try');
    expect(tries[1]! - tries[0]!).toBeGreaterThan(1900);
  });

  it('is sent once and keeps its picture when the disk is full right after it was sent', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const { db } = t.server.repo;
    for (const what of ['UPDATE', 'DELETE']) {
      db.exec(`CREATE TEMP TRIGGER full_${what} BEFORE ${what} ON waiting_messages
               BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    }
    await queue(t, thread.id, {
      attachments: [{ filename: 'a.png', mimeType: 'image/png', sizeBytes: 70, dataBase64: PNG }],
    });
    const run = await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    await t.finish(run.id);
    db.exec('DROP TRIGGER full_UPDATE; DROP TRIGGER full_DELETE');
    await t.waitFor(() => db.all('SELECT 1 FROM waiting_messages').length === 0, 'the line to go');
    expect(t.server.repo.listRuns(thread.id, -1)).toHaveLength(1);
    const [picture] = t.server.repo.listAttachmentsByMessage(run.triggerMsgId!);
    expect(fs.existsSync(picture!.storagePath)).toBe(true);
  });

  it('survives a restart', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    limit(t, 'claude', 2500);
    await queue(t, thread.id, { waitsFor: 'agents', agents: ['claude'] });
    await t.close();

    const again = await bootEngine({ root: t.root });
    expect(await shown(again, thread.id)).toMatchObject({ text: 'And now in English', problem: null });
    const run = await again.waitFor(() => sentRun(again, thread.id), 'the message to be sent');
    expect((await again.finish(run.id)).status).toBe('completed');
  });

  it('is sent once when the answer before it was cut off by a restart', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    // The first server still runs, as if it had been cut off in the middle, and looks as well.
    const again = await bootEngine({ root: t.root });
    expect(again.server.repo.getRun(first.run.id)?.status).toBe('interrupted');
    const run = await again.waitFor(() => sentRun(again, thread.id), 'the message to be sent');
    await again.waitFor(() => again.server.repo.getRun(run.id)?.finishedAt, 'its answer');
    await pause(1200);
    expect(again.server.repo.listRuns(thread.id, -1)).toHaveLength(2);
    expect(await shown(again, thread.id)).toBeNull();
    first.finish();
  });

  it('can be taken back with everything in it, and only one waits at a time', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    const attachments = [{ filename: 'a.png', mimeType: 'image/png', sizeBytes: 70, dataBase64: PNG }];
    await queue(t, thread.id, { attachments });
    const second = await queue(t, thread.id, { id: 'wait-2' });
    expect(second.status).toBe(409);
    expect(second.body.error?.message).toBe(
      'Another message waits here already. Change or cancel that one first.',
    );

    const url = `/api/threads/${thread.id}/waiting/wait-1`;
    const taken = await t.api<{ message: MessageForLater }>(url, 'DELETE');
    expect(taken.body.message).toMatchObject({ content: 'And now in English', attachments });
    expect((await t.api(url, 'DELETE')).status).toBe(409);
    first.finish();
    await t.finish(first.run.id);
    await pause(1200);
    expect(sentRun(t, thread.id)).toBeUndefined();
    // The events say that something changed, never what was written.
    const updates = t.server.repo.getEventsAfter(thread.id, 0).filter((e) => e.type === 'waiting.updated');
    expect(updates.map((e) => e.payload)).toEqual([{}, {}]);
  });

  it('cannot be taken back in the moment it is sent, so that the question is not there twice', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    const { engine } = t.server;
    const startRun = engine.startRun.bind(engine);
    let taken = 0;
    engine.startRun = async (options) => {
      taken = (await t.api(`/api/threads/${thread.id}/waiting/wait-1`, 'DELETE')).status;
      return startRun(options);
    };
    first.finish();
    await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    expect(taken).toBe(409);
  });

  it('is not sent when it was taken back while the agents were asked whether they are ready', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    const { adapters } = t.server;
    const getHealth = adapters.getHealth.bind(adapters);
    let taken = 0;
    adapters.getHealth = async (agent, fresh) => {
      if (fresh && !taken) taken = (await t.api(`/api/threads/${thread.id}/waiting/wait-1`, 'DELETE')).status;
      return getHealth(agent, fresh);
    };
    first.finish();
    await t.waitFor(() => taken, 'the message to be taken back');
    await pause(1200);
    expect(taken).toBe(200);
    expect(sentRun(t, thread.id)).toBeUndefined();
  });

  it('goes on waiting for the agent when that one is at its limit by then', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    limit(t, 'claude', 1500);
    await queue(t, thread.id);
    await t.waitFor(
      () => t.server.repo.db.get("SELECT 1 FROM waiting_messages WHERE waits_for = 'agents'"),
      'the new line',
    );
    const line = await shown(t, thread.id);
    expect(line).toMatchObject({ waitsFor: 'agents', agents: ['claude'], problem: null });
    expect(line!.untilMs).toBeGreaterThan(Date.now());
    const run = await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    expect(run.selectedAgents).toEqual(['claude']);
  });
});

describe('a message that waits for a limit', () => {
  it('is sent when the agent is back, and never over the paid API', async () => {
    const t = await bootEngine({ env: { AUTO_API_FALLBACK: 'true' } });
    // Without a title of its own, so that an agent writes one after the answer.
    const thread = t.thread({ title: 'New Conversation' });
    limit(t, 'claude', 1200);
    const turns: Array<{ provider: ProviderId; noAutoApi: boolean }> = [];
    const { adapters } = t.server;
    const stream = adapters.streamTurn.bind(adapters);
    adapters.streamTurn = (opts) => {
      turns.push({ provider: opts.request.provider, noAutoApi: opts.noAutoApi === true });
      return stream(opts);
    };
    const { body } = await queue(t, thread.id, { waitsFor: 'agents', agents: ['claude'] });
    expect(body.waiting).toMatchObject({ waitsFor: 'agents', agents: ['claude'] });
    expect(turns).toEqual([]);

    const run = await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    expect(adapters.peekCircuit('claude').state).toBe('closed');
    expect((await t.finish(run.id)).status).toBe('completed');
    await t.waitFor(() => turns.length === 2, 'the title');
    expect(turns).toEqual([
      { provider: 'claude', noAutoApi: true },
      { provider: 'claude', noAutoApi: true },
    ]);
  });

  it('with Auto, waits only until the first agent is back', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    for (const agent of ['antigravity', 'claude', 'codex'] as const) limit(t, agent, 3_600_000);
    limit(t, 'grok', 1800);
    await queue(t, thread.id, { routing: 'auto', mode: undefined, selectedAgents: undefined });
    await t.waitFor(
      () => t.server.repo.db.get("SELECT 1 FROM waiting_messages WHERE waits_for = 'agents'"),
      'the new line',
    );
    expect(await shown(t, thread.id)).toMatchObject({ agents: ['grok'] });
    const run = await t.waitFor(() => sentRun(t, thread.id), 'the message to be sent');
    expect(run.selectedAgents).toEqual(['grok']);
  });
});

describe('a message that cannot be sent', () => {
  it('stays as a note when the agent is signed out, and tells the owner', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    (t.server.adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({ authStatus: 'expired' });
    first.finish();
    expect(await untilUnsent(t, thread.id)).toBe('Claude is signed out.');
    // Signing in again does not send it any more.
    (t.server.adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({ authStatus: 'ok' });
    await pause(1200);
    expect(sentRun(t, thread.id)).toBeUndefined();
    const taken = await t.api<{ message: MessageForLater }>(`/api/threads/${thread.id}/waiting/wait-1`, 'DELETE');
    expect(taken.body.message.content).toBe('And now in English');
  });

  it('is not sent in an archived conversation, and goes away with a deleted one', async () => {
    const t = await bootEngine();
    const archived = t.thread();
    limit(t, 'claude', 1500);
    await queue(t, archived.id, { waitsFor: 'agents', agents: ['claude'] });
    await t.api(`/api/threads/${archived.id}`, 'PATCH', { archived: true });
    expect(await untilUnsent(t, archived.id)).toBe('This conversation was archived.');
    expect((await queue(t, archived.id, { id: 'wait-2' })).status).toBe(409);

    const deleted = t.thread();
    await queue(t, deleted.id, { waitsFor: 'agents', agents: ['claude'] });
    await t.api(`/api/threads/${deleted.id}`, 'DELETE');
    expect(t.server.repo.db.all('SELECT 1 FROM waiting_messages WHERE problem IS NULL')).toEqual([]);
  });

  it.each([
    ['the web was switched off', 'The web was switched off for this conversation.'],
    ['no folder was chosen', 'The folder of this conversation was changed.'],
    ['another folder was chosen', 'The folder of this conversation was changed.'],
    ['the agent may do less', 'Claude may do less now than when you wrote this.'],
    ['the folder is gone', 'The folder is not there any more.'],
  ])('is not sent when %s', async (what, problem) => {
    const t = await bootEngine();
    const thread = t.openThread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    if (what.includes('web')) await t.api(`/api/threads/${thread.id}`, 'PATCH', { webAccess: false });
    if (what.includes('chosen')) {
      const other = path.join(t.root, 'other');
      fs.mkdirSync(other);
      const workspaceId = what.includes('another') ? t.server.repo.createProject({ name: 'Other', path: other }).id : null;
      expect((await t.api(`/api/threads/${thread.id}`, 'PATCH', { workspaceId })).status).toBe(200);
    }
    if (what.includes('less')) t.server.repo.setAccessLimit('claude', { web: true, files: false, changes: false });
    if (what.includes('gone')) fs.rmSync(t.projectDir, { recursive: true });
    first.finish();
    expect(await untilUnsent(t, thread.id)).toBe(problem);
    expect(sentRun(t, thread.id)).toBeUndefined();
  });

  it('is not sent when it would cost money that it did not cost before', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const first = await writing(t, thread.id);
    await queue(t, thread.id);
    t.server.adapters.getConfiguredTransport = () => 'api';
    first.finish();
    expect(await untilUnsent(t, thread.id)).toBe('Claude would cost money now.');
  });

  it('is not sent after an older backup was restored', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    limit(t, 'claude', 3_600_000);
    await queue(t, thread.id, { waitsFor: 'agents', agents: ['claude'] });
    const dataDir = path.join(t.root, 'app/data');
    const backup = path.join(t.root, 'backup.db');
    t.server.repo.db.exec(`VACUUM INTO '${backup}'`);
    await t.close();

    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/restore-db.ts', '--from', backup, '--yes'], {
      env: { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: t.root, TMPDIR: t.root, PORT: '0', AI_COLLAB_DATA_DIR: dataDir },
    });
    const restored = new DbClient(t.server.config.paths.dbPath);
    expect(restored.all('SELECT id, problem FROM waiting_messages')).toEqual([
      { id: 'wait-1', problem: 'An older backup was restored.' },
    ]);
    restored.close();
  });
});
