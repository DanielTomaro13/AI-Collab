import { mayHaveAnswered, TOOL_LIMITS, type CallReason, type ToolCallView } from '../../shared/connections.js';
import { linkedOnes } from '../../shared/linked.js';
import type { MessageRecord, RunRecord } from '../../shared/types.js';
import type { AskedOwner } from '../../shared/workload.js';
import { agentName, formatMoment, joinNames, nameAgents } from '../../shared/wording.js';

/*
 * Steps of the agents in connections, in words for the owner. One row of the Mac is the question, the live line and the
 * record of a step, so its state decides which of them it is.
 */

type Words = Pick<ToolCallView, 'agent' | 'because' | 'connection' | 'decidedBy' | 'reason' | 'state' | 'words'>;

export const isWaitingCall = (call: Pick<ToolCallView, 'state'>): boolean => call.state === 'waiting';
/** It is over, so it can be looked up below the answer. */
export const isOver = ({ state }: Pick<ToolCallView, 'state'>): boolean =>
  !['waiting', 'allowed', 'running'].includes(state);

const nameOf = ({ agent }: Pick<ToolCallView, 'agent'>): string => agentName(agent);
const times = (count: number): string => (count === 1 ? 'once' : `${count} times`);

/** `Claude wants to use Notion` */
export const titleOf = (call: ToolCallView): string => `${nameOf(call)} wants to use ${call.connection}`;
export const kindOf = ({ looks }: Pick<ToolCallView, 'looks'>): string =>
  looks ? 'only looks something up' : 'changes something';

/** The answers that stand beside a question, and whether a project folder was open for them. */
export interface Beside {
  messages: readonly MessageRecord[];
  hasFolder: boolean;
}

/** What was read for this answer already, and so could travel along. */
function whatCouldGo(call: ToolCallView, all: readonly ToolCallView[], { messages, hasFolder }: Beside): string {
  const runs = call.question?.runs ?? [call.runId];
  const others = all.filter((one) => runs.includes(one.runId) && mayHaveAnswered(one) && one.connection !== call.connection);
  const own = others.filter((one) => one.agent === call.agent);
  const from = own.length > 0 ? own : others;
  // What came from another computer or company counts like what another connection brought.
  const writers = linkedOnes(messages.flatMap(({ runId, agentId, content }) => (runId && agentId && content && runs.includes(runId) ? agentId : [])));
  if (from.length === 0 && writers.length > 0) {
    const read = `what ${nameAgents([...new Set(writers)])} wrote${hasFolder ? ', and files of your project' : ''}`;
    return `${nameOf(call)} may have read ${read}. Part of it could go to ${call.connection} with this.`;
  }
  if (from.length === 0) return `Files of your project may have been read for this answer. Part of them could go to ${call.connection} with this.`;
  const places = joinNames([...new Set(from.map((one) => one.connection))]);
  return `${nameOf(from[0]!)} has already read something in ${places}. Part of it could go to ${call.connection} with this.`;
}

function whereItGoes(addresses: readonly string[] = []): string {
  if (addresses.length === 0) return 'It would send something to an address that is not from you. Look at it closely.';
  const what = addresses.length === 1 ? 'an address that is' : 'addresses that are';
  return `It would send something to ${what} not from you: ${joinNames([...addresses])}.`;
}

/** What the owner should know before a yes, beside the values themselves. */
export function warningsOf(call: ToolCallView, all: readonly ToolCallView[], beside: Beside = { messages: [], hasFolder: true }): string[] {
  const lines: string[] = [];
  const { because, connection, doneBeforeAt, mayBeDone, question } = call;
  if (because === 'secret') lines.push('The text contains something that looks like a password.');
  // Also when something else is the first reason to ask.
  if (because === 'again' || doneBeforeAt) {
    const when = `in this conversation${doneBeforeAt ? ` at ${formatMoment(doneBeforeAt)}` : ''}.`;
    lines.push(mayBeDone ? `The same may have been done already ${when} Look in ${connection} first.` : `The same was already done ${when}`);
  }
  if (because === 'address') lines.push(whereItGoes(question?.addresses));
  if (because === 'long') lines.push('This is a lot of text for looking something up.');
  if (because === 'mixed') lines.push(whatCouldGo(call, all, beside));
  if (because === 'unlisted') lines.push(`${connection} did not say what one of these fields does.`);
  if (question?.webInTurn) lines.push(`Before this, ${nameOf(call)} searched the web ${times(question.webInTurn)}.`);
  const earlier = all.slice(0, all.findIndex((one) => one.id === call.id));
  const twin = earlier.find((one) => isWaitingCall(one) && one.question?.digest === question?.digest);
  if (question && twin) lines.push(`${nameOf(twin)} asks for exactly the same in another question.`);
  return lines;
}

/** One sentence for each way a step ends without having worked. `null` for a state that says nothing went wrong. */
export function reasonOf({ agent, because, connection, decidedBy, reason, state, words }: Words): string | null {
  const isLost = reason === 'lost' || reason === 'too_slow';
  if (state === 'unknown' || (isLost && state !== 'failed')) {
    return `The connection broke before ${connection} answered. It may have been done. Look there before you try again.`;
  }
  const sentences: Record<CallReason, string> = {
    away: `${connection} could not be reached. Nothing was changed.`,
    sign_in: `${connection} needs your sign-in on the Mac.`,
    nobody: 'Nobody answered in time, so this was not done.',
    said_no: 'You said no.',
    unattended:
      because === 'again'
        ? 'The same was done before, or may have been. Doing it again needed your yes, and nobody was there.'
        : 'This needed your yes, and nobody was there.',
    switched_off: `${connection} was switched off, so this was not done.`,
    tool_changed: `${connection} changed this tool. It is off until you look at it on the Mac.`,
    lost: `${connection} took too long.`,
    too_slow: `${connection} took too long.`,
    service_error: words ? `${connection} refused: “${words}”` : `${connection} refused.`,
    too_many: `${agentName(agent)} used ${TOOL_LIMITS.callsInAnswer} steps in this answer. More are not allowed.`,
    too_big: 'This was too much text to send.',
    restarted: `The app was restarted before ${decidedBy ? 'this was sent' : 'you answered'}. Nothing was done.`,
    program_gone: 'The answer was stopped. Nothing was done.',
  };
  if (reason) return sentences[reason];
  return state === 'failed' || state === 'refused' || state === 'stopped' ? 'This was not done.' : null;
}

const SHORT_REASONS: Partial<Record<CallReason, string>> = {
  said_no: 'you said no',
  nobody: 'nobody answered',
  unattended: 'it needed your yes',
  too_many: 'too many steps',
  too_big: 'too much text',
  too_slow: 'it took too long',
  lost: 'it took too long',
  restarted: 'the app was restarted',
  program_gone: 'the answer was stopped',
  sign_in: 'it needs your sign-in on the Mac',
};

function shortReason({ connection, reason }: ToolCallView): string {
  if (reason === 'switched_off') return `${connection} was switched off`;
  if (reason === 'tool_changed') return `${connection} changed this tool`;
  if (reason === 'away') return `${connection} could not be reached`;
  if (reason === 'service_error') return `${connection} refused`;
  return (reason && SHORT_REASONS[reason]) ?? 'it did not work';
}

/** `Notion: Create page · you allowed it, 10:44` */
export function describeCall(call: ToolCallView): string {
  const { connection, title, looks, short, state, decidedBy, decidedAt, askedAt } = call;
  const what = `${title}${looks && short ? ` “${short}”` : ''}`;
  if (state === 'unknown') return `Not known if done: ${connection}, ${what} · the answer was lost`;
  if (state !== 'done') return `Not done: ${connection}, ${what} · ${shortReason(call)}`;
  const when = formatMoment(decidedAt ?? askedAt);
  return `${connection}: ${what} · ${decidedBy === 'owner' ? `you allowed it, ${when}` : when}`;
}

/** What became of a question that still stands on the screen. `mine`: it was answered in this place. */
export function outcomeOf(call: ToolCallView, mine: boolean): string {
  const { agent, connection, decidedBy, decidedOn, endedAt, reason, state } = call;
  const elsewhere = decidedBy === 'owner' && !mine ? `Already answered${decidedOn ? ` on ${decidedOn}` : ''}. ` : '';
  if (state === 'refused' && reason === 'said_no') {
    return `${elsewhere}${elsewhere ? '' : 'Refused. '}${agentName(agent)} goes on without it.`;
  }
  if (state === 'waiting') return 'Not answered yet.';
  if (state === 'allowed' || state === 'running') return `${elsewhere}Allowed. ${connection} is working on it…`;
  if (state === 'done') return `${elsewhere}Allowed, and done${endedAt ? ` at ${formatMoment(endedAt)}` : ''}.`;
  return `${elsewhere}${reasonOf(call)}`;
}

/**
 * Whether a conversation has steps in connections, as a text that changes whenever there may be news of them. Empty when
 * it has none, so that nobody asks the Mac for them.
 */
export function signsOfCalls(runs: readonly RunRecord[], messages: readonly MessageRecord[]): string {
  const ofRuns = runs.flatMap(({ id, status, configSnapshot }) => {
    const access = configSnapshot?.access as { connections?: unknown[] } | undefined;
    return access?.connections?.length ? [`${id} ${status}`] : [];
  });
  const ofMessages = messages.flatMap(({ id, status, activity }) => {
    const steps = (activity ?? []).filter(({ kind }) => kind === 'connection').length;
    return steps > 0 ? [`${id} ${status} ${steps}`] : [];
  });
  return [...ofRuns, ...ofMessages].join('\n');
}

/** A message with what its agent asks the owner. Only this app joins the two. */
export type MessageHere = MessageRecord & {
  waitsForYes?: boolean;
  /** While it is written: what the owner was asked in it so far. When it is done, its time is known without that. */
  asked?: readonly AskedOwner[];
};

/** Every place that says what an agent does now reads it from its message. */
export function withWaiting(messages: MessageRecord[], calls: readonly ToolCallView[]): MessageHere[] {
  const asked = calls.filter(({ untilAt }) => untilAt !== undefined);
  const waiting = new Set(calls.filter(isWaitingCall).map(({ messageId }) => messageId));
  const joined = messages.map((message): MessageHere => {
    const own = message.status === 'streaming' ? asked.filter(({ messageId }) => messageId === message.id) : [];
    if (own.length === 0 && !waiting.has(message.id)) return message;
    return { ...message, ...(waiting.has(message.id) ? { waitsForYes: true } : {}), asked: own };
  });
  return joined.some((message, i) => message !== messages[i]) ? joined : messages;
}
