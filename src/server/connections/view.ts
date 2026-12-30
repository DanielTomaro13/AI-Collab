import { TOOL_LIMITS, type ConnectionView, type ToolCallDetail, type ToolCallView } from '../../shared/connections.js';
import type { Repository } from '../db/repo.js';
import { addressesElsewhere, shownAddresses } from './addresses.js';
import { runFactsOf } from './run-facts.js';
import { shownArgs } from './shown.js';
import { toolKey, type ConnectionStore } from './store.js';
import { oneLine } from './tools.js';
import type { CallRow, ConnectionRecord } from './types.js';

const SHORT_CHARS = 80;

/** Without the address and everything else that only the page on the Mac shows. */
export const viewConnection = ({ id, name, service, kind, isOn, problem, agents, tools }: ConnectionRecord): ConnectionView => ({
  id, name, service, kind, isOn, problem, agents,
  tools: tools.map(({ name: tool, title, description, looks, rule, news, unusable }) => ({
    name: tool, title, description, looks, rule, ...(news ? { news } : {}), ...(unusable ? { unusable } : {}),
  })),
});

function shortOf(argsJson: string): string {
  const text = Object.values(JSON.parse(argsJson) as object).find((value) => typeof value === 'string' && value.trim() !== '');
  return oneLine((text as string | undefined) ?? '', SHORT_CHARS);
}

export interface CallViews {
  /** All steps of the conversation. */
  among: readonly CallRow[];
  /** How often the agent searched the web in this answer. */
  webIn(messageId: string): number;
  /** What this device signs to say yes, or null when it cannot. */
  challengesOf(call: CallRow): { once: string; always: string } | null;
  /** Where it would go, when the owner is asked because of an address. */
  addressesIn(call: CallRow): string[];
  /** The runs for the same question. */
  runsOf(call: CallRow): string[];
  /** This tool runs without asking in the conversation, so there is another reason to ask. */
  isFree(call: CallRow): boolean;
  /** Whether a scheduled task leaves out the same change until the owner has looked what became of this one. */
  holdsTask(call: CallRow): boolean;
}

/** What the owner reads about the steps of a conversation, in the app and on the page of the Mac. */
export function factsOfCalls(threadId: string, repo: Repository, store: ConnectionStore): Omit<CallViews, 'challengesOf'> {
  const runs = runFactsOf(repo.db);
  return {
    among: store.callsOf(threadId),
    webIn: (messageId) => (repo.getMessage(messageId)?.activity ?? []).filter(({ kind, outcome }) => kind === 'web_search' && outcome === 'used').length,
    addressesIn({ connectionId, argsJson, looks, runId }) {
      const connection = store.get(connectionId);
      return connection ? shownAddresses(addressesElsewhere(JSON.parse(argsJson), { looks, connection, ownWords: runs.ownWords(runId) })) : [];
    },
    runsOf: ({ runId }) => runs.ofQuestion(runId),
    isFree({ threadId: thread, connectionId, tool: name }) {
      const tool = store.get(connectionId)?.tools.find((one) => one.name === name);
      return tool !== undefined && (tool.rule === 'free' || (store.onIn(thread)[connectionId] ?? []).includes(toolKey(tool)));
    },
    holdsTask: (call) => store.holdsTask(call),
  };
}

/** When exactly this change was made before, or may have been. One that is known to be made counts more. */
function doneBefore(call: CallRow, among: readonly CallRow[]): Pick<ToolCallView, 'doneBeforeAt' | 'mayBeDone'> {
  if (call.askedBecause === null || call.looks) return {};
  const same = among.filter((other) =>
    other.id !== call.id && other.digest === call.digest && other.sentAt !== null && (call.sentAt === null || other.sentAt <= call.sentAt));
  const last = (...states: CallRow['state'][]) => same.findLast(({ state }) => states.includes(state))?.sentAt;
  const doneAt = last('done');
  if (doneAt) return { doneBeforeAt: doneAt };
  const sentAt = last('running', 'unknown');
  return sentAt ? { doneBeforeAt: sentAt, mayBeDone: true } : {};
}

/** Leaves out what is not there. */
const present = <T extends object>(fields: T): { [K in keyof T]?: NonNullable<T[K]> } =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined)) as { [K in keyof T]?: NonNullable<T[K]> };

export function viewCall(call: CallRow, { among, webIn, challengesOf, addressesIn, runsOf, isFree, holdsTask }: CallViews): ToolCallView {
  const { id, runId, messageId, agentId, connectionName, tool, title, looks, argsJson, digest, state, askedAt } = call;
  return {
    id, runId, messageId, agent: agentId, connection: connectionName, tool, title, looks, short: shortOf(argsJson), state, askedAt,
    ...present({
      because: call.askedBecause, reason: call.reason, words: call.words, decidedBy: call.decidedBy, decidedOn: call.decidedOn,
      ...doneBefore(call, among), holdsTask: holdsTask(call) || null, untilAt: call.untilAt, decidedAt: call.decidedAt, endedAt: call.endedAt,
      question: state !== 'waiting' ? null : {
        args: shownArgs(argsJson), webInTurn: webIn(messageId), digest, challenges: challengesOf(call),
        ...(call.askedBecause === 'address' ? { addresses: addressesIn(call) } : {}),
        ...(call.askedBecause === 'mixed' ? { runs: runsOf(call) } : {}),
        ...(isFree(call) ? { isFree: true } : {}),
      },
    }),
  };
}

export const viewCallWhole = (call: CallRow, views: CallViews): ToolCallDetail => ({
  ...viewCall(call, views),
  args: shownArgs(call.argsJson),
  result: call.resultText,
  resultChars: call.resultChars,
});

/** The most tools that one agent would have with these connections. */
export function mostTools(connections: readonly ConnectionRecord[], isOpen: (tool: ConnectionRecord['tools'][number]) => boolean): number {
  const agents = new Set(connections.flatMap((connection) => connection.agents));
  return Math.max(0, ...[...agents].map((agent) =>
    connections.filter((connection) => connection.agents.includes(agent)).reduce((sum, { tools }) => sum + tools.filter(isOpen).length, 0)));
}

export const isTooMany = (tools: number): boolean => tools > TOOL_LIMITS.toolsInTurn;
