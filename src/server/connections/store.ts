import type {
  CallReason,
  CallState,
  LowerBody,
  ProblemKind,
  ToolRule,
} from '../../shared/connections.js';
import { TOOL_LIMITS } from '../../shared/connections.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import { redactSecrets } from '../hooks/secret-guard.js';
import { callDigest, canonicalJson } from './digest.js';
import { compareTools } from './tools.js';
import type {
  CallPatch,
  CallRow,
  ConnectionRecord,
  ConnectionTarget,
  ConnectionTool,
  JsonObject,
  NewCall,
  ToolList,
} from './types.js';

interface ConnectionRow {
  id: string;
  slug: string;
  name: string;
  service: string | null;
  kind: 'web' | 'program';
  target_json: string;
  is_on: number;
  agents_json: string;
  tools_json: string;
  problem_json: string | null;
  from_plugin: string | null;
  looked_at: number | null;
  updated_at: number;
}

/** Where each field of a call lies in `tool_calls`. */
const COLUMNS: Record<keyof CallRow, string> = {
  id: 'id',
  threadId: 'thread_id',
  runId: 'run_id',
  messageId: 'message_id',
  agentId: 'agent_id',
  connectionId: 'connection_id',
  connectionName: 'connection_name',
  tool: 'tool',
  title: 'title',
  looks: 'looks',
  argsJson: 'args_json',
  digest: 'digest',
  state: 'state',
  askedBecause: 'asked_because',
  decidedBy: 'decided_by',
  decidedOn: 'decided_on',
  reason: 'reason',
  words: 'words',
  resultText: 'result_text',
  resultChars: 'result_chars',
  askedAt: 'asked_at',
  untilAt: 'until_at',
  decidedAt: 'decided_at',
  sentAt: 'sent_at',
  endedAt: 'ended_at',
  clearedAt: 'cleared_at',
};
const CALL = Object.entries(COLUMNS).map(([field, column]) => `${column} AS ${field}`).join(', ');

const ENDS: ReadonlySet<CallState> = new Set(['done', 'failed', 'refused', 'stopped', 'unknown']);
/** The yes is still missing, or was given and nothing was sent yet. */
const NOT_SENT: CallState[] = ['waiting', 'allowed'];
const IS_OPEN = `state IN ('waiting', 'allowed', 'running')`;
const RULES: ToolRule[] = ['off', 'ask', 'free'];
/** A change that was made, or may have been. */
const CHANGED = `looks = 0 AND state IN ('done', 'running', 'unknown')`;
/** Values of the scheduled task that the run of a step belongs to. */
const ofRun = (test: string): string => `EXISTS (SELECT 1 FROM runs WHERE runs.id = tool_calls.run_id AND ${test})`;
const TASK = `json_extract(runs.config_snapshot, '$.extras.partOf.task.id')`;
const DUE = `json_extract(runs.config_snapshot, '$.extras.partOf.task.dueAt')`;
const DAY_MS = 24 * 60 * 60_000;

const parse = <T>(json: string): T => JSON.parse(json) as T;
const listOf = (items: readonly unknown[]): string => items.map(() => '?').join(', ');
const toColumn = (value: string | number | boolean | null | undefined) => (typeof value === 'boolean' ? Number(value) : (value ?? null));

/** Without what looks like a password or a key. The digest still says what the values were. */
function withoutSecrets(argsJson: string): string {
  const clean = (text: string): string => redactSecrets(text).redactedText;
  const withEachText = (change: (text: string) => string): string =>
    JSON.stringify(JSON.parse(argsJson, (_name, value: unknown) => (typeof value === 'string' ? change(value) : value)));
  // Some secrets are known only by the name in front of them.
  const cleaned = clean(withEachText(clean));
  try {
    JSON.parse(cleaned);
    return cleaned;
  } catch {
    // One that begins in one value and ends in another cannot be cut out of the JSON.
    return withEachText(() => '[REDACTED]');
  }
}

function toConnection(row: ConnectionRow): ConnectionRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    service: row.service,
    kind: row.kind,
    target: parse<ConnectionTarget>(row.target_json),
    isOn: row.is_on === 1,
    agents: parse<ProviderId[]>(row.agents_json),
    tools: parse<ConnectionTool[]>(row.tools_json),
    problem: row.problem_json ? parse<ConnectionRecord['problem']>(row.problem_json) : null,
    fromPlugin: row.from_plugin,
    lookedAt: row.looked_at,
    updatedAt: row.updated_at,
  };
}

const toCall = (row: Omit<CallRow, 'looks'> & { looks: number }): CallRow => ({ ...row, looks: row.looks === 1 });

/** Agents may use the tool, as far as the rules of its connection go. */
export const isOpen = (tool: ConnectionTool): boolean => tool.rule !== 'off' && !tool.news && !tool.unusable;

/** How an "always" and the ceiling of a scheduled task name a tool: only this copy of it. */
export const toolKey = ({ name, digest }: Pick<ConnectionTool, 'name' | 'digest'>): string => `${name}#${digest}`;

/**
 * The connections and every step in them. The page on the Mac writes from a process of its own, so nothing is kept in
 * memory. Nothing in here gives an agent more than it has: that is in `store-widen.ts`.
 */
export class ConnectionStore {
  constructor(private readonly db: DbClient) {}

  list(): ConnectionRecord[] {
    return this.db.all<ConnectionRow>('SELECT * FROM connections ORDER BY created_at, id').map(toConnection);
  }

  get(id: string): ConnectionRecord | undefined {
    const row = this.db.get<ConnectionRow>('SELECT * FROM connections WHERE id = ?', id);
    return row && toConnection(row);
  }

  /** What is on, finished and signed in, and the agents that may use it. */
  usable(): { id: string; name: string; agents: ProviderId[] }[] {
    return this.db
      .all<Pick<ConnectionRow, 'id' | 'name' | 'agents_json'>>(
        `SELECT id, name, agents_json FROM connections
         WHERE is_on = 1 AND COALESCE(json_extract(problem_json, '$.kind'), '') NOT IN ('sign_in', 'not_finished')
         ORDER BY name, id`,
      )
      .map(({ id, name, agents_json }) => ({ id, name, agents: parse<ProviderId[]>(agents_json) }));
  }

  /** The connections that are on in a conversation, each with the tools that may always run there. */
  onIn(threadId: string): Record<string, string[]> {
    const row = this.db.get<{ on_json: string | null }>('SELECT connections_json AS on_json FROM threads WHERE id = ?', threadId);
    return row?.on_json ? parse<Record<string, string[]>>(row.on_json) : {};
  }

  /** Takes away and never adds: of what is asked and what is there, the lower counts. */
  lower(id: string, body: LowerBody): ConnectionRecord {
    return this.db.transaction(() => {
      const before = this.get(id);
      if (!before) throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This connection is not there any more.', status: 404 });
      const lowered = (tool: ConnectionTool): ConnectionTool => {
        const asked = Object.hasOwn(body.tools ?? {}, tool.name) ? body.tools![tool.name]! : tool.rule;
        return { ...tool, rule: RULES[Math.min(RULES.indexOf(tool.rule), Math.max(0, RULES.indexOf(asked)))]! };
      };
      this.write(before, {
        isOn: before.isOn && body.isOn !== false,
        agents: before.agents.filter((agent) => !body.withoutAgents?.includes(agent)),
        tools: before.tools.map(lowered),
      });
      if (body.isOn === false) this.switchOffEverywhere(id);
      this.endWhatIsClosed(id);
      return this.get(id)!;
    });
  }

  /** Forgets the "always" answers of the conversation too, and ends the questions that wait there. */
  switchOff(threadId: string, id: string): void {
    this.db.transaction(() => {
      const { [id]: _gone, ...rest } = this.onIn(threadId);
      const json = Object.keys(rest).length > 0 ? JSON.stringify(rest) : null;
      this.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', json, threadId);
      this.endWhatIsClosed(id);
    });
  }

  /**
   * For a conversation that goes on in another one: of these connections, those that are on in the old one are on in the
   * new one instead. The answers "always" are not taken along.
   */
  moveOn(from: string, to: string, ids: readonly string[] = []): void {
    this.db.transaction(() => {
      const moved = ids.filter((id) => Object.hasOwn(this.onIn(from), id));
      if (moved.length === 0) return;
      const on = { ...Object.fromEntries(moved.map((id) => [id, []])), ...this.onIn(to) };
      this.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', JSON.stringify(on), to);
      for (const id of moved) this.switchOff(from, id);
    });
  }

  switchOffEverywhere(id: string): void {
    this.db.transaction(() => {
      for (const { threadId } of this.placesOf(id)) this.switchOff(threadId, id);
    });
  }

  /** An "always" ends when the rule for its tool changes, so that it is not back when the owner allows more again on the Mac. */
  forgetAlways(id: string, before: readonly ConnectionTool[], now: readonly ConnectionTool[]): void {
    const same = new Set(now.map((tool) => `${tool.rule} ${toolKey(tool)}`));
    const over = before.filter((tool) => !same.has(`${tool.rule} ${toolKey(tool)}`)).map(toolKey);
    if (over.length === 0) return;
    for (const { threadId, on } of this.placesOf(id)) {
      const left = { ...on, [id]: on[id]!.filter((key) => !over.includes(key)) };
      this.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', JSON.stringify(left), threadId);
    }
  }

  /** The conversations in which it is on, each with everything that is on there. */
  private placesOf(id: string): { threadId: string; on: Record<string, string[]> }[] {
    return this.db
      .all<{ threadId: string }>('SELECT id AS threadId FROM threads WHERE connections_json IS NOT NULL')
      .map(({ threadId }) => ({ threadId, on: this.onIn(threadId) }))
      .filter(({ on }) => Object.hasOwn(on, id));
  }

  /** What is not finished stays so until the owner has been through all the steps. */
  setProblem(id: string, kind: ProblemKind | null): void {
    this.db.run(
      `UPDATE connections SET problem_json = ? WHERE id = ? AND COALESCE(json_extract(problem_json, '$.kind'), '') <> 'not_finished'`,
      kind ? JSON.stringify({ kind, at: Date.now() }) : null,
      id,
    );
  }

  /** Compares the tools with a complete list from the service, at the first look and at every later one. */
  takeNews(id: string, live: ToolList): ConnectionRecord | undefined {
    return this.db.transaction(() => {
      const before = this.get(id);
      if (!before) return undefined;
      this.write(before, { tools: compareTools(before.tools, live, before.slug) });
      this.db.run('UPDATE connections SET looked_at = ? WHERE id = ?', Date.now(), id);
      this.endWhatIsClosed(id);
      return this.get(id);
    });
  }

  private write(before: ConnectionRecord, now: Partial<Pick<ConnectionRecord, 'isOn' | 'agents' | 'tools'>>): void {
    const next = { ...before, ...now };
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    this.db.run(
      'UPDATE connections SET is_on = ?, agents_json = ?, tools_json = ?, updated_at = ? WHERE id = ?',
      Number(next.isOn),
      JSON.stringify(next.agents),
      JSON.stringify(next.tools),
      Math.max(Date.now(), before.updatedAt + 1),
      before.id,
    );
  }

  // --- Steps ---

  insertCall(row: NewCall): void {
    const call = ENDS.has(row.state) ? { ...row, argsJson: withoutSecrets(row.argsJson), endedAt: row.endedAt ?? Date.now() } : row;
    const fields = Object.keys(COLUMNS) as (keyof CallRow)[];
    this.db.run(
      `INSERT INTO tool_calls (${fields.map((field) => COLUMNS[field]).join(', ')}) VALUES (${listOf(fields)})`,
      ...fields.map((field) => toColumn(call[field])),
    );
  }

  /** False when the call is in another state by now. Two answers at once can never both count. */
  move(id: string, from: CallState[], to: CallState, patch: CallPatch = {}): boolean {
    const isEnd = ENDS.has(to);
    const args = isEnd ? this.call(id)?.argsJson : undefined;
    const changes: Partial<CallRow> = {
      ...(isEnd ? { endedAt: Date.now() } : {}),
      ...patch,
      ...(args === undefined ? {} : { argsJson: withoutSecrets(args) }),
      state: to,
    };
    const fields = Object.keys(changes) as (keyof CallRow)[];
    const { changes: count } = this.db.run(
      `UPDATE tool_calls SET ${fields.map((field) => `${COLUMNS[field]} = ?`).join(', ')} WHERE id = ? AND state IN (${listOf(from)})`,
      ...fields.map((field) => toColumn(changes[field])),
      id,
      ...from,
    );
    return Number(count) > 0;
  }

  /**
   * The last look before a step goes out, and the note that it does, with nothing in between. When this returns true the
   * note is on the disk: after a power cut the app must not take a step for one that was never sent.
   */
  begin(id: string, from: CallState[], isStillFine: () => boolean, patch: CallPatch = {}): boolean {
    return this.db.durably(() => isStillFine() && this.move(id, from, 'running', { sentAt: Date.now(), ...patch }));
  }

  /** Why one of the three places closes this step now, or null when all of them leave it open. */
  objection(call: Pick<CallRow, 'threadId' | 'agentId' | 'connectionId' | 'tool' | 'argsJson' | 'digest'>): CallReason | null {
    const connection = this.get(call.connectionId);
    const isOnHere = Object.hasOwn(this.onIn(call.threadId), call.connectionId);
    if (!connection?.isOn || !isOnHere || !connection.agents.includes(call.agentId)) return 'switched_off';
    if (connection.problem?.kind === 'not_finished') return 'switched_off';
    if (connection.problem?.kind === 'sign_in') return 'sign_in';
    const tool = connection.tools.find(({ name }) => name === call.tool);
    if (!tool || tool.news || tool.unusable) return 'tool_changed';
    if (tool.rule === 'off') return 'switched_off';
    return callDigest(connection.id, tool, parse<JsonObject>(call.argsJson)) === call.digest ? null : 'tool_changed';
  }

  /** Ends the questions of a connection that nobody could say yes to any more. */
  endWhatIsClosed(connectionId: string): void {
    for (const call of this.calls('connection_id = ? AND state IN (?, ?)', connectionId, ...NOT_SENT)) {
      const reason = this.objection(call);
      if (reason) this.move(call.id, NOT_SENT, 'refused', { reason });
    }
  }

  private calls(where: string, ...values: (string | number)[]): CallRow[] {
    return this.db
      .all<Omit<CallRow, 'looks'> & { looks: number }>(`SELECT ${CALL} FROM tool_calls WHERE ${where} ORDER BY asked_at, rowid`, ...values)
      .map(toCall);
  }

  call(id: string): CallRow | undefined {
    return this.calls('id = ?', id)[0];
  }

  /** Oldest first. */
  callsOf(threadId: string): CallRow[] {
    return this.calls('thread_id = ?', threadId);
  }

  callsIn(runId: string): CallRow[] {
    return this.calls('run_id = ?', runId);
  }

  /** What came back, once it is on record that it did. `chars` counts all of it, also what is not kept. */
  keepResult(id: string, { text, chars }: { text: string; chars: number }): void {
    this.db.run('UPDATE tool_calls SET result_text = ?, result_chars = ? WHERE id = ?', text, chars, id);
  }

  /** How many steps wait for the owner's yes, for each conversation that has some. */
  waiting(): { threadId: string; calls: number }[] {
    return this.db.all(
      `SELECT thread_id AS threadId, COUNT(*) AS calls FROM tool_calls WHERE state = 'waiting' GROUP BY thread_id ORDER BY MIN(asked_at)`,
    );
  }

  /** What this run has changed in services, or may have. With it count the other tries of the same time of a scheduled task. */
  changedIn(runId: string): CallRow[] {
    const time = this.timeOf(runId);
    return time ? this.calls(`${CHANGED} AND ${ofRun(`${TASK} = ? AND ${DUE} = ?`)}`, time.id, time.dueAt) : this.calls(`run_id = ? AND ${CHANGED}`, runId);
  }

  /** The last time that exactly this change was made in the conversation, or may have been. */
  sameChange(threadId: string, digest: string): CallRow | undefined {
    return this.calls(`thread_id = ? AND digest = ? AND ${CHANGED}`, threadId, digest).at(-1);
  }

  /**
   * The same change, as far as it stands in the way of this step. A scheduled task makes it anew each time it comes, so
   * for its steps only that one time counts, with every try of it. Where nobody knows whether it was made, it counts at
   * each time, until the owner has looked, also when the service describes the tool in other words by then.
   */
  sameChangeBefore(step: Pick<CallRow, 'threadId' | 'runId' | 'connectionId' | 'tool' | 'argsJson' | 'digest'>): CallRow | undefined {
    const { threadId, runId, connectionId, tool, digest } = step;
    const time = this.timeOf(runId);
    if (!time) return this.sameChange(threadId, digest);
    const valuesOf = ({ argsJson }: Pick<CallRow, 'argsJson'>): string => canonicalJson(parse(argsJson));
    const values = valuesOf(step);
    return this.calls(
      `connection_id = ? AND tool = ? AND ${CHANGED} AND CASE state
         WHEN 'done' THEN digest = ? AND ${ofRun(`${TASK} = ? AND ${DUE} = ?`)}
         ELSE cleared_at IS NULL AND (thread_id = ? OR ${ofRun(`${TASK} = ?`)}) END`,
      connectionId, tool, digest, time.id, time.dueAt, threadId, time.id,
    ).findLast((call) => call.digest === digest || valuesOf(call) === values);
  }

  /** Which time of a scheduled task a run is for. */
  private timeOf(runId: string): { id: string; dueAt: number } | undefined {
    const row = this.db.get<{ time: string | null }>(
      `SELECT json_extract(config_snapshot, '$.extras.partOf.task') AS time FROM runs WHERE id = ?`,
      runId,
    );
    return row?.time ? parse(row.time) : undefined;
  }

  /** Whether a scheduled task leaves out this change, because nobody knows whether it was made already. */
  holdsTask({ id, state, clearedAt }: Pick<CallRow, 'id' | 'state' | 'clearedAt'>): boolean {
    if (state !== 'unknown' || clearedAt !== null) return false;
    return this.db.get(
      `SELECT 1 FROM tool_calls JOIN scheduled_tasks t ON t.thread_id = tool_calls.thread_id OR ${ofRun(`${TASK} = t.id`)} WHERE tool_calls.id = ?`,
      id,
    ) !== undefined;
  }

  /** The owner has looked what became of a change. Nothing holds back the next one like it any more. */
  clear(id: string, now: number): void {
    this.db.run(`UPDATE tool_calls SET cleared_at = ? WHERE id = ? AND state = 'unknown' AND cleared_at IS NULL`, now, id);
  }

  /** At the start of the app, when nobody is at work on a step any more. Also forgets old answers of services. */
  recover(now: number): void {
    this.db.transaction(() => {
      this.endOpen(this.calls(IS_OPEN), 'restarted', now);
      this.forgetOldResults(now);
    });
  }

  /** What is still open once a run is over: its end could not be written down, as on a full disk. */
  endRun(runId: string, now: number): CallRow[] {
    const open = this.calls(`run_id = ? AND ${IS_OPEN}`, runId);
    if (open.length > 0) this.db.transaction(() => this.endOpen(open, null, now));
    return open;
  }

  /** What was under way may have been done, so it is never sent again by itself. */
  private endOpen(calls: readonly CallRow[], reason: CallReason | null, now: number): void {
    for (const { id, state, looks } of calls) {
      if (state !== 'running') this.move(id, [state], 'stopped', { reason, endedAt: now });
      else this.move(id, ['running'], looks ? 'failed' : 'unknown', { reason: 'lost', endedAt: now });
    }
  }

  /** What services sent back. Also while the app runs, because it can run for months. */
  forgetOldResults(now: number): void {
    this.db.run(
      'UPDATE tool_calls SET result_text = NULL WHERE result_text IS NOT NULL AND ended_at < ?',
      now - TOOL_LIMITS.keepResultsDays * DAY_MS,
    );
  }
}

/** What an agent may use while nobody is there: the tools that run without asking, each as `<connection id>:<tool>#<digest>`. */
export function freeToolsFor(db: DbClient, agent: ProviderId, connectionIds: readonly string[]): string[] {
  const store = new ConnectionStore(db);
  return store.usable()
    .filter(({ id, agents }) => connectionIds.includes(id) && agents.includes(agent))
    .flatMap(({ id }) => store.get(id)!.tools.filter((tool) => tool.rule === 'free' && isOpen(tool)).map((tool) => `${id}:${toolKey(tool)}`));
}
