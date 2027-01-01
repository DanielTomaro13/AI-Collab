import type { AgentMap, ProviderId } from './types.js';

/** How much there may be of each. The time for a yes is a setting: `TOOL_YES_TIMEOUT_MS`. */
export const TOOL_LIMITS = Object.freeze({
  connections: 20,
  /** Stored for one connection. */
  tools: 300,
  /** Of one turn: from here on the app hints at it, and more than the most are left out. */
  hintAt: 25,
  toolsInTurn: 60,
  /** Everything that an agent reads about the tools of one turn. */
  toolBytesInTurn: 200_000,
  schemaBytes: 32_000,
  descriptionChars: 1_000,
  /** A description inside a schema. */
  fieldDescriptionChars: 300,
  /** What a service calls itself or a tool, as agents and screens get it. */
  nameChars: 60,
  callsInAnswer: 40,
  questionsInRun: 10,
  argsBytes: 64_000,
  resultChars: 200_000,
  wordsChars: 300,
  keepResultsDays: 90,
});

export type ToolRule = 'off' | 'ask' | 'free';                 // free = "Runs without asking"
export type ToolNews = 'new' | 'changed' | 'gone';
export type ProblemKind = 'sign_in' | 'away' | 'refused' | 'old_form' | 'not_finished' | 'no_sandbox';
export interface ToolView { name: string; title: string; description: string; looks: boolean; rule: ToolRule; news?: ToolNews; unusable?: string }
/** Agents may use it, if only after a yes. */
export const isToolOn = ({ rule, news, unusable }: Pick<ToolView, 'rule' | 'news' | 'unusable'>): boolean => rule !== 'off' && !news && !unusable;
export interface ConnectionView {
  id: string; name: string; service: string; kind: 'web' | 'program'; isOn: boolean;   // service answers the wish connection:<service>
  problem: { kind: ProblemKind; at: number } | null;
  agents: ProviderId[]; tools: ToolView[];
  isOnHere?: boolean; challenge?: string;                      // only when asked for a conversation: to switch it on there
  alwaysHere?: string[];                                       // titles of the tools that the owner let run there without asking
}
export interface ConnectionsOverview {
  connections: ConnectionView[];
  agents: AgentMap<'yes' | 'too_old' | 'not_here'>;  // not_here: paid API or stand-in transport
  yesKey: { credentialId: string } | null;                     // of the device that asks
  waiting: { threadId: string; calls: number }[];
}
export type CallState = 'waiting' | 'allowed' | 'running' | 'done' | 'failed' | 'refused' | 'stopped' | 'unknown';
export type CallReason =                                       // tool_calls.reason; the screen has one sentence for each
  | 'said_no' | 'nobody' | 'unattended' | 'switched_off' | 'tool_changed' | 'too_many' | 'too_big' | 'away' | 'sign_in'
  | 'too_slow' | 'lost' | 'service_error' | 'restarted' | 'program_gone';
/** It went out to the service, and something may have come back, if only the words of a refusal. */
export const mayHaveAnswered = ({ state, reason }: { state: CallState; reason?: CallReason | null }): boolean =>
  state === 'done' || state === 'unknown' || (state === 'failed' && ['service_error', 'lost', 'too_slow'].includes(reason ?? ''));
/** Why a call waits for a yes. `mixed`: something from another connection or from project files was already read for this question. */
export type AskedBecause = 'rule' | 'secret' | 'again' | 'address' | 'long' | 'mixed' | 'unlisted';
export interface ToolCallView {
  id: string; runId: string; messageId: string; agent: ProviderId;
  connection: string; tool: string; title: string; looks: boolean; short: string;   // first text value, at most 80 characters
  state: CallState; because?: AskedBecause; reason?: CallReason; words?: string;    // words: of the service or of the owner's No
  decidedBy?: 'owner' | 'rule'; decidedOn?: string; doneBeforeAt?: number;
  mayBeDone?: boolean;                                         // with doneBeforeAt: nobody knows whether it was done then
  holdsTask?: boolean;                                         // a scheduled task leaves out the same change until the owner has looked
  askedAt: number; untilAt?: number; decidedAt?: number; endedAt?: number;
  question?: { args: [name: string, value: string][]; webInTurn: number; digest: string; challenges: { once: string; always: string } | null; addresses?: string[]; runs?: string[]; writers?: ProviderId[]; hasFiles?: boolean; isFree?: boolean };
}                                                              // question: only while state = 'waiting'; addresses: with because = 'address'; runs, writers, hasFiles: with because = 'mixed', the runs for the same question, the linked AIs that have written in them, and whether texts of the project were read there; isFree: this tool runs without asking otherwise
export interface ToolCallDetail extends ToolCallView { args: [string, string][]; result: string | null; resultChars: number | null }
export type OwnerAct =
  | { do: 'use'; thread: string | null; connection: string }   // null: the next conversation this device starts
  | { do: 'answer'; call: string; digest: string; answer: 'once' | 'always' }
  | { do: 'schedule_on'; task: string; digest: string }        // Library: a task that uses a connection; digest of its ceiling
  | { do: 'project_in'; thread: string | null; project: string; media: boolean };   // a copy into the workspace; media: with pictures, fonts and sounds; null as above
export interface OwnerProof { clientData: string; authData: string; signature: string }                  // base64url
export type AnswerBody = { answer: 'no'; why?: string } | { answer: 'once' | 'always'; digest: string; proof: OwnerProof };
export type AnswerResult = 'taken' | 'already' | 'over' | 'other' | 'proof_old' | 'proof_wrong' | 'no_key';
/** Where a route says no: only the Mac can give more, a turn would have too many tools, or this device has to switch it on again. */
export type ConnectionCode = 'needs_mac' | 'too_many_tools' | 'switch_on_again' | 'needs_yes';
/** Stands beside `needs_yes`: what a scheduled task may do while nobody is there, and what to sign to switch it on. */
export interface TaskYes {
  /** For `{ do: 'schedule_on' }`. Null: this device cannot say yes. */
  challenge: string | null;
  /** The connections with the titles of the tools that would run without asking. */
  uses: { name: string; looks: string[]; changes: string[] }[];
  /** What else it reads. Something of all that can end up in a connection, because nobody is asked. */
  web: boolean;
  folder: string | null;
}
export type LowerBody = { isOn?: false; withoutAgents?: ProviderId[]; tools?: Record<string, 'off' | 'ask'> };

/** What the engine opens for one message and hands to the adapter. Only the server has one. */
export interface TurnGateway {
  readonly port: number; readonly key: string;
  readonly tools: readonly { given: string; title: string }[];
  /** Tools that were too much for this agent, with their connection: 'Notes, Create page'. */
  readonly leftOut?: readonly string[];
  readonly facts: { services: string[]; mayAct: boolean; unattended: boolean; done: string[] };   // for prependTurnFacts
  /** Time so far with at least one open call. The quiet limit does not count it. */
  heldMs(): number;
  /** The part of it that waited for the owner. The total limit does not count that. */
  ownerMs(): number;
  wasAsked(): boolean;                    // the program read the tool list
  used(): boolean;                        // at least one call went out to a service
  close(): void;                          // the key is dead, open calls end
}
