import type { ProviderId } from '../../shared/types.js';
import type { ToolActivity } from '../../shared/access.js';
import type { AskedBecause, CallReason, CallState, ProblemKind, ToolNews, ToolRule } from '../../shared/connections.js';
export type JsonObject = Record<string, unknown>;
export type ConnectionTarget =
  /** `url` holds only the origin when the full address is secret; that one lies in `ConnectionKeys.url`. `atHome`: http and private addresses, for this one host. */
  | { url: string; hosts?: string[]; atHome?: true; clientId?: string }
  | { package: string; version: string; entry: string; args: string[]; folder?: string; internet: boolean; variables: string[] };
export interface ConnectionTool {
  name: string; given: string; title: string; description: string; schema: JsonObject;   // as approved; agents see only this
  looks: boolean; rule: ToolRule; digest: string; news?: ToolNews; unusable?: string;
}
export interface ConnectionRecord {
  id: string; slug: string; name: string; service: string | null; kind: 'web' | 'program'; target: ConnectionTarget;
  isOn: boolean; agents: ProviderId[]; tools: ConnectionTool[]; problem: { kind: ProblemKind; at: number } | null;
  fromPlugin: string | null; lookedAt: number | null; updatedAt: number;
}
/** What the engine opens for one message and hands to the adapter. */
export interface TurnGateway {
  readonly port: number; readonly key: string;
  readonly tools: readonly { given: string; title: string }[];
  readonly facts: { services: string[]; mayAct: boolean; unattended: boolean; done: string[] };   // for prependTurnFacts
  /** Time so far with at least one open call. The quiet limit does not count it. */
  heldMs(): number;
  /** The part of it that waited for the owner. The total limit does not count that. */
  ownerMs(): number;
  wasAsked(): boolean;                    // the program read the tool list
  used(): boolean;                        // at least one call went out to a service
  close(): void;                          // the key is dead, open calls end
}
export interface GatewayTurn {
  threadId: string; runId: string; messageId: string; agent: ProviderId; connections: readonly string[];
  may: 'look' | 'act'; unattended: boolean; ceiling?: readonly string[];
  onActivity(activity: ToolActivity): void;                  // with callId; the engine stores it
}
export interface Connections {
  open(turn: GatewayTurn): Promise<TurnGateway | null>;      // null: no tool is left for this turn
  recover(): void; stop(): Promise<void>;
}
export const NO_CONNECTIONS: Connections = { open: async () => null, recover() {}, stop: async () => {} };
export interface RawTool { name: string; title?: string; description?: string; inputSchema: JsonObject; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }
export interface ServiceClient {
  listTools(signal: AbortSignal): Promise<{ tools: RawTool[]; unusable: { name: string; why: string }[] }>;
  call(tool: string, args: JsonObject, o: { signal: AbortSignal; onSent(): void }): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}
export class ServiceError extends Error { constructor(readonly kind: ProblemKind | 'slow' | 'lost', message: string) { super(message); } }
export type OpenService = (connection: ConnectionRecord, signal: AbortSignal) => Promise<ServiceClient>;
export interface YesKey { credentialId: string; spki: string; alg: -7 | -257; rpId: string; at: number }
export interface CallRow {                  // the columns of tool_calls
  id: string; threadId: string; runId: string; messageId: string; agentId: ProviderId; connectionId: string; connectionName: string;
  tool: string; title: string; looks: boolean; argsJson: string; digest: string; state: CallState;
  askedBecause: AskedBecause | null; decidedBy: 'owner' | 'rule' | null; decidedOn: string | null; reason: CallReason | null; words: string | null;
  resultText: string | null; resultChars: number | null;
  askedAt: number; untilAt: number | null; decidedAt: number | null; sentAt: number | null; endedAt: number | null;
}
export type NewCall = Pick<CallRow, 'id' | 'threadId' | 'runId' | 'messageId' | 'agentId' | 'connectionId' | 'connectionName' | 'tool' | 'title' | 'looks' | 'argsJson' | 'digest' | 'state' | 'askedAt'> & Partial<CallRow>;
export type CallPatch = Partial<Omit<CallRow, 'id' | 'threadId' | 'argsJson' | 'digest' | 'state'>>;
/** One change on the page on the Mac. It counts only for the copy of the tool that was shown there. */
export interface ToolChange { name: string; digest: string; rule?: ToolRule; looks?: boolean }
export type NewConnection = Pick<ConnectionRecord, 'slug' | 'name' | 'service' | 'kind' | 'target' | 'fromPlugin'>;
/** `data/connections/<id>.json`, never anywhere else. */
export interface ConnectionKeys {
  /** The full address, when a part of it is a key. */
  url?: string;
  headers?: Record<string, string>; variables?: Record<string, string>;
  signIn?: {
    issuer: string; clientId: string; clientSecret?: string; accessToken: string; refreshToken?: string; endsAt?: number;
    /** Where and for which service the key is renewed. Without them it is not. */
    tokenUrl?: string; resource?: string; secretInHeader?: boolean;
  };
}
