import { randomBytes } from 'node:crypto';
import { MACHINE_LIMITS, type GivenFile, type MachineSize, type MachineStep, type MachineTool, type MadeFile, type StepState, type ThreadMachine } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';

/** The machine of one conversation. */
export interface MachineRecord {
  id: string;
  /** Null: its conversation is deleted, so it has to go as well. */
  threadId: string | null;
  /** Of the conversation. */
  title: string;
  /** What its place calls it. Null: it is made with the next question. */
  ref: string | null;
  size: MachineSize | null;
  bytes: number;
  sentBytes: number;
  madeAt: number;
  usedAt: number;
}

export interface NewStep {
  machineId: string;
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
  tool: MachineTool;
  why: string;
  command: string;
}

/** `stored`: the name of the copy in the folder of the conversation in data/made. Null: it is only in the machine. */
export interface MadeRecord extends MadeFile {
  threadId: string;
  stored: string | null;
}
export interface NewMade {
  machineId: string;
  threadId: string;
  runId: string;
  messageId: string;
  name: string;
  bytes: number;
  digest: string | null;
  stored: string | null;
}

export interface NewAnswer {
  machineId: string;
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
}

type MachineRow = Omit<MachineRecord, 'size'> & { size: string | null };
type MadeRow = Omit<MadeRecord, 'isHere'>;

const MACHINE = `SELECT m.id, m.thread_id AS threadId, COALESCE(t.title, '') AS title, m.ref, m.size_json AS size, m.bytes,
  m.sent_bytes AS sentBytes, m.made_at AS madeAt, m.used_at AS usedAt FROM machines m LEFT JOIN threads t ON t.id = m.thread_id`;
const STEP = `SELECT id, message_id AS messageId, agent_id AS agent, tool, why, command, state, exit_code AS exitCode, tail,
  started_at AS startedAt, ended_at AS endedAt FROM machine_steps`;
const MADE = `SELECT id, thread_id AS threadId, message_id AS messageId, name, bytes, stored, made_at AS madeAt FROM made_files`;

const GIVEN = 'SELECT id, message_id AS messageId, name, bytes FROM given_files';

const DAY = 24 * 60 * 60_000;

const toMachine = (row: MachineRow): MachineRecord => ({ ...row, size: row.size ? (JSON.parse(row.size) as MachineSize) : null });
const toMade = (row: MadeRow): MadeRecord => ({ ...row, isHere: row.stored !== null });
/** What a screen gets of it. */
export const shownMade = ({ threadId: _thread, stored: _stored, ...file }: MadeRecord): MadeFile => file;

const newId = (kind: 'w' | 'f' | 'g'): string => `${kind}_${randomBytes(9).toString('hex')}`;

/** At most so many bytes, from the beginning or from the end, and no half character. */
export function cut(text: string, bytes: number, keep: 'start' | 'end'): string {
  const all = Buffer.from(text);
  if (all.length <= bytes) return text;
  const part = keep === 'start' ? all.subarray(0, bytes) : all.subarray(all.length - bytes);
  return part.toString('utf8').replace(keep === 'start' ? /\uFFFD+$/ : /^\uFFFD+/, '');
}

/** The machines, what was done in them, and what came out. Which of them is awake, only the holder knows. */
export class MachineStore {
  constructor(private readonly db: DbClient) {}

  // Machines

  list(): MachineRecord[] {
    return this.db.all<MachineRow>(`${MACHINE} ORDER BY m.used_at DESC, m.id`).map(toMachine);
  }

  get(id: string): MachineRecord | null {
    const row = this.db.get<MachineRow>(`${MACHINE} WHERE m.id = ?`, id);
    return row ? toMachine(row) : null;
  }

  ofThread(threadId: string): MachineRecord | null {
    const row = this.db.get<MachineRow>(`${MACHINE} WHERE m.thread_id = ?`, threadId);
    return row ? toMachine(row) : null;
  }

  /** The one of this conversation. A new one gets the mark of the set-up into its name, and is made when it is first used. */
  claim(threadId: string, tag: string, now: number): MachineRecord {
    return this.db.transaction(() => {
      this.db.run(
        'INSERT INTO machines (id, thread_id, made_at, used_at) VALUES (?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING',
        `${tag}-${randomBytes(6).toString('hex')}`, threadId, now, now,
      );
      return this.ofThread(threadId)!;
    });
  }

  made(id: string, ref: string, size: MachineSize, now: number): void {
    this.db.run(
      'UPDATE machines SET ref = ?, size_json = ?, bytes = 0, sent_bytes = 0, made_at = ?, used_at = ? WHERE id = ?',
      ref, JSON.stringify(size), now, now, id,
    );
  }

  /** It is gone, and the conversation gets a new one with its next question. */
  unmade(id: string): void {
    this.db.run('UPDATE machines SET ref = NULL, size_json = NULL, bytes = 0, sent_bytes = 0 WHERE id = ?', id);
  }

  forget(id: string): void {
    this.db.run('DELETE FROM machines WHERE id = ?', id);
  }

  used(id: string, now: number): void {
    this.db.run('UPDATE machines SET used_at = ? WHERE id = ?', now, id);
  }

  measured(id: string, bytes: number): void {
    this.db.run('UPDATE machines SET bytes = ? WHERE id = ?', bytes, id);
  }

  /** What has left it since the last look, and during which answer. */
  sent(id: string, more: number, messageId: string | null): void {
    this.db.transaction(() => {
      this.db.run('UPDATE machines SET sent_bytes = sent_bytes + ? WHERE id = ?', more, id);
      if (messageId) this.db.run('UPDATE machine_answers SET sent_bytes = COALESCE(sent_bytes, 0) + ? WHERE message_id = ?', more, messageId);
    });
  }

  // The switch of a conversation

  /** What never goes together with a workspace is not chosen any more once that is on. */
  switchThread(threadId: string, machine: ThreadMachine): void {
    const without = machine.isOn ? ', workspace_id = NULL, change_files = 0, connections_json = NULL' : '';
    this.db.run(`UPDATE threads SET machine_json = ?${without} WHERE id = ?`, JSON.stringify(machine), threadId);
  }

  /** Null: it was never switched on there. */
  switchOf(threadId: string): ThreadMachine | null {
    const json = this.db.get<{ json: string | null }>('SELECT machine_json AS json FROM threads WHERE id = ?', threadId)?.json;
    return json ? (JSON.parse(json) as ThreadMachine) : null;
  }

  // Answers

  /** A second try of the same message goes on with the same row. */
  answerBegins(o: NewAnswer, now: number): void {
    this.db.run(
      `INSERT INTO machine_answers (message_id, thread_id, run_id, machine_id, agent_id, started_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (message_id) DO UPDATE SET machine_id = excluded.machine_id, agent_id = excluded.agent_id, ended_at = NULL`,
      o.messageId, o.threadId, o.runId, o.machineId, o.agent, now,
    );
  }

  answerEnds(messageId: string, now: number): void {
    this.db.run('UPDATE machine_answers SET ended_at = ? WHERE message_id = ?', now, messageId);
  }

  /** Whether anything was ever done in a workspace of this conversation. */
  wasUsedIn(threadId: string): boolean {
    return this.db.get('SELECT 1 FROM machine_answers WHERE thread_id = ? LIMIT 1', threadId) !== undefined;
  }

  /** Null: this answer had no workspace. */
  answer(messageId: string): { threadId: string; sentBytes: number | null } | null {
    return this.db.get<{ threadId: string; sentBytes: number | null }>(
      'SELECT thread_id AS threadId, sent_bytes AS sentBytes FROM machine_answers WHERE message_id = ?', messageId,
    ) ?? null;
  }

  // Steps

  startStep(o: NewStep, now: number): MachineStep {
    const id = newId('w');
    this.db.run(
      `INSERT INTO machine_steps (id, machine_id, thread_id, run_id, message_id, agent_id, tool, why, command, state, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      id, o.machineId, o.threadId, o.runId, o.messageId, o.agent, o.tool, o.why.slice(0, MACHINE_LIMITS.whyChars),
      cut(o.command, MACHINE_LIMITS.stepTailBytes, 'start'), now,
    );
    return this.step(id)!;
  }

  /** The first end counts. Null: it had ended before. */
  endStep(id: string, o: { state: Exclude<StepState, 'running'>; exitCode?: number | null; tail?: string }, now: number): MachineStep | null {
    const { changes } = this.db.run(
      `UPDATE machine_steps SET state = ?, exit_code = ?, tail = ?, ended_at = ? WHERE id = ? AND state = 'running'`,
      o.state, o.exitCode ?? null, cut(o.tail ?? '', MACHINE_LIMITS.stepTailBytes, 'end'), now, id,
    );
    return Number(changes) > 0 ? this.step(id) : null;
  }

  step(id: string): MachineStep | null {
    return this.db.get<MachineStep>(`${STEP} WHERE id = ?`, id) ?? null;
  }

  stepsOf(messageId: string): MachineStep[] {
    return this.db.all<MachineStep>(`${STEP} WHERE message_id = ? ORDER BY started_at, rowid`, messageId);
  }

  /** The newest first. */
  lastSteps(machineId: string, most: number): MachineStep[] {
    return this.db.all<MachineStep>(`${STEP} WHERE machine_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`, machineId, most);
  }

  /** What a machine had begun when it went off. Nobody saw the end. */
  leaveSteps(machineId: string | null, state: 'stopped' | 'unknown', now: number): MachineStep[] {
    const open = this.db.all<{ id: string }>(
      `SELECT id FROM machine_steps WHERE state = 'running' ${machineId === null ? '' : 'AND machine_id = ?'}`, ...(machineId === null ? [] : [machineId]),
    );
    return open.flatMap(({ id }) => this.endStep(id, { state }, now) ?? []);
  }

  threadOfStep(id: string): string | null {
    return this.db.get<{ threadId: string }>('SELECT thread_id AS threadId FROM machine_steps WHERE id = ?', id)?.threadId ?? null;
  }

  forgetOldSteps(now: number): number {
    const before = now - MACHINE_LIMITS.keepStepsDays * DAY;
    return Number(this.db.run(`DELETE FROM machine_steps WHERE started_at < ? AND state <> 'running'`, before).changes);
  }

  // Files for the workspace

  addGiven(o: { id: string; threadId: string; name: string; bytes: number }, now: number): GivenFile {
    this.db.run('INSERT INTO given_files (id, thread_id, name, bytes, given_at) VALUES (?, ?, ?, ?, ?)', o.id, o.threadId, o.name, o.bytes, now);
    return { id: o.id, messageId: null, name: o.name, bytes: o.bytes };
  }

  static newGivenId = (): string => newId('g');

  /** In the order in which they came, also those that are not sent yet. */
  givenIn(threadId: string): GivenFile[] {
    return this.db.all<GivenFile>(`${GIVEN} WHERE thread_id = ? ORDER BY given_at, rowid`, threadId);
  }

  /** They go with this message. False: one of them is not there any more, or was sent before. */
  sendGiven(threadId: string, messageId: string, ids: readonly string[]): boolean {
    return ids.every((id) => Number(this.db.run(
      'UPDATE given_files SET message_id = ? WHERE id = ? AND thread_id = ? AND message_id IS NULL', messageId, id, threadId,
    ).changes) > 0);
  }

  /** Those that were never sent: one of them, or all that came before then. */
  dropGiven(o: { id: string; threadId: string } | { before: number }): { id: string; threadId: string }[] {
    const [where, ...values] = 'id' in o ? ['id = ? AND thread_id = ?', o.id, o.threadId] : ['given_at < ?', o.before];
    return this.db.all(`DELETE FROM given_files WHERE message_id IS NULL AND ${where} RETURNING id, thread_id AS threadId`, ...values);
  }

  // Finished files

  addMade(o: NewMade, now: number): MadeRecord {
    const id = newId('f');
    this.db.run(
      `INSERT INTO made_files (id, thread_id, run_id, message_id, machine_id, name, bytes, digest, stored, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, o.threadId, o.runId, o.messageId, o.machineId, o.name, o.bytes, o.digest, o.stored, now,
    );
    return this.oneMade(id)!;
  }

  oneMade(id: string): MadeRecord | null {
    const row = this.db.get<MadeRow>(`${MADE} WHERE id = ?`, id);
    return row ? toMade(row) : null;
  }

  madeIn(messageId: string): MadeRecord[] {
    return this.db.all<MadeRow>(`${MADE} WHERE message_id = ? ORDER BY made_at, rowid`, messageId).map(toMade);
  }
}
