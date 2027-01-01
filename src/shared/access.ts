import { z } from 'zod';
import type { AgentMap, BuiltInId, ProviderId } from './types.js';

/**
 * What an agent may use while it answers.
 *
 * Three things decide it, and all of them must say yes:
 * 1. the owner's limit for that agent ("Your AIs", `provider_access`),
 * 2. what this conversation has switched on (`webAccess`, `workspaceId`),
 * 3. what the provider's transport can do (`ProviderCapabilities.access`).
 *
 * Connections go through the same three: who may use one at all, where it is on, and what the transport can do. So does the
 * workspace, a computer of its own for the agents of one conversation. It never goes together with a folder or a connection.
 *
 * Nothing is on in a new conversation, so agents only chat until the owner says otherwise.
 * Commands run only in a workspace, and never on this computer. Changes to files are only suggested, in a copy of the folder.
 */
export interface AgentAccess {
  /** Search the web. Opening arbitrary pages is not included. */
  web: boolean;
  /** Read, list and search files inside the conversation's project folder. */
  files: boolean;
  /** Suggest file changes. They wait in the app until the owner has seen them and says yes. */
  changes: boolean;
}

/** What one agent may use in one run. */
export interface RunAgentAccess extends AgentAccess {
  /** The agent cannot open files itself, so the app sends it the texts it needs. */
  text?: boolean;
  /** Ids of the connections it may use, sorted. Absent: none. */
  connections?: string[];
  /** It may work in the workspace of the conversation. Absent: no. */
  machine?: true;
  /** Only in a ceiling: the tools it may use without anybody there, each as `<connection id>:<tool>#<digest>`. */
  tools?: string[];
}

export const NO_ACCESS: Readonly<AgentAccess> = Object.freeze({ web: false, files: false, changes: false });

/** The owner's limits until they change them. */
export const DEFAULT_ACCESS_LIMITS: Readonly<Record<BuiltInId, AgentAccess>> = Object.freeze({
  antigravity: { web: false, files: false, changes: false },
  claude: { web: true, files: true, changes: false },
  grok: { web: true, files: true, changes: false },
  codex: { web: true, files: true, changes: false },
});

export const AccessLimitPatchSchema = z
  .object({ web: z.boolean().optional(), files: z.boolean().optional(), changes: z.boolean().optional() })
  .refine((v) => v.web !== undefined || v.files !== undefined || v.changes !== undefined, {
    message: 'Choose what to change: web, files or changes.',
  });
export type AccessLimitPatch = z.infer<typeof AccessLimitPatchSchema>;

/** Passed to an adapter for one turn. Absent means chat only. */
export interface TurnAccess {
  web: boolean;
  /** Canonical path of the one folder the agent may read, or null. The copy, where there is one. */
  projectDir: string | null;
  /** The agent may suggest file changes in its answer. No CLI ever gets a tool that writes. */
  changes: boolean;
  /** The agent gets file texts from the app instead of a folder. */
  text?: boolean;
  /** Ids of the connections it may use on this turn, sorted. Absent: none. */
  connections?: string[];
  /** It works in the workspace of the conversation on this turn. */
  machine?: true;
}

/** Stored in a run's `configSnapshot.access` when it starts. */
export interface RunAccessSnapshot {
  web: boolean;
  projectId: string | null;
  projectName: string | null;
  /** Changes were on in the conversation, for a folder that is open for them. Missing in older runs: no. */
  changes?: boolean;
  agents: AgentMap<RunAgentAccess>;
  /** The connections that were on in the conversation, with their names of then. Missing: none. */
  connections?: { id: string; name: string }[];
  /**
   * The run works in the workspace of its conversation. `knowsYou`: with what is known about the owner. `project`: whose copy is
   * in there, and whether changes to it may be suggested. Missing: without one.
   */
  machine?: { knowsYou: boolean; project?: { id: string; name: string; suggests: boolean } };
  /** The most the agents may use in this run, whatever is allowed meanwhile. Missing: no such limit. */
  ceiling?: RunCeiling;
}

/** What a new run may use, when that is not what the conversation has switched on now. Never more than that is given. */
export interface AccessChoice extends Pick<RunAccessSnapshot, 'web' | 'projectId' | 'changes'> {
  /** Ids. Absent: none. */
  connections?: string[];
  /** Only where the conversation still has it switched on. Absent: without the workspace. */
  machine?: true;
  /** In the workspace, but the project of the conversation does not go in for this run. */
  withoutProject?: true;
}

/** The same choice as that of an earlier run, for one that repeats its question. */
export const choiceOf = ({ web, projectId, changes, connections, machine }: RunAccessSnapshot): AccessChoice => ({
  web,
  projectId,
  changes,
  ...(connections ? { connections: connections.map(({ id }) => id) } : {}),
  ...(machine ? { machine: true } : {}),
});

/** The most each agent may use in a run. An agent that is not named here may use nothing. */
export type RunCeiling = AgentMap<RunAgentAccess>;

/** The lower of the two in every point. A point that `most` lacks counts as not allowed. Nothing with a ceiling has a workspace. */
export function underCeiling(access: RunAgentAccess, most: RunAgentAccess | undefined): RunAgentAccess {
  if (!most) return access;
  const connections = inBoth(access.connections, most.connections);
  return {
    web: access.web && most.web,
    files: access.files && most.files,
    changes: access.changes && most.changes,
    ...(access.text && most.text ? { text: true } : {}),
    ...(connections.length > 0 ? { connections } : {}),
  };
}

export const inBoth = (some: readonly string[] | undefined, others: readonly string[] | undefined): string[] =>
  (some ?? []).filter((id) => others?.includes(id));

export function effectiveAccess(
  limit: AgentAccess,
  conversation: { web: boolean; hasProject: boolean; changes?: boolean },
  supported: AgentAccess,
): RunAgentAccess {
  const seesFolder = limit.files && conversation.hasProject;
  // An agent without file tools can still suggest changes: the app sends it the texts.
  const inCopy = seesFolder && conversation.changes === true && supported.changes;
  return {
    web: limit.web && conversation.web && supported.web,
    files: seesFolder && supported.files,
    changes: inCopy && limit.changes,
    ...(inCopy && !supported.files ? { text: true } : {}),
  };
}

/**
 * What the owner types on the Mac to open a folder for suggested changes. No route can do it. It can
 * only be copied as it is when a name with other characters is in quotes.
 */
export function allowChangesCommand(folder: string): string {
  const name = /^[\p{L}\p{N}._-]+$/u.test(folder) ? folder : `'${folder.replaceAll("'", `'\\''`)}'`;
  return `npm run projects -- changes ${name} on`;
}

/** A folder agents can read. The path itself is only ever shown on the Mac. */
export interface ProjectSummary {
  id: string;
  name: string;
  /** False when the folder has been moved, deleted or is no longer allowed. */
  available: boolean;
  /** Opened on the Mac for suggested changes. */
  changes: boolean;
}

/** What the owner allows one agent. */
export interface AccessEntry {
  provider: ProviderId;
  limit: AgentAccess;
  /** What the configured transport can do. A switch the transport cannot honour is shown disabled. */
  supported: AgentAccess;
  /** Where changes are on, the app sends this agent file texts, because it cannot open the folder. */
  text?: boolean;
}

export interface AccessOverview {
  agents: AccessEntry[];
  /** Linked AIs, in a list of their own because older apps know only the four. */
  linked?: AccessEntry[];
  projects: ProjectSummary[];
}

/** A web page an answer relied on. */
export const CitationSchema = z.object({
  url: z
    .string()
    .max(2000)
    .regex(/^https?:\/\//i),
  title: z.string().max(300).optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const ACTIVITY_KINDS = [
  'web_search',
  'read_file',
  'search_files',
  'list_files',
  'change_file',
  'connection',
  'other',
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** One thing an agent used, or tried to use and was refused. */
export const ToolActivitySchema = z.object({
  kind: z.enum(ACTIVITY_KINDS),
  /** The search words, the path relative to the project folder, or the connection with its tool. Never an absolute path. */
  detail: z.string().max(300).optional(),
  outcome: z.enum(['used', 'refused', 'failed']),
  /** The row in `tool_calls` that says more about it. */
  callId: z.string().max(40).optional(),
});
export type ToolActivity = z.infer<typeof ToolActivitySchema>;

export const MAX_CITATIONS_PER_MESSAGE = 30;
export const MAX_ACTIVITY_PER_MESSAGE = 60;
