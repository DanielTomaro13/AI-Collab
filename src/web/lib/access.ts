import type {
  AccessOverview,
  AgentAccess,
  Citation,
  ProjectSummary,
  RunAccessSnapshot,
  ToolActivity,
} from '../../shared/access.js';
import { isBuiltIn, type MessageRecord, type PlanCheck, type ProviderId, type RunRecord } from '../../shared/types.js';
import type { MessageHere } from './tool-calls.js';

/** What one conversation has switched on. */
export interface ConversationChoices {
  webAccess: boolean;
  workspaceId: string | null;
  /** Agents may suggest changes to the files of that folder. */
  changeFiles: boolean;
  planCheck: PlanCheck;
}

export const NEW_CONVERSATION: Readonly<ConversationChoices> = Object.freeze({
  webAccess: false,
  workspaceId: null,
  changeFiles: false,
  planCheck: 'deep',
});

/** Conversations cached before these settings existed do not carry them. */
export function readChoices(thread: Partial<ConversationChoices> | null): ConversationChoices {
  if (!thread) return { ...NEW_CONVERSATION };
  return {
    webAccess: thread.webAccess ?? false,
    workspaceId: thread.workspaceId ?? null,
    changeFiles: thread.changeFiles ?? false,
    planCheck: thread.planCheck ?? 'deep',
  };
}

/** Suggesting changes is allowed for one folder, so with another folder it is off until asked for again. */
export function withFolderChange<T extends Partial<ConversationChoices>>(
  patch: T,
  now: Pick<ConversationChoices, 'workspaceId'>,
): T {
  const { workspaceId } = patch;
  return workspaceId === undefined || workspaceId === now.workspaceId ? patch : { changeFiles: false, ...patch };
}

export function findProject(
  overview: AccessOverview | null,
  projectId: string | null,
): ProjectSummary | null {
  if (!projectId) return null;
  return (
    overview?.projects.find((p) => p.id === projectId) ?? {
      id: projectId,
      name: 'Project folder',
      // Until the list has loaded nothing is known to be wrong with it.
      available: overview === null,
      changes: overview === null,
    }
  );
}

/** Changes are switched on here, and the folder is still open for them on the Mac. */
export const mayChange = (choices: ConversationChoices, project: ProjectSummary | null): boolean =>
  choices.changeFiles && project !== null && project.changes;

/**
 * The state of a conversation in a few words, such as `Web`, `Reads: shop`, `Changes: shop`, `Web + Notion`, `Workspace` or
 * `Workspace: shop`. `inIt`: the folder with a copy in the workspace.
 */
export function describeChoices(
  choices: ConversationChoices,
  project: ProjectSummary | null,
  services: readonly string[] = [],
  hasWorkspace = false,
  inIt?: string,
): string {
  // Never together with a folder or a connection.
  if (hasWorkspace) return `${choices.webAccess ? 'Web + workspace' : 'Workspace'}${inIt ? `: ${inIt}` : ''}`;
  const connections = services.length > 1 ? `${services.length} connections` : services[0];
  if (!connections) return describeOwn(choices, project);
  const isAlone = !choices.webAccess && !project;
  return isAlone ? connections : `${describeOwn(choices, project)} + ${connections}`;
}

function describeOwn(choices: ConversationChoices, project: ProjectSummary | null): string {
  if (project && mayChange(choices, project)) {
    return choices.webAccess ? `Web + changes: ${project.name}` : `Changes: ${project.name}`;
  }
  if (choices.webAccess && project) return `Web + ${project.name}`;
  if (choices.webAccess) return 'Web';
  if (project) return `Reads: ${project.name}`;
  return 'Chat only';
}

/** `null` when the agent can use it, otherwise why it cannot. */
export type AccessBlock = 'not_chosen' | 'settings' | 'unread' | 'all_off' | 'connection' | 'folder' | 'mac' | 'too_old' | 'paid' | 'linked' | null;

export interface AgentAccessState {
  agentId: ProviderId;
  web: AccessBlock;
  files: AccessBlock;
  /** Only while changes are switched on in the conversation. */
  changes?: AccessBlock;
  /** It cannot open files. The app sends it their text instead. */
  filesAsText?: boolean;
}

function firstBlock(chosen: boolean, limit: boolean, supported: boolean, agentId: ProviderId): AccessBlock {
  if (!chosen) return 'not_chosen';
  if (!supported) return isBuiltIn(agentId) ? 'connection' : 'linked';
  return limit ? null : 'settings';
}

export function describeAgentAccess(
  overview: AccessOverview,
  agents: ProviderId[],
  choices: ConversationChoices,
): AgentAccessState[] {
  const none: AgentAccess = { web: false, files: false, changes: false };
  const project = findProject(overview, choices.workspaceId);
  return agents.map((agentId) => {
    const entry = overview.agents.find((a) => a.provider === agentId);
    const limit = entry?.limit ?? none;
    const supported = entry?.supported ?? none;
    const changing = mayChange(choices, project);
    const filesAsText = changing && !supported.files && supported.changes;
    const inFolder = (block: AccessBlock): AccessBlock =>
      block === null && !project?.available ? 'folder' : block;
    const files = inFolder(firstBlock(project !== null, limit.files, supported.files || filesAsText, agentId));
    return {
      agentId,
      web: firstBlock(choices.webAccess, limit.web, supported.web, agentId),
      files,
      ...(changing ? { changes: firstBlock(true, limit.changes, supported.changes, agentId) ?? files } : {}),
      ...(filesAsText ? { filesAsText } : {}),
    };
  });
}

export const BLOCK_REASONS: Record<Exclude<AccessBlock, null>, string> = {
  not_chosen: 'Off',
  settings: 'Off under Your AIs',
  unread: 'Not while it may not read files',
  all_off: 'Switched off',
  connection: 'Not possible with this connection',
  folder: 'Folder not found on the Mac',
  mac: 'Not allowed on your Mac',
  too_old: 'Update it on your Mac',
  paid: 'Not over the paid API',
  linked: 'Not possible for a linked AI',
};

/** What a run was allowed to use, stored with it when it started. */
export function readRunAccess(run: RunRecord): string | null {
  const snapshot = run.configSnapshot?.access as Partial<RunAccessSnapshot> | undefined;
  if (!snapshot || typeof snapshot !== 'object') return null;
  const name = typeof snapshot.projectName === 'string' ? snapshot.projectName : null;
  const services = (snapshot.connections ?? []).map((one) => one.name);
  const hasWorkspace = Boolean(snapshot.machine);
  if (!snapshot.web && !name && services.length === 0 && !hasWorkspace) return null;
  return describeChoices(
    { ...NEW_CONVERSATION, webAccess: Boolean(snapshot.web), changeFiles: snapshot.changes === true },
    name ? { id: '', name, available: true, changes: true } : null,
    services,
    hasWorkspace,
  );
}

/** Ids of the connections that were on for a run. */
export function connectionsOfRun(run: RunRecord | null): string[] {
  const { connections = [] } = (run?.configSnapshot?.access ?? {}) as Partial<RunAccessSnapshot>;
  return connections.map(({ id }) => id);
}

/** What of that the agents of a run may still use, by the limits and folders of now. */
export function describeAccessLeft(
  run: RunRecord,
  agents: ProviderId[],
  overview: AccessOverview | null,
): string | null {
  const had = readRunAccess(run);
  if (!had || !overview) return had;
  const { web, projectId, changes, machine } = run.configSnapshot.access as Partial<RunAccessSnapshot>;
  const choices: ConversationChoices = {
    ...NEW_CONVERSATION,
    webAccess: Boolean(web),
    workspaceId: projectId ?? null,
    changeFiles: changes === true,
  };
  const states = describeAgentAccess(overview, agents, choices);
  const left: ConversationChoices = {
    ...choices,
    webAccess: states.some((state) => state.web === null),
    workspaceId: states.some((state) => state.files === null) ? choices.workspaceId : null,
    changeFiles: states.some((state) => state.changes === null),
  };
  if (!left.webAccess && !left.workspaceId && !machine) return null;
  return describeChoices(left, findProject(overview, left.workspaceId), [], Boolean(machine));
}

export interface SafeLink {
  href: string;
  host: string;
  title: string;
}

/** Only web links, without a user name or password in them. Everything else is left out. */
export function toSafeLinks(citations: readonly Citation[] | undefined): SafeLink[] {
  const seen = new Set<string>();
  const links: SafeLink[] = [];
  for (const citation of citations ?? []) {
    let url: URL;
    try {
      url = new URL(citation.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    url.username = '';
    url.password = '';
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const host = url.hostname.replace(/^www\./, '');
    links.push({ href: url.href, host, title: citation.title?.trim() || host });
  }
  return links;
}

/** Every source in a list of messages, without repeats. */
export function collectCitations(messages: readonly MessageRecord[]): Citation[] {
  const byUrl = new Map<string, Citation>();
  for (const citation of messages.flatMap((m) => m.citations ?? [])) {
    const known = byUrl.get(citation.url);
    if (!known || (!known.title && citation.title)) byUrl.set(citation.url, citation);
  }
  return [...byUrl.values()];
}

export interface ActivitySummary {
  searches: string[];
  files: string[];
  /** Files it changed, added or deleted in the copy. */
  changed: string[];
  /** Folders or patterns the agent looked through. */
  lookups: string[];
  other: string[];
  /** Steps in connections, however they ended. */
  connections: ToolActivity[];
  problems: Array<{ text: string; outcome: 'refused' | 'failed'; note?: string }>;
}

const TRIED: Record<ToolActivity['kind'], string> = {
  web_search: 'search the web',
  read_file: 'read a file',
  search_files: 'search the files',
  list_files: 'list the files',
  change_file: 'change a file',
  connection: 'use a connection',
  other: 'use a tool',
};

const unique = (items: Array<string | undefined>): string[] => [
  ...new Set(items.flatMap((item) => (item?.trim() ? [item.trim()] : []))),
];

export function summarizeActivity(activity: readonly ToolActivity[] | undefined): ActivitySummary {
  const all = activity ?? [];
  const connections = all.filter((a) => a.kind === 'connection');
  const list = connections.length > 0 ? all.filter((a) => a.kind !== 'connection') : all;
  const used = (...kinds: Array<ToolActivity['kind']>) =>
    list.filter((a) => a.outcome === 'used' && kinds.includes(a.kind));
  return {
    searches: unique(used('web_search').map((a) => a.detail ?? 'the web')),
    files: unique(used('read_file').map((a) => a.detail ?? 'a file')),
    changed: unique(used('change_file').map((a) => a.detail ?? 'a file')),
    lookups: unique(used('list_files', 'search_files').map((a) => a.detail ?? 'the project folder')),
    other: unique(used('other').map((a) => a.detail ?? 'another tool')),
    connections,
    problems: list.flatMap((a) =>
      a.outcome === 'used'
        ? []
        : [
            {
              outcome: a.outcome,
              text: a.detail ? `${TRIED[a.kind]}: ${a.detail}` : TRIED[a.kind],
              ...(a.kind === 'change_file' && a.outcome === 'failed'
                ? { note: 'The change did not fit, so the file stayed as it was.' }
                : a.kind === 'change_file'
                  ? { note: 'None of the changes in this answer were kept.' }
                  : {}),
            },
          ],
    ),
  };
}

/** The newest thing an agent is doing, in words, while it answers. */
export function describeLatestActivity(message: MessageHere | null): string | null {
  if (message?.waitsForYes) return 'Waits for your yes';
  const latest = message?.activity?.[message.activity.length - 1];
  if (!latest || latest.outcome !== 'used') return null;
  const detail = latest.detail?.trim();
  switch (latest.kind) {
    case 'web_search':
      return detail ? `Searching: ${detail}` : 'Searching the web';
    case 'read_file':
      return detail ? `Reading ${detail}` : 'Reading a file';
    case 'search_files':
      return detail ? `Looking in the files for ${detail}` : 'Searching the files';
    case 'list_files':
      return detail ? `Looking through ${detail}` : 'Looking through the files';
    case 'change_file':
      return detail ? `Changing ${detail}` : 'Changing a file';
    case 'connection':
      return detail ?? 'Using a connection';
    default:
      return detail ? `Using ${detail}` : null;
  }
}
