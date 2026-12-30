import type { ProviderId } from './types.js';
export type ToolRule = 'off' | 'ask' | 'free';                 // free = "Runs without asking"
export type ToolNews = 'new' | 'changed' | 'gone';
export type ProblemKind = 'sign_in' | 'away' | 'refused' | 'old_form' | 'not_finished' | 'no_sandbox';
export interface ToolView { name: string; title: string; description: string; looks: boolean; rule: ToolRule; news?: ToolNews; unusable?: string }
export interface ConnectionView {
  id: string; name: string; service: string | null; kind: 'web' | 'program'; isOn: boolean;   // service answers the wish connection:<service>
  problem: { kind: ProblemKind; at: number } | null;
  agents: ProviderId[]; tools: ToolView[];
  isOnHere?: boolean; challenge?: string;                      // only when asked for a conversation: to switch it on there
}
export interface ConnectionsOverview {
  connections: ConnectionView[];
  agents: Record<ProviderId, 'yes' | 'too_old' | 'not_here'>;  // not_here: paid API or stand-in transport
  yesKey: { credentialId: string } | null;                     // of the device that asks
  waiting: { threadId: string; calls: number }[];
}
export type CallState = 'waiting' | 'allowed' | 'running' | 'done' | 'failed' | 'refused' | 'stopped' | 'unknown';
export type CallReason =                                       // tool_calls.reason; the screen has one sentence for each
  | 'said_no' | 'nobody' | 'unattended' | 'switched_off' | 'tool_changed' | 'too_many' | 'too_big' | 'away' | 'sign_in'
  | 'too_slow' | 'lost' | 'service_error' | 'restarted' | 'program_gone';
/** Why a call waits for a yes. `mixed`: this run already got something from another connection or from project files. */
export type AskedBecause = 'rule' | 'secret' | 'again' | 'address' | 'long' | 'mixed' | 'unlisted';
export interface ToolCallView {
  id: string; runId: string; messageId: string; agent: ProviderId;
  connection: string; tool: string; title: string; looks: boolean; short: string;   // first text value, at most 80 characters
  state: CallState; because?: AskedBecause; reason?: CallReason; words?: string;    // words: of the service or of the owner's No
  decidedBy?: 'owner' | 'rule'; decidedOn?: string; doneBeforeAt?: number;
  askedAt: number; untilAt?: number; decidedAt?: number; endedAt?: number;
  question?: { args: [name: string, value: string][]; webInTurn: number; digest: string; challenges: { once: string; always: string } | null };
}                                                              // question: only while state = 'waiting'
export interface ToolCallDetail extends ToolCallView { args: [string, string][]; result: string | null; resultChars: number | null }
export type OwnerAct =
  | { do: 'use'; thread: string | null; connection: string }   // null: the next conversation this device starts
  | { do: 'answer'; call: string; digest: string; answer: 'once' | 'always' }
  | { do: 'schedule_on'; task: string; digest: string };       // Library: a task that uses a connection; digest of its ceiling
export interface OwnerProof { clientData: string; authData: string; signature: string }                  // base64url
export type AnswerBody = { answer: 'no'; why?: string } | { answer: 'once' | 'always'; digest: string; proof: OwnerProof };
export type AnswerResult = 'taken' | 'already' | 'over' | 'other' | 'proof_old' | 'proof_wrong' | 'no_key';
export type LowerBody = { isOn?: false; withoutAgents?: ProviderId[]; tools?: Record<string, 'off' | 'ask'> };
