import { z } from 'zod';
import type { ProviderId } from './types.js';

/**
 * What an agent may use while it answers.
 *
 * Three things decide it, and all of them must say yes:
 * 1. the owner's limit for that agent (Settings, `provider_access`),
 * 2. what this conversation has switched on (`webAccess`, `workspaceId`),
 * 3. what the provider's transport can do (`ProviderCapabilities.access`).
 *
 * Nothing is on in a new conversation, so agents only chat until the owner says otherwise.
 * Running commands and changing files are never offered.
 */
export interface AgentAccess {
  /** Search the web. Opening arbitrary pages is not included. */
  web: boolean;
  /** Read, list and search files inside the conversation's project folder. */
  files: boolean;
}

export const NO_ACCESS: Readonly<AgentAccess> = Object.freeze({ web: false, files: false });

/** The owner's limits until they change them. */
export const DEFAULT_ACCESS_LIMITS: Readonly<Record<ProviderId, AgentAccess>> = Object.freeze({
  antigravity: { web: false, files: false },
  claude: { web: true, files: true },
  grok: { web: true, files: true },
  codex: { web: true, files: true },
});

export const AccessLimitPatchSchema = z
  .object({ web: z.boolean().optional(), files: z.boolean().optional() })
  .refine((v) => v.web !== undefined || v.files !== undefined, {
    message: 'Choose what to change: web or files.',
  });
export type AccessLimitPatch = z.infer<typeof AccessLimitPatchSchema>;

/** Passed to an adapter for one turn. Absent means chat only. */
export interface TurnAccess {
  web: boolean;
  /** Canonical path of the one folder the agent may read, or null. */
  projectDir: string | null;
}

/** Stored in a run's `configSnapshot.access` when it starts. */
export interface RunAccessSnapshot {
  web: boolean;
  projectId: string | null;
  projectName: string | null;
  agents: Partial<Record<ProviderId, AgentAccess>>;
}

export function effectiveAccess(
  limit: AgentAccess,
  conversation: { web: boolean; hasProject: boolean },
  supported: AgentAccess,
): AgentAccess {
  return {
    web: limit.web && conversation.web && supported.web,
    files: limit.files && conversation.hasProject && supported.files,
  };
}

/** A folder agents can read. The path itself is only ever shown on the Mac. */
export interface ProjectSummary {
  id: string;
  name: string;
  /** False when the folder has been moved, deleted or is no longer allowed. */
  available: boolean;
}

export interface AccessOverview {
  agents: Array<{
    provider: ProviderId;
    limit: AgentAccess;
    /** What the configured transport can do. A switch the transport cannot honour is shown disabled. */
    supported: AgentAccess;
  }>;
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

export const ACTIVITY_KINDS = ['web_search', 'read_file', 'search_files', 'list_files', 'other'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** One thing an agent used, or tried to use and was refused. */
export const ToolActivitySchema = z.object({
  kind: z.enum(ACTIVITY_KINDS),
  /** The search words, or the path relative to the project folder. Never an absolute path. */
  detail: z.string().max(300).optional(),
  outcome: z.enum(['used', 'refused', 'failed']),
});
export type ToolActivity = z.infer<typeof ToolActivitySchema>;

export const MAX_CITATIONS_PER_MESSAGE = 30;
export const MAX_ACTIVITY_PER_MESSAGE = 60;
