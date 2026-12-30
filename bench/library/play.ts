import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sayProblem } from '../../src/shared/library-words.js';
import type { RunExtras } from '../../src/shared/run-extras.js';
import type { MessageRecord, ProviderId, QualityTier } from '../../src/shared/types.js';
import { ApiFailure, type StartRunBody, type ThreadChoices } from '../client.js';
import { Conversation, InfraError, NotTestedError, readTurn, type ConversationOptions } from '../conversation.js';
import { ProviderGate } from '../gate.js';
import { MAX_ATTEMPTS, noteProviders, refusedUnasked, withoutHomeDir } from '../runner.js';
import type { Session } from '../session.js';
import type { LibraryCase, Way } from './cases.js';

const WORKFLOW_POLL_MS = 500;
/** The judge is always asked to think longer, whatever the answers are made with. */
const JUDGE_QUALITY: QualityTier = 'deep';

/** The words of the scheduler (`src/server/schedules/briefing.ts`), as a task gets them. */
const FIRST_TIME = 'This is the first time, so there are no results of yours yet.';
const ONLY_NEWS = 'If there is nothing to report by these rules, write only NOTHING NEW.';

/** What came back, and what is known about how it was made. */
export interface Reply {
  answers: string[];
  agents: ProviderId[];
  models: string[];
  /** Answers of agents, also those of single steps. */
  calls: number;
  seconds: number;
  /** Why there is no answer: the app or a provider failed, or nobody was asked. */
  error: { code: string; detail: string } | null;
}

export interface PlayerOptions {
  session: Session;
  /** Answers everything that one agent does. */
  agent: ProviderId;
  /** Whoever takes part in a workflow, the best first. */
  team: ProviderId[];
  quality: QualityTier;
  timeoutMs: number;
  onNotice: (text: string) => void;
}

type How = Pick<ConversationOptions, 'choices' | 'begin'>;

function describe(messages: readonly MessageRecord[], answers: string[], startedAt: number, error: Reply['error']): Reply {
  const own = messages.filter((message) => message.role === 'assistant');
  return {
    answers,
    agents: [...new Set(own.flatMap(({ agentId }) => (agentId ? [agentId] : [])))],
    models: [...new Set(own.flatMap(({ modelId }) => (modelId ? [modelId] : [])))],
    calls: own.length,
    seconds: (Date.now() - startedAt) / 1000,
    error,
  };
}

export const notAsked = (detail: string): Reply => describe([], [], Date.now(), { code: 'NOT_ASKED', detail });

/** Plays cases through the app, the way a person would use it. */
export class Player {
  private readonly gate: ProviderGate;
  private readonly folders = new Map<LibraryCase, Promise<string>>();
  private endedBecause: string | null = null;

  constructor(private readonly opts: PlayerOptions) {
    const { client, availability, signal } = opts.session;
    this.gate = new ProviderGate({ client, availability, signal, onNotice: opts.onNotice });
  }

  /** `earlier`: the texts for the earlier results of a task, in their order. */
  async play(one: LibraryCase, way: Way, earlier: readonly string[]): Promise<Reply> {
    const { agent } = this.opts;
    if (one.item.kind === 'workflow' && way === 'ours') return this.playWorkflow(one);
    const choices = await this.choicesFor(one);
    const first = way === 'plain' ? one.plain : one.messages[0]!;
    return this.talk(agent, this.howFor(one, way, earlier, choices), [first, ...one.messages.slice(1)]);
  }

  /** Each question to the judge is a conversation of its own, so it does not remember the other order. */
  ask(judge: ProviderId, prompt: string): Promise<Reply> {
    return this.talk(judge, { begin: this.beginWith({ texts: [] }) }, [prompt], JUDGE_QUALITY);
  }

  private async choicesFor(one: LibraryCase): Promise<ThreadChoices> {
    return { webAccess: one.web, ...(one.folder ? { workspaceId: await this.addFolder(one) } : {}) };
  }

  private howFor({ item, allInOne, task }: LibraryCase, way: Way, earlier: readonly string[], choices: ThreadChoices): How {
    const { client } = this.opts.session;
    if (task) {
      const more = [...task.earlier.map(({ title }, i) => ({ title, text: earlier[i]! })).reverse(), ...task.more];
      const text = [
        ...(way === 'ours' ? [item.text] : []),
        task.now,
        ...(task.earlier.length === 0 ? [FIRST_TIME] : []),
        ...(item.schedule!.tell === 'news' ? [ONLY_NEWS] : []),
      ].join('\n\n');
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const begin = this.beginWith({
        texts: [{ kind: 'step', name: item.title, short: item.card, text }],
        reads: { conversation: false, results: [], more },
        unattended: true,
        partOf: { workflow: randomUUID(), part: 1, of: 1, title: item.title, task: { id: item.id, dueAt: task.dueAt, zone } },
      });
      return { choices, begin };
    }
    if (way === 'all-in-one') {
      const texts = [{ kind: 'skill' as const, name: item.title, short: item.card, text: allInOne! }];
      return { choices, begin: this.beginWith({ texts }) };
    }
    if (way === 'plain') return { choices };
    if (item.kind === 'role') return { choices: { ...choices, role: item.id } };
    return { choices, begin: (threadId, body) => client.startRun(threadId, { ...body, skills: [item.id] }) };
  }

  /** For texts that stand in no library, and for answers of others that may name an agent. */
  private beginWith(extras: RunExtras) {
    return (threadId: string, { content, quality, selectedAgents }: StartRunBody) =>
      this.opts.session.server.request('startRun', {
        threadId, content, quality, selectedAgents, extras,
        mode: 'parallel', routing: 'manual', fixedAgents: true,
      });
  }

  private addFolder(one: LibraryCase): Promise<string> {
    const { name, files } = one.folder!;
    const known = this.folders.get(one);
    if (known) return known;
    const root = path.join(this.opts.session.server.rootDir, 'folders', `${one.item.id}-${one.id}`, name);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const added = this.opts.session.server.request('addFolder', { name, path: root });
    this.folders.set(one, added);
    return added;
  }

  private reasonToSkip(agents: readonly ProviderId[]): string | null {
    const { signal, availability } = this.opts.session;
    if (signal.aborted) return 'The benchmark was stopped';
    if (this.endedBecause) return this.endedBecause;
    const away = agents.find((id) => availability.get(id));
    return away ? `${away} is not available: ${availability.get(away)}` : null;
  }

  private async talk(agent: ProviderId, how: How, messages: readonly string[], quality = this.opts.quality): Promise<Reply> {
    const { client, signal, availability } = this.opts.session;
    for (let attempt = 1; ; attempt++) {
      const leave = await this.enter([agent]);
      if (typeof leave === 'string') return notAsked(leave);
      const startedAt = Date.now();
      const conversation = new Conversation({
        client, signal, quality,
        entry: { id: 'library', mode: 'single', provider: agent },
        agents: [agent],
        timeoutMs: this.opts.timeoutMs,
        ...how,
      });
      const answers: string[] = [];
      let error: Reply['error'] = null;
      try {
        for (const message of messages) answers.push((await conversation.ask(message)).answers[0]!.text);
      } catch (err) {
        error = this.explain(err);
      } finally {
        leave();
      }
      noteProviders(conversation.messages, availability, this.gate);
      if (attempt >= MAX_ATTEMPTS || !refusedUnasked(error?.code, conversation.messages)) {
        return describe(conversation.messages, answers, startedAt, error);
      }
    }
  }

  private async enter(agents: readonly ProviderId[]): Promise<(() => void) | string> {
    const reason = (): string | null => this.reasonToSkip(agents);
    return reason() ?? this.gate.enter(agents, reason);
  }

  private explain(err: unknown): { code: string; detail: string } {
    if (err instanceof InfraError) {
      if (err.endsBenchmark) this.endedBecause = `The app refuses further runs: ${err.message}`;
      return { code: err.code, detail: withoutHomeDir(err.message) };
    }
    if (err instanceof NotTestedError) return { code: 'NOT_ASKED', detail: err.message };
    if (err instanceof ApiFailure) return { code: err.code, detail: withoutHomeDir(err.message) };
    return { code: 'BENCH_ERROR', detail: withoutHomeDir(err instanceof Error ? err.message : String(err)) };
  }

  private async playWorkflow(one: LibraryCase): Promise<Reply> {
    const { client, availability } = this.opts.session;
    const { team } = this.opts;
    const leave = await this.enter(team);
    if (typeof leave === 'string') return notAsked(leave);
    const startedAt = Date.now();
    let messages: MessageRecord[] = [];
    try {
      const threadId = await client.createThread('Benchmark', await this.choicesFor(one));
      const id = randomUUID();
      await client.startWorkflow(threadId, { id, workflowId: one.item.id, question: one.messages[0]!, agents: team });
      const deadline = startedAt + this.opts.timeoutMs * one.item.steps!.length;
      const answer = await this.waitForWorkflow(threadId, id, deadline, (soFar) => (messages = soFar));
      return describe(messages, [answer], startedAt, null);
    } catch (err) {
      return describe(messages, [], startedAt, this.explain(err));
    } finally {
      leave();
      noteProviders(messages, availability, this.gate);
    }
  }

  private async waitForWorkflow(
    threadId: string,
    id: string,
    deadline: number,
    onMessages: (messages: MessageRecord[]) => void,
  ): Promise<string> {
    const { client, signal } = this.opts.session;
    for (;;) {
      const detail = await client.getThread(threadId);
      onMessages(detail.messages);
      const view = detail.workflows?.find((workflow) => workflow.id === id);
      if (!view) throw new InfraError('WORKFLOW_MISSING', 'The workflow disappeared from its conversation.');
      if (view.state !== 'working') {
        const run = detail.runs.find(({ id: runId }) => runId === view.resultRunId);
        if (view.state !== 'done' || !run) {
          const code = view.problem?.code;
          throw new InfraError(code ?? 'WORKFLOW_UNFINISHED', code ? sayProblem(code) : `The workflow ended as ${view.state}.`);
        }
        return readTurn(run, detail.messages).answers[0]!.text;
      }
      if (signal.aborted || Date.now() > deadline) {
        await client.stopWorkflow(id).catch(() => {});
        if (signal.aborted) throw new NotTestedError('The benchmark was stopped.');
        throw new InfraError('BENCH_TIMEOUT', 'The workflow took too long.');
      }
      await sleep(WORKFLOW_POLL_MS);
    }
  }
}
