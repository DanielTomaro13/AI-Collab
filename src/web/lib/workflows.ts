import type { ConnectionsOverview } from '../../shared/connections.js';
import type { LibraryEntry } from '../../shared/library.js';
import { sayFewer, sayProblem, sayShortened, sayStuck } from '../../shared/library-words.js';
import { describeNotReady } from '../../shared/readiness.js';
import { readExtras } from '../../shared/run-extras.js';
import { linkedOnes } from '../../shared/linked.js';
import { isBuiltIn, type MessageRecord, type ProviderHealth, type ProviderId, type RunRecord } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName, nameAgents } from '../../shared/wording.js';
import { gotPlace } from '../../shared/workload.js';
import {
  castWorkflow,
  orderAgents,
  tooFewAgents,
  type Cast,
  type WorkflowProblem,
  type WorkflowView,
  type WorkflowViewSeat,
  type WorkflowViewStep,
} from '../../shared/workflows.js';
import { canUseNeeded } from './connections.js';
import { agentMeta, joinNames, listByItself, listReadyProviders, type TurnGroup } from './format.js';
import { visibleText } from './readable.js';
import type { MessageHere } from './tool-calls.js';

/**
 * Whom a workflow can use: whoever the app may take by itself, and linked AIs that have a step of their own in it.
 * What needs the web, a folder or a connection is not for the other linked ones.
 */
export function agentsFor({ item }: Pick<LibraryEntry, 'item'>, providers: ProviderHealth[]): ProviderId[] {
  const byItself = listByItself(providers).filter((id) => isBuiltIn(id) || item.needs.length === 0);
  const named = listReadyProviders(providers).filter((id) => !byItself.includes(id) && item.steps?.some(({ who }) => who === id));
  return [...byItself, ...named];
}

/**
 * Who would do which step if the workflow began now. `agents` goes along, so that it begins like this. `problem`: why
 * it cannot begin. Whoever may use the connections that it needs comes first.
 */
export function castNow(
  entry: LibraryEntry,
  providers: ProviderHealth[],
  usage: UsageOverview | null,
  connected: ConnectionsOverview | null = null,
): { agents: ProviderId[]; cast: Cast; problem: string | null } {
  const { item } = entry;
  const inOrder = orderAgents(item.prefer, agentsFor(entry, providers), usage ?? { providers: [] });
  const isFit = (id: ProviderId) => connected !== null && canUseNeeded(id, item.needs, connected);
  const agents = [...inOrder.filter(isFit), ...inOrder.filter((id) => !isFit(id))];
  const problem = agents.length === 0 ? (sayNeedsMore(entry, providers) ?? tooFewAgents(item, agents)) : tooFewAgents(item, agents);
  return { agents, cast: castWorkflow(item.steps ?? [], agents), problem };
}

/** Linked AIs could answer, but not with what this workflow needs. */
function sayNeedsMore({ item }: LibraryEntry, providers: ProviderHealth[]): string | null {
  const linked = linkedOnes(listByItself(providers));
  if (item.needs.length === 0 || linked.length === 0) return null;
  return `${nameAgents(linked)} cannot search the web, open files or use connections, and this workflow needs that.`;
}

/** A workflow whose first part has not begun shows what the owner asked all the same. */
export function addUnbegun(turns: TurnGroup[], workflows: readonly WorkflowView[]): TurnGroup[] {
  const missing = workflows.flatMap(({ id, question }) => {
    const key = `workflow-${id}`;
    if (!question || turns.some((turn) => turn.key === key)) return [];
    const nothing = { run: null, promptMessage: null, interjections: [], rounds: [], messages: [] };
    return [{ key, ...nothing, createdAt: question.askedAt, workflow: { id, runs: [] } }];
  });
  return missing.length > 0 ? [...turns, ...missing].sort((a, b) => a.createdAt - b.createdAt) : turns;
}

/** Whether this run is part of a workflow that goes on after it, so that a note still counts there. */
export function hasLaterStep(run: RunRecord | null): boolean {
  const partOf = readExtras(run)?.partOf;
  return partOf !== undefined && partOf.part < partOf.of;
}

/** The step it is at, or where it ended. Counts from 1. */
export function stepNow({ steps, part }: WorkflowView): number {
  const open = steps.findIndex(({ state }) => state === 'now' || state === 'failed');
  return (open >= 0 ? open : steps.findLastIndex((step) => step.part <= part)) + 1 || 1;
}

const hasText = (message: MessageRecord): boolean => message.status === 'streaming' || visibleText(message).trim() !== '';

const messageOf = ({ agent, runId }: Pick<WorkflowViewSeat, 'agent' | 'runId'>, messages: readonly MessageRecord[]): MessageHere | undefined =>
  messages.findLast((message) => message.runId === runId && message.agentId === agent);

/** What was written for this step, or is being written now. */
export const textsOf = ({ seats }: WorkflowViewStep, messages: readonly MessageRecord[]): MessageRecord[] =>
  seats.flatMap((seat) => messageOf(seat, messages) ?? []).filter(hasText);

/** The finished texts from before it was done again, the newest first. */
export const earlierTexts = ({ earlier = [] }: WorkflowView, messages: readonly MessageRecord[]): MessageRecord[] =>
  earlier.flatMap((seat) => messageOf(seat, messages) ?? []).filter(hasText);

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** `Claude is writing · Grok is ready` while they are at it, and their names before and after. */
export function describeSeats({ state, seats }: WorkflowViewStep, messages: readonly MessageRecord[]): string {
  const answered = seats.filter(({ problem }) => !problem);
  const shown = state === 'now' || answered.length === 0 ? seats : answered;
  const byAgent = [...new Set(shown.map(({ agent }) => agent))].map((agent) => shown.filter((seat) => seat.agent === agent));
  if (state !== 'now') return joinNames(byAgent.map(([seat]) => withStandIn(seat!, agentName(seat!.agent))));
  return byAgent.map((own) => describeAtWork(own, messages)).join(' · ');
}

const withStandIn = ({ insteadOf }: WorkflowViewSeat, words: string): string =>
  insteadOf ? `${words} in place of ${agentName(insteadOf)}` : words;

/** What one agent does now. It can have more than one of the places of a step. */
function describeAtWork(seats: WorkflowViewSeat[], messages: readonly MessageRecord[]): string {
  const [seat] = seats;
  const { name } = agentMeta(seat!.agent);
  const own = seats.map((one) => messageOf(one, messages));
  const ready = own.filter((message) => message?.status === 'completed').length;
  const writing = own.find((message) => message?.status === 'streaming');
  const soFar = seats.length > 1 ? `, ${ready} of ${seats.length} ready` : '';
  if (writing) {
    const doing = writing.waitsForYes ? 'waits for your yes' : gotPlace(writing)
        ? 'is writing'
        : isBuiltIn(seat!.agent)
          ? 'waits for a free place'
          : 'waits for its turn';
    return withStandIn(seat!, `${name} ${doing}`) + soFar;
  }
  if (ready === seats.length) return withStandIn(seat!, `${name} is ready`);
  if (seats.every(({ problem }) => problem)) return `${name} did not answer`;
  return withStandIn(seat!, name) + soFar;
}

/** Somebody else could still do it, or has done it. */
const didNotAnswer = (agent: ProviderId): string => `${agentName(agent)} did not answer.`;

/** Times stand in the zone of whoever reads them. */
export function describeProblem({ code, agent, untilMs }: WorkflowProblem): string {
  if (agent && code === 'limit') return `${describeNotReady({ agent, why: 'limit', untilMs })}.`;
  if (agent && code === 'signed_out') return `${describeNotReady({ agent, why: 'login' })}.`;
  return sayProblem(code, agent && { agent: agentName(agent) });
}

/** Why there is no finished text, or null when there is one or there will be. */
export function describeEnd(view: WorkflowView): string | null {
  const { state, steps, problem, nextAgent, earlier = [] } = view;
  if (state === 'working' || state === 'done') return null;
  const [now, of] = [stepNow(view), steps.length];
  const why = !problem
    ? 'It did not get to the end.'
    : problem.code === 'agent_failed' && problem.agent && nextAgent
      ? didNotAnswer(problem.agent)
      : describeProblem(problem);
  if (of === 1) return state === 'stopped' ? 'You stopped it.' : why;
  const words = state === 'stopped' ? `You stopped it at step ${now} of ${of}.` : sayStuck(now, of, why);
  const isAnyDone = earlier.length > 0 || steps.some((step) => step.state === 'done');
  return isAnyDone ? `${words} What is done stays.` : words;
}

/** What the owner has to know about a step that went on all the same. */
export function describeGaps({ state, seats, shortened = [] }: WorkflowViewStep): string[] {
  const failed = seats.filter(({ problem }) => problem);
  const whys = failed.map(({ agent, problem }) => {
    if (problem === 'agent_failed') return didNotAnswer(agent);
    return problem === 'stopped' ? `You stopped ${agentName(agent)}.` : describeProblem({ code: problem!, agent });
  });
  return [
    ...(state === 'done' && failed.length > 0
      ? [sayFewer(seats.length - failed.length, seats.length, [...new Set(whys)].join(' '))]
      : []),
    ...(shortened.length > 0 ? [sayShortened(shortened)] : []),
  ];
}
