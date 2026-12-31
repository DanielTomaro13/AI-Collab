import { choiceOf, type RunAccessSnapshot, type RunAgentAccess } from '../shared/access.js';
import { AppError, ERROR_CODES } from '../shared/errors.js';
import type { TurnText } from '../shared/library.js';
import { calledByAll, chosenByItself, linkedOnes } from '../shared/linked.js';
import { parseMentions } from '../shared/mentions.js';
import { describeNotReady, whyNotReady } from '../shared/readiness.js';
import { isTextFile } from '../shared/text-files.js';
import { PROVIDER_IDS, isBuiltIn, type ProviderHealth, type ProviderId, type ThreadRecord } from '../shared/types.js';
import {
  agentsToWaitFor,
  askedAgents,
  type MessageForLater,
  type QueueMessage,
  type WaitingMessage,
  type WaitsFor,
} from '../shared/waiting.js';
import { agentName } from '../shared/wording.js';
import { snapshotRunAccess, type MachineHere, type MachineProject } from './access.js';
import type { AdapterRegistryLike } from './adapters/types.js';
import { removeAttachmentFiles, saveAttachments } from './attachments.js';
import type { AppConfig } from './config.js';
import { readChosenTexts } from './db/chosen-texts.js';
import { RunConflictError, type Repository } from './db/repo.js';
import { applySecretGuardToStoredText } from './hooks/secret-guard.js';
import { textsForMessage } from './library/choose.js';
import type { Library } from './library/types.js';
import { assertLinked } from './linked/check.js';
import type { Logger } from './logger.js';
import { fileTextLimit } from './orchestrator/attached-files.js';
import type { OrchestrationEngine } from './orchestrator/engine.js';
import type { ThreadEventBus } from './orchestrator/event-bus.js';
import { guardJobs } from './routes/saved-teams.js';
import { withCheckedFiles } from './text-files.js';

const CHECK_INTERVAL_MS = 1000;
/** Each check asks the agents, so checks that keep failing come less and less often, up to this. */
const FAILED_CHECK_INTERVAL_MS = 30_000;

interface WaitingRow {
  thread_id: string;
  id: string;
  input_json: string;
  waits_for: WaitsFor;
  agents_json: string;
  access_json: string;
  paid_agents_json: string;
  problem: string | null;
}

/** With the texts from the library that were chosen for it, as they were then. */
type LeftMessage = MessageForLater & { texts?: TurnText[] };

interface Waiting {
  id: string;
  threadId: string;
  message: LeftMessage;
  waitsFor: WaitsFor;
  agents: ProviderId[];
  /** What the agents were allowed to use when the owner left the message. */
  access: RunAccessSnapshot;
  /** The agents that would have cost money already then. */
  paidAgents: ProviderId[];
  problem: string | null;
}

export interface WaitingMessagesDeps {
  config: AppConfig;
  repo: Repository;
  engine: OrchestrationEngine;
  adapters: AdapterRegistryLike;
  eventBus: ThreadEventBus;
  logger: Logger;
  library: Library;
  /** Whether a workflow is still at work in the conversation, also between two of its answers. */
  isBusy: (threadId: string) => boolean;
  /** Tells the owner's devices that a message was not sent. */
  notifyNotSent: (threadId: string) => Promise<unknown>;
}

function mapRow(row: WaitingRow): Waiting {
  return {
    id: row.id,
    threadId: row.thread_id,
    message: JSON.parse(row.input_json) as LeftMessage,
    waitsFor: row.waits_for,
    agents: JSON.parse(row.agents_json) as ProviderId[],
    access: JSON.parse(row.access_json) as RunAccessSnapshot,
    paidAgents: JSON.parse(row.paid_agents_json) as ProviderId[],
    problem: row.problem,
  };
}

function conflict(message: string): AppError {
  return new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 409 });
}

/** Something that an agent could use before is missing now. */
function mayDoLess(before: Partial<RunAgentAccess>, now: Partial<RunAgentAccess>): boolean {
  const after = now as Record<string, unknown>;
  const isLess = Object.entries(before).some(([what, allowed]) => allowed === true && after[what] !== true);
  return isLess || (before.connections ?? []).some((id) => !now.connections?.includes(id));
}

/** Another folder, or none, or another answer to whether changes come back from it. */
const isSameProject = (before: MachineProject | undefined, now: MachineProject | undefined): boolean =>
  before?.id === now?.id && before?.suggests === now?.suggests;

const hasPictures = ({ attachments }: MessageForLater): boolean =>
  attachments?.some((file) => !isTextFile(file)) ?? false;

/** What the owner has to do before this agent can answer, or null. A limit that ends by itself is none. */
function describeAway(health: ProviderHealth): string | null {
  const { provider: agent, enabled, authStatus } = health;
  if (!isBuiltIn(agent)) {
    const reason = whyNotReady(health);
    return reason && `${describeNotReady({ agent, ...reason })}.`;
  }
  if (authStatus === 'expired') return `${agentName(agent)} is signed out.`;
  return !enabled || authStatus === 'missing' ? `${agentName(agent)} is not set up on this Mac.` : null;
}

/**
 * Keeps the one message that may wait in a conversation, and sends it when the answer before it is
 * done or the agents it waits for are back. Only what the owner left here is ever sent, once, and
 * with what they had chosen and allowed at that moment. Otherwise it stays, with the reason.
 */
export class WaitingMessages {
  private timer: NodeJS.Timeout | null = null;
  private checking = false;
  private running = false;
  private failedChecks = 0;
  /** Messages that are being handed over to their agents. */
  private readonly sending = new Set<string>();

  constructor(private readonly deps: WaitingMessagesDeps) {}

  start(): void {
    this.running = true;
    this.checkSoon(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  view(threadId: string): WaitingMessage | null {
    const waiting = this.find(threadId);
    if (!waiting) return null;
    const files = waiting.message.attachments ?? [];
    const resets = waiting.agents.map((id) => this.deps.adapters.peekCircuit?.(id).resetsAtMs ?? 0);
    return {
      id: waiting.id,
      text: waiting.message.content,
      pictures: files.filter((file) => !isTextFile(file)).length,
      files: files.filter(isTextFile).length + (waiting.message.givenFiles?.length ?? 0),
      waitsFor: waiting.waitsFor,
      agents: waiting.agents,
      untilMs: Math.max(0, ...resets) || null,
      problem: waiting.problem,
    };
  }

  /** Leaves a message for later. Null when this very message arrived before and is sent by now. */
  queue(threadId: string, input: QueueMessage): WaitingMessage | null {
    const { repo, config, engine } = this.deps;
    const { id, waitsFor: until, agents: awaited, ...left } = input;
    // Nobody knows when there is credit at a company again.
    const agents = awaited.filter(isBuiltIn);
    const waitsFor = agents.length > 0 ? until : 'answer';
    const thread = repo.getThread(threadId);
    if (!thread) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'Thread not found.', status: 404 });
    }
    if (thread.archived) throw conflict('This conversation is archived. Take it out of the archive first.');

    const message: LeftMessage = guardJobs(
      { ...left, team: left.routing === 'auto' ? null : thread.team },
      config.secretGuardMode,
    );
    // A team goes on without those that are gone.
    if (!message.team) assertLinked(this.deps.adapters, this.askedBy(message) ?? [], 'Nobody was asked.');
    const texts = textsForMessage(this.deps.library, readChosenTexts(repo.db, threadId), left.skills ?? []);
    if (texts.length > 0) message.texts = texts;
    message.content = applySecretGuardToStoredText(message.content, config.secretGuardMode).text;
    if (message.attachments) {
      message.attachments = withCheckedFiles(message.attachments, config.secretGuardMode);
    }
    const isNew = repo.db.transaction(() => {
      if (repo.getRunByIdempotencyKey(threadId, id)) return false;
      const existing = this.find(threadId);
      if (existing?.id === id) return false;
      if (existing) throw conflict('Another message waits here already. Change or cancel that one first.');
      repo.db.run(
        `INSERT INTO waiting_messages
           (thread_id, id, input_json, waits_for, agents_json, access_json, paid_agents_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        threadId,
        id,
        JSON.stringify(message),
        waitsFor,
        JSON.stringify(waitsFor === 'agents' ? agents : []),
        JSON.stringify(this.accessNow(thread, engine.machineHere(threadId))),
        JSON.stringify(this.deps.adapters.ids().filter((agent) => this.costsMoney(agent, message))),
        Date.now(),
      );
      return true;
    });
    if (isNew) {
      this.announce(threadId);
      this.checkSoon(0);
    }
    return this.view(threadId);
  }

  /** Takes the message away and returns all of it, so that it can go back into the message box. */
  take(threadId: string, id: string): MessageForLater {
    const waiting = this.find(threadId);
    if (waiting?.id !== id) throw conflict('This message does not wait any more.');
    if (this.sending.has(id)) throw conflict('This message is being sent right now.');
    this.remove(waiting);
    const { texts: _texts, ...message } = waiting.message;
    return message;
  }

  private find(threadId: string): Waiting | null {
    const row = this.deps.repo.db.get<WaitingRow>(
      'SELECT * FROM waiting_messages WHERE thread_id = ?',
      threadId,
    );
    return row ? mapRow(row) : null;
  }

  private waitingThreads(): string[] {
    return this.deps.repo.db
      .all<{ thread_id: string }>(
        'SELECT thread_id FROM waiting_messages WHERE problem IS NULL ORDER BY created_at',
      )
      .map((row) => row.thread_id);
  }

  private checkSoon(delayMs = CHECK_INTERVAL_MS): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), delayMs);
    this.timer.unref();
  }

  private async check(): Promise<void> {
    if (this.checking || this.deps.repo.db.isClosed) return;
    this.checking = true;
    // Without room on the disk not even the reason can be noted. The message is tried again then.
    let failed = false;
    const logFailure = (err: unknown) => {
      failed = true;
      this.deps.logger.warn('waiting_messages_check_failed', {
        reason: err instanceof Error ? err.message : String(err),
      });
    };
    let more = true;
    try {
      for (const threadId of this.waitingThreads()) {
        await this.attend(threadId)
          .catch((err: unknown) => this.keepUnsent(threadId, err))
          .catch(logFailure);
      }
      more = this.running && this.waitingThreads().length > 0;
    } catch (err) {
      logFailure(err);
    } finally {
      this.checking = false;
    }
    this.failedChecks = failed ? this.failedChecks + 1 : 0;
    if (more) this.checkSoon(Math.min(FAILED_CHECK_INTERVAL_MS, CHECK_INTERVAL_MS * 2 ** this.failedChecks));
  }

  private async attend(threadId: string): Promise<void> {
    const { repo } = this.deps;
    const waiting = this.find(threadId);
    const thread = repo.getThread(threadId);
    if (!waiting || waiting.problem || !thread || !this.running) return;
    // The server stopped right after it had sent this one.
    if (repo.getRunByIdempotencyKey(threadId, waiting.id)) return this.remove(waiting);
    if (thread.archived) return this.keepUnsent(threadId, 'This conversation was archived.');
    if (repo.getActiveRun(threadId) || this.deps.isBusy(threadId)) return;
    if (waiting.agents.some((id) => this.isHeldUp(id))) return;
    const limited = waiting.waitsFor === 'answer' ? await this.limitedAgents(waiting.message) : [];
    if (limited.length > 0) return this.waitForAgents(waiting, limited);

    const notReady = await this.notReady(waiting);
    // Asking the agents takes a while. The owner may have cancelled it, switched something off or
    // begun a workflow.
    const now = repo.getThread(threadId);
    if (this.find(threadId)?.id !== waiting.id || !this.running || !now || this.deps.isBusy(threadId)) return;
    if (now.archived) return this.keepUnsent(threadId, 'This conversation was archived.');
    const problem = this.lessAllowed(waiting, now) ?? notReady;
    if (problem) return this.keepUnsent(threadId, problem);
    await this.send(waiting);
  }

  private async send(waiting: Waiting): Promise<void> {
    const { config, engine } = this.deps;
    const { attachments: added, skills: _skills, texts = [], ...message } = waiting.message;
    this.sending.add(waiting.id);
    let files: string[] = [];
    try {
      const { attachments, notices } = saveAttachments(config.paths.attachmentsDir, added ?? [], {
        secretGuardMode: config.secretGuardMode,
        maxTextBytes: fileTextLimit(config.contextBudgetTokens),
      });
      files = attachments.map((a) => a.storagePath);
      const { deduplicated } = await engine.startRun({
        ...message,
        threadId: waiting.threadId,
        idempotencyKey: waiting.id,
        access: choiceOf(waiting.access),
        noAutoApi: true,
        team: message.team ?? null,
        extras: { texts },
        typed: true,
        ...(attachments.length > 0 ? { attachments, attachmentNotices: notices } : {}),
      });
      if (deduplicated) removeAttachmentFiles(files);
      // They belong to the question now, whatever happens to the waiting line.
      files = [];
      this.remove(waiting);
    } catch (err) {
      removeAttachmentFiles(files);
      // Another question was faster, or the server stops: it goes on waiting.
      if (err instanceof RunConflictError || (err instanceof AppError && err.status === 503)) return;
      this.keepUnsent(waiting.threadId, err);
    } finally {
      this.sending.delete(waiting.id);
    }
  }

  private isHeldUp(agent: ProviderId): boolean {
    const circuit = this.deps.adapters.peekCircuit?.(agent);
    return circuit !== undefined && !circuit.allowed && circuit.state !== 'open_auth';
  }

  /** The agents to wait for after an answer, when nobody who was asked can answer before that. */
  private async limitedAgents(message: MessageForLater): Promise<ProviderId[]> {
    const { adapters } = this.deps;
    const health = await adapters.getAllHealth();
    const signedIn = health.filter((h) => h.enabled && h.authStatus !== 'missing' && h.authStatus !== 'expired');
    const backAt = new Map(
      health.filter((h) => h.circuitState === 'open_quota').map((h) => [h.provider, h.resetsAtMs]),
    );
    const asked = this.askedBy(message);
    const linked = await Promise.all(linkedOnes(asked ?? []).map((id) => adapters.getHealth(id)));
    const setUp = [...signedIn, ...linked.filter((h) => whyNotReady(h) === null)].map((h) => h.provider);
    // Whoever is left answers now, as when the message is sent by hand.
    if (asked?.some((id) => setUp.includes(id) && !backAt.has(id))) return [];
    const limited = agentsToWaitFor(message, setUp, backAt, adapters.linkedMentions());
    return limited.length > 0 && !asked && (await this.isTakenByOwn(message)) ? [] : limited;
  }

  /** Whether an own computer answers a message for anybody while the four are at their limits. */
  private async isTakenByOwn(message: MessageForLater): Promise<boolean> {
    const all = await this.deps.adapters.getLinkedHealth(true);
    const { hadAll } = parseMentions(message.content);
    const able = all.filter((health) => !hasPictures(message) || health.capabilities.supportsImages);
    return (hadAll ? calledByAll(able) : chosenByItself(able, 'stand-in')).length > 0;
  }

  /** Whom a message asks by name or by choice. Null when anybody may answer it. */
  private askedBy(message: MessageForLater): ProviderId[] | null {
    return askedAgents(message, this.deps.adapters.linkedMentions());
  }

  /** Why the agents may do less than when the message was left, or null. */
  private lessAllowed(waiting: Waiting, thread: ThreadRecord): string | null {
    const { access: then, message } = waiting;
    if (then.web && !thread.webAccess) return 'The web was switched off for this conversation.';
    if (then.projectId && thread.workspaceId !== then.projectId) {
      return 'The folder of this conversation was changed.';
    }
    if (then.changes && !thread.changeFiles) return 'File changes were switched off for this conversation.';
    const machine = then.machine && this.deps.engine.machineHere(thread.id);
    if (then.machine && !machine) return 'The workspace was switched off.';
    if (then.machine && machine && !isSameProject(then.machine.project, machine.project)) return 'The project in the workspace was changed.';
    const now = this.accessNow(
      { webAccess: then.web, workspaceId: then.projectId, changeFiles: then.changes === true, connections: thread.connections },
      machine,
    );
    const gone = then.connections?.find(({ id }) => !now.connections?.some((left) => left.id === id));
    if (gone) return `${gone.name} cannot be used in this conversation any more.`;
    if (then.projectId && !now.projectId) return 'The folder is not there any more.';
    if (then.changes && !now.changes) return 'The folder is not open for changes any more.';
    for (const agent of this.askedBy(message) ?? PROVIDER_IDS) {
      // Whoever is not linked any more is told of as that.
      if (this.deps.adapters.has(agent) && mayDoLess(then.agents[agent] ?? {}, now.agents[agent] ?? {})) {
        return `${agentName(agent)} may do less now than when you wrote this.`;
      }
    }
    return null;
  }

  /** Why an agent cannot answer, or would cost money that it did not cost before. */
  private async notReady(waiting: Waiting): Promise<string | null> {
    const { adapters } = this.deps;
    const asked = this.askedBy(waiting.message);
    const away = new Map<ProviderId, string>();
    for (const agent of new Set([...waiting.agents, ...(asked ?? [])])) {
      const problem = describeAway(await adapters.getHealth(agent, true));
      if (problem) away.set(agent, problem);
    }
    const missed = waiting.agents.find((id) => away.has(id));
    if (missed) return away.get(missed)!;
    if (asked?.length && asked.every((id) => away.has(id))) return [...away.values()].join(' ');
    const paid = (asked ?? PROVIDER_IDS).find(
      (id) => adapters.has(id) && this.costsMoney(id, waiting.message) && !waiting.paidAgents.includes(id),
    );
    return paid ? `${agentName(paid)} would cost money now.` : null;
  }

  private accessNow(
    choice: Pick<ThreadRecord, 'webAccess' | 'workspaceId' | 'changeFiles' | 'connections'>,
    machine: MachineHere | undefined,
  ): RunAccessSnapshot {
    const { repo, adapters, config } = this.deps;
    return snapshotRunAccess({ repo, adapters, config, thread: choice, agents: adapters.ids(), machine });
  }

  /** Whether the agent answers this message over its paid API, limits aside. */
  private costsMoney(agent: ProviderId, message: MessageForLater): boolean {
    const { adapters } = this.deps;
    if (adapters.costsMoney(agent)) return true;
    return (
      hasPictures(message) && !adapters.getCapabilities(agent).supportsImages && adapters.hasApiFallback(agent)
    );
  }

  private waitForAgents(waiting: Waiting, agents: ProviderId[]): void {
    this.deps.repo.db.run(
      `UPDATE waiting_messages SET waits_for = 'agents', agents_json = ? WHERE thread_id = ? AND id = ?`,
      JSON.stringify(agents),
      waiting.threadId,
      waiting.id,
    );
    this.announce(waiting.threadId);
  }

  private remove(waiting: Waiting): void {
    this.deps.repo.db.run(
      'DELETE FROM waiting_messages WHERE thread_id = ? AND id = ?',
      waiting.threadId,
      waiting.id,
    );
    this.announce(waiting.threadId);
  }

  /** The message stays with the reason, and is not tried again. */
  private keepUnsent(threadId: string, reason: unknown): void {
    const { repo, logger, notifyNotSent } = this.deps;
    if (repo.db.isClosed) return;
    const problem =
      typeof reason === 'string'
        ? reason
        : reason instanceof AppError
          ? reason.message
          : 'Something went wrong on your Mac.';
    const { changes } = repo.db.run(
      'UPDATE waiting_messages SET problem = ? WHERE thread_id = ? AND problem IS NULL',
      problem,
      threadId,
    );
    if (Number(changes) === 0) return;
    logger.warn('waiting_message_not_sent', {
      threadId,
      reason: reason instanceof Error ? reason.message : problem,
    });
    this.announce(threadId);
    // Whoever put the conversation away does not need to hear about it.
    if (repo.getThread(threadId)?.archived) return;
    void notifyNotSent(threadId).catch(() => {
      // The note in the conversation is there all the same.
    });
  }

  /** Says only that something changed. The text stays out of the stored events. */
  private announce(threadId: string): void {
    this.deps.eventBus.publish({ threadId, type: 'waiting.updated', payload: {} });
  }
}
