import { randomBytes } from 'node:crypto';
import { MACHINE_LIMITS, type AnswerProject, type GivenFile, type MachineEnd, type MachineSize, type MachineStep, type MachineTool, type MadeFile, type StepState, type ThreadMachine } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import type { UnseenAnswer } from './project/types.js';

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
  /** Chosen before, where the copy has the same name. */
  id?: string;
  machineId: string;
  threadId: string;
  runId: string;
  messageId: string;
  name: string;
  bytes: number;
  digest: string | null;
  stored: string | null;
}

/** A file in `results`, as it was when the app last fetched from there. */
export interface SeenResult {
  name: string;
  bytes: number;
  changedAt: number;
  /** Null: it was not fetched. */
  digest: string | null;
}

/** Something that the owner has sent in a conversation. */
export interface SentFile {
  id: string;
  messageId: string;
  name: string;
  /** Null: it was given for the workspace. Otherwise it was attached, and this is where that was stored. */
  attachedAs: string | null;
}

export interface NewAnswer {
  machineId: string;
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
  /** How the machine was right before the question: a state, `empty`, or why nobody can say. */
  before?: string | null;
  /** The project that is in the machine. */
  project?: AnswerProject | null;
}

interface AnswerRow {
  threadId: string;
  sentBytes: number | null;
  endedBy: MachineEnd | null;
  moreMade: number;
  project: AnswerProject | null;
}

/** What going back has to know of an answer. */
export interface AnswerPlace {
  messageId: string;
  machineId: string;
  runId: string;
  agent: ProviderId;
  /** How the machine was before its question: a state, `empty`, or why nobody can say. Null: nobody kept anything then. */
  before: string | null;
  takenBackAt: number | null;
  isRelay: boolean;
  hadSteps: boolean;
}

type MachineRow = Omit<MachineRecord, 'size'> & { size: string | null };
type MadeRow = Omit<MadeRecord, 'isHere'>;

const MACHINE = `SELECT m.id, m.thread_id AS threadId, COALESCE(t.title, '') AS title, m.ref, m.size_json AS size, m.bytes,
  m.sent_bytes AS sentBytes, m.made_at AS madeAt, m.used_at AS usedAt FROM machines m LEFT JOIN threads t ON t.id = m.thread_id`;
const STEP = `SELECT id, message_id AS messageId, agent_id AS agent, tool, why, command, state, exit_code AS exitCode, tail,
  started_at AS startedAt, ended_at AS endedAt FROM machine_steps`;
const ANSWER_PLACE = `SELECT a.message_id AS messageId, a.machine_id AS machineId, a.run_id AS runId, a.agent_id AS agent, a.before_state AS before,
    a.taken_back_at AS takenBackAt, COALESCE(r.mode = 'relay', 0) AS isRelay, EXISTS (SELECT 1 FROM machine_steps s WHERE s.message_id = a.message_id) AS hadSteps
  FROM machine_answers a LEFT JOIN runs r ON r.id = a.run_id`;
const toPlace = (row: Omit<AnswerPlace, 'isRelay' | 'hadSteps'> & { isRelay: number; hadSteps: number }): AnswerPlace =>
  ({ ...row, isRelay: row.isRelay === 1, hadSteps: row.hadSteps === 1 });
const MADE = `SELECT id, thread_id AS threadId, message_id AS messageId, name, bytes, stored, made_at AS madeAt FROM made_files`;

/** A message can wait for days, and its files wait with it. */
const IS_NOT_WAITING = `id NOT IN (SELECT waits.value FROM waiting_messages AS w, json_each(w.input_json, '$.givenFiles') AS waits)`;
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

  /** A new one, and nothing is in it. The way back to how it was before that stays, and with it what has left it until then. */
  made(id: string, ref: string, size: MachineSize, now: number): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM machine_files WHERE machine_id = ?', id);
      this.db.run('DELETE FROM machine_results WHERE machine_id = ?', id);
      this.db.run(
        `UPDATE machines SET ref = ?, size_json = ?, bytes = 0, sent_bytes = CASE WHEN undo_state IS NULL THEN 0 ELSE sent_bytes END,
           made_at = ?, used_at = ?, same_state = 'empty' WHERE id = ?`,
        ref, JSON.stringify(size), now, now, id,
      );
    });
  }

  /** It is gone, and the conversation gets a new one with its next question. What the owner did before with going back is over with it. */
  unmade(id: string): void {
    this.db.run(
      `UPDATE machines SET ref = NULL, size_json = NULL, bytes = 0, sent_bytes = 0,
         same_state = 'empty', undo_state = NULL, went_back_at = NULL, last_answer = NULL WHERE id = ?`,
      id,
    );
  }

  /** Its place calls it something else than the row says, as after a restore. No state is known to be what is in it. */
  moved(id: string, ref: string): void {
    this.db.run('UPDATE machines SET ref = ?, same_state = NULL, undo_state = NULL, went_back_at = NULL WHERE id = ?', ref, id);
  }

  /** Before everything that writes into it, from an AI or from the app: from now on it is like none of its states. */
  touched(id: string): void {
    this.db.run('UPDATE machines SET same_state = NULL WHERE id = ?', id);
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

  /**
   * A second try of the same message goes on with the same row, and still knows how it was before the first one. All answers of a
   * run lead back to before its question, so later ones take that over, also when nobody can say how it was.
   */
  answerBegins(o: NewAnswer, now: number): void {
    this.db.transaction(() => {
      const first = this.db.get<{ before: string | null }>(
        `SELECT before_state AS before FROM machine_answers WHERE run_id = ? AND machine_id = ? AND taken_back_at IS NULL
         ORDER BY started_at, rowid LIMIT 1`, o.runId, o.machineId,
      );
      const told = this.db.get<{ json: string | null }>('SELECT project_json AS json FROM machine_answers WHERE message_id = ?', o.messageId)?.json;
      const notes = told ? (JSON.parse(told) as AnswerProject).notes : [];
      const project = o.project ? JSON.stringify({ ...o.project, notes: [...new Set([...notes, ...o.project.notes])] }) : null;
      this.db.run(
        `INSERT INTO machine_answers (message_id, thread_id, run_id, machine_id, agent_id, started_at, before_state, builds_on, project_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT last_answer FROM machines WHERE id = ?), ?)
         ON CONFLICT (message_id) DO UPDATE SET machine_id = excluded.machine_id, agent_id = excluded.agent_id, ended_at = NULL, ended_by = NULL,
           project_json = COALESCE(excluded.project_json, project_json)`,
        o.messageId, o.threadId, o.runId, o.machineId, o.agent, now, first ? first.before : (o.before ?? null), o.machineId, project,
      );
    });
  }

  /** `by`: why the machine ended before the answer did. `more`: finished files that nobody will see a row of. */
  answerEnds(messageId: string, { by = null, more = 0 }: { by?: MachineEnd | null; more?: number }, now: number): void {
    this.db.run('UPDATE machine_answers SET ended_at = ?, ended_by = ?, more_made = ? WHERE message_id = ?', now, by, more, messageId);
  }

  /** Whether anything was ever done in a workspace of this conversation. */
  wasUsedIn(threadId: string): boolean {
    return this.db.get('SELECT 1 FROM machine_answers WHERE thread_id = ? LIMIT 1', threadId) !== undefined;
  }

  /** Null: this answer had no workspace. */
  answer(messageId: string): AnswerRow | null {
    const row = this.db.get<Omit<AnswerRow, 'project'> & { project: string | null }>(
      `SELECT thread_id AS threadId, sent_bytes AS sentBytes, ended_by AS endedBy, more_made AS moreMade, project_json AS project
       FROM machine_answers WHERE message_id = ?`,
      messageId,
    );
    return row ? { ...row, project: row.project ? (JSON.parse(row.project) as AnswerProject) : null } : null;
  }

  /** Null: this answer had no workspace. */
  placeOf(messageId: string): AnswerPlace | null {
    const row = this.db.get<Parameters<typeof toPlace>[0]>(`${ANSWER_PLACE} WHERE a.message_id = ?`, messageId);
    return row ? toPlace(row) : null;
  }

  /** The answers that a machine still has in it, the oldest first. */
  standing(machineId: string): AnswerPlace[] {
    return this.db.all<Parameters<typeof toPlace>[0]>(
      `${ANSWER_PLACE} WHERE a.machine_id = ? AND a.taken_back_at IS NULL ORDER BY a.started_at, a.rowid`, machineId,
    ).map(toPlace);
  }

  /** The newest of those that were taken back at this time. */
  lastTakenBack(machineId: string, at: number): string | null {
    return this.db.get<{ id: string }>(
      'SELECT message_id AS id FROM machine_answers WHERE machine_id = ? AND taken_back_at = ? ORDER BY started_at DESC, rowid DESC LIMIT 1', machineId, at,
    )?.id ?? null;
  }

  /** The newest question of its conversation, when one AI has answered it and nobody is at it any more. */
  canAskAgain(runId: string): boolean {
    return this.db.get(
      `SELECT 1 FROM runs r JOIN messages q ON q.id = r.trigger_msg_id
       WHERE r.id = ? AND r.mode = 'parallel' AND json_array_length(r.selected_agents) = 1
         AND r.status NOT IN ('queued', 'running', 'waiting_steer', 'paused_on_error')
         AND r.id = (SELECT id FROM runs WHERE thread_id = r.thread_id ORDER BY started_at DESC, rowid DESC LIMIT 1)`, runId,
    ) !== undefined;
  }

  // Steps

  /**
   * Written down before anything is done. In the same moment the machine is like none of its states, its last work is that of this
   * answer, and what the answer changes in a project there is still to be looked at, also when nobody sees its end.
   */
  startStep(o: NewStep, now: number): MachineStep {
    const id = newId('w');
    const unseen: UnseenAnswer = { runId: o.runId, messageId: o.messageId, agent: o.agent };
    this.db.transaction(() => {
      this.touched(o.machineId);
      this.db.run('UPDATE machines SET last_answer = ? WHERE id = ?', o.messageId, o.machineId);
      this.db.run(
        `UPDATE machine_projects SET unseen_json = json_insert(unseen_json, '$[#]', json(?))
         WHERE thread_id = ? AND state = 'in' AND made_at = (SELECT made_at FROM machines WHERE id = ?)
           AND NOT EXISTS (SELECT 1 FROM json_each(unseen_json) WHERE json_extract(value, '$.messageId') = ?)`,
        JSON.stringify(unseen), o.threadId, o.machineId, o.messageId,
      );
      this.db.run(
        `INSERT INTO machine_steps (id, machine_id, thread_id, run_id, message_id, agent_id, tool, why, command, state, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
        id, o.machineId, o.threadId, o.runId, o.messageId, o.agent, o.tool, o.why.slice(0, MACHINE_LIMITS.whyChars),
        cut(o.command, MACHINE_LIMITS.stepTailBytes, 'start'), now,
      );
    });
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

  /** The newest first, without those before `since` and those that were taken back by going back. */
  lastCommands(machineId: string, since: number, most: number): MachineStep[] {
    return this.db.all<MachineStep>(
      `${STEP} AS s WHERE machine_id = ? AND started_at >= ? AND tool = 'workspace_run'
         AND NOT EXISTS (SELECT 1 FROM machine_answers a WHERE a.message_id = s.message_id AND a.taken_back_at >= s.started_at)
       ORDER BY started_at DESC, rowid DESC LIMIT ?`, machineId, since, most,
    );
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

  /** Whatever the owner has sent in a conversation, given for the workspace or attached, in the order of the messages. */
  sentIn(threadId: string): SentFile[] {
    return this.db.all<SentFile>(
      `SELECT id, messageId, name, attachedAs FROM (
         SELECT g.id, m.id AS messageId, g.name, NULL AS attachedAs, m.created_at AS at, m.rowid AS place, 1 AS kind, g.rowid AS nr
           FROM given_files g JOIN messages m ON m.id = g.message_id WHERE m.thread_id = ?
         UNION ALL
         SELECT a.id, m.id, a.filename, a.storage_path, m.created_at, m.rowid, 0, a.rowid
           FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.thread_id = ?
       ) ORDER BY at, place, kind, nr`,
      threadId, threadId,
    );
  }

  /** The message that a run answers. */
  questionOf(runId: string): string | null {
    return this.db.get<{ id: string | null }>('SELECT trigger_msg_id AS id FROM runs WHERE id = ?', runId)?.id ?? null;
  }
  /** What the owner wrote there. Empty when it was only a picture or a file. */
  textOf(runId: string): string {
    return this.db.get<{ text: string }>('SELECT q.content AS text FROM runs r JOIN messages q ON q.id = r.trigger_msg_id WHERE r.id = ?', runId)?.text ?? '';
  }

  /** What each of them is called in the machine, as far as it is there. */
  filesIn(machineId: string): Map<string, string> {
    const rows = this.db.all<{ id: string; name: string }>('SELECT source_id AS id, name FROM machine_files WHERE machine_id = ?', machineId);
    return new Map(rows.map(({ id, name }) => [id, name]));
  }

  putIn(machineId: string, sourceId: string, name: string): void {
    this.db.run('INSERT OR REPLACE INTO machine_files (machine_id, source_id, name) VALUES (?, ?, ?)', machineId, sourceId, name);
  }

  /** Those that were never sent: one of them, or all that came before then. */
  dropGiven(o: { id: string; threadId: string } | { before: number }): { id: string; threadId: string }[] {
    const [where, ...values] = 'id' in o ? ['id = ? AND thread_id = ?', o.id, o.threadId] : [`given_at < ? AND ${IS_NOT_WAITING}`, o.before];
    return this.db.all(`DELETE FROM given_files WHERE message_id IS NULL AND ${where} RETURNING id, thread_id AS threadId`, ...values);
  }

  // Finished files

  static newMadeId = (): string => newId('f');

  addMade({ id = newId('f'), ...o }: NewMade, now: number): MadeRecord {
    this.db.run(
      `INSERT INTO made_files (id, thread_id, run_id, message_id, machine_id, name, bytes, digest, stored, made_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, o.threadId, o.runId, o.messageId, o.machineId, o.name, o.bytes, o.digest, o.stored, now,
    );
    return this.oneMade(id)!;
  }

  /** By name. Of a new machine nothing was seen. */
  seenResults(machineId: string): Map<string, SeenResult> {
    const rows = this.db.all<SeenResult>('SELECT name, bytes, changed_at AS changedAt, digest FROM machine_results WHERE machine_id = ?', machineId);
    return new Map(rows.map((row) => [row.name, row]));
  }

  sawResults(machineId: string, seen: Iterable<SeenResult>): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM machine_results WHERE machine_id = ?', machineId);
      for (const { name, bytes, changedAt, digest } of seen) {
        this.db.run('INSERT INTO machine_results (machine_id, name, bytes, changed_at, digest) VALUES (?, ?, ?, ?, ?)', machineId, name, bytes, changedAt, digest);
      }
    });
  }

  /** So many finished files a run has brought. A new version of one counts once. */
  countMade(runId: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(DISTINCT name) AS n FROM made_files WHERE run_id = ?', runId)!.n;
  }

  oneMade(id: string): MadeRecord | null {
    const row = this.db.get<MadeRow>(`${MADE} WHERE id = ?`, id);
    return row ? toMade(row) : null;
  }

  madeIn(messageId: string): MadeRecord[] {
    return this.db.all<MadeRow>(`${MADE} WHERE message_id = ? ORDER BY made_at, rowid`, messageId).map(toMade);
  }
}
