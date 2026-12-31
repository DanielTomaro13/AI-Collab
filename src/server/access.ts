import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  effectiveAccess,
  inBoth,
  underCeiling,
  NO_ACCESS,
  allowChangesCommand,
  type AccessEntry,
  type AccessOverview,
  type RunAccessSnapshot,
  type RunAgentAccess,
  type RunCeiling,
  type TurnAccess,
} from '../shared/access.js';
import { AppError, ERROR_CODES } from '../shared/errors.js';
import {
  PROVIDER_IDS,
  isBuiltIn,
  valuesOf,
  type ProviderCapabilities,
  type ProviderId,
  type ThreadRecord,
} from '../shared/types.js';
import { copiesDirFor } from './changes/copies-dir.js';
import { programsDirFor } from './connections/programs-dir.js';
import { ConnectionStore } from './connections/store.js';
import type { ChangeService } from './changes/types.js';
import type { AppConfig } from './config.js';
import type { ProjectRecord, Repository } from './db/repo.js';

type AccessConfig = Pick<AppConfig, 'dataDir' | 'sandboxDir'> & { paths?: Pick<AppConfig['paths'], 'machinesDir'> };
type CapabilitySource = { getCapabilities(provider: ProviderId): ProviderCapabilities };

/** With the letter case that is on the disk: a Mac opens `~/library` as `~/Library`. */
function realPath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

const NOT_THERE = 'The folder does not exist.';

/** Folders that agents never get, with the home folder first. */
const closedPlaces = (config: AccessConfig, homeDir: string): string[] => [
  homeDir,
  config.dataDir,
  config.sandboxDir,
  copiesDirFor(config.sandboxDir),
  programsDirFor(config.sandboxDir),
  ...(config.paths ? [config.paths.machinesDir] : []),
];

/** The rule behind the looks below. `real` and `places` are paths as they are on the disk. */
function placeProblem(canonicalPath: string, stat: fs.Stats, real: string, places: readonly string[]): string | null {
  if (stat.isSymbolicLink() || real !== canonicalPath) return 'The folder is now a link to another place.';
  if (!stat.isDirectory()) return 'This is not a folder.';

  const [home = '', ...ownPlaces] = places;
  if (contains(canonicalPath, home)) return 'Choose a single project folder, not your home folder or a folder above it.';
  if (contains(home, canonicalPath)) {
    const top = path.relative(home, canonicalPath).split(path.sep)[0] ?? '';
    if (top.startsWith('.') || top === 'Library') {
      return 'Hidden folders and Library in your home folder hold logins and app data, so agents cannot read them.';
    }
  }
  for (const own of ownPlaces) {
    if (contains(canonicalPath, own) || contains(own, canonicalPath)) {
      return "The folder holds AI-Collab's own data.";
    }
  }
  return null;
}

/**
 * Why agents may not read a folder, or null when they may.
 * Checked when a folder is registered and again before every turn, because a folder can be
 * replaced by a link to somewhere else in between.
 */
export function projectPathProblem(
  canonicalPath: string,
  config: AccessConfig,
  homeDir: string = os.homedir(),
): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(canonicalPath);
  } catch {
    return NOT_THERE;
  }
  return placeProblem(canonicalPath, stat, realPath(canonicalPath), closedPlaces(config, homeDir).map(realPath));
}

/** `away`: it cannot be reached now, and may be back in a moment. `closed`: agents may not read what is there now. */
export type FolderState = 'open' | 'away' | 'closed';

/** The same look while a turn is going on. Nothing else waits for it, also when the disk does not answer. Never rejects. */
export async function lookAtFolder(
  canonicalPath: string,
  config: AccessConfig,
  homeDir: string = os.homedir(),
): Promise<FolderState> {
  try {
    const stat = await fs.promises.lstat(canonicalPath);
    const real = await fs.promises.realpath(canonicalPath);
    const places: string[] = [];
    for (const place of closedPlaces(config, homeDir)) {
      places.push(await fs.promises.realpath(place).catch(() => path.resolve(place)));
    }
    return placeProblem(canonicalPath, stat, real, places) === null ? 'open' : 'closed';
  } catch {
    return 'away';
  }
}

/** Checks a folder typed on the Mac and returns its canonical path. */
export function resolveNewProjectPath(input: string, config: AccessConfig, homeDir?: string): string {
  const canonical = realPath(input);
  const problem = projectPathProblem(canonical, config, homeDir);
  if (problem) {
    throw new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message: problem, status: 400 });
  }
  return canonical;
}

export function assertProjectExists(repo: Repository, projectId: string | null | undefined): void {
  if (projectId && !repo.getProject(projectId)) {
    throw new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'That project folder is not registered. Add it on the Mac with `npm run projects -- add <folder>`.',
      status: 400,
    });
  }
}

export function assertOpenForChanges({ name, changes }: Pick<ProjectRecord, 'name' | 'changes'>): void {
  if (changes) return;
  throw new AppError({
    code: ERROR_CODES.CHANGES_CLOSED,
    message: `“${name}” is closed for changes. Allow it on the Mac.`,
    status: 409,
    actionHint: `Run \`${allowChangesCommand(name)}\` on your Mac.`,
  });
}

/**
 * Throws unless this choice about file changes may be saved for a conversation. Switching them on
 * needs a folder that was opened for them on the Mac, and no changes to another folder that still
 * wait here. `thread` is missing for a new conversation.
 */
export function assertMayChangeFiles(
  { repo, changes }: { repo: Repository; changes: ChangeService },
  choice: { workspaceId?: string | null; changeFiles?: boolean },
  thread?: Pick<ThreadRecord, 'id' | 'workspaceId' | 'changeFiles'>,
): void {
  if (!choice.changeFiles) return;
  const folder = choice.workspaceId !== undefined ? choice.workspaceId : thread?.workspaceId;
  if (thread?.changeFiles && thread.workspaceId === folder) return;
  const project = folder ? repo.getProject(folder) : undefined;
  if (!project) {
    throw new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Choose a folder first. Then agents can suggest changes in it.',
      status: 400,
    });
  }
  assertOpenForChanges(project);
  if (thread) changes.assertMayUse(thread.id, project);
}

export function getAccessOverview(deps: {
  repo: Repository;
  adapters: CapabilitySource & { ids(): ProviderId[] };
  config: AccessConfig;
}): AccessOverview {
  const entryOf = (provider: ProviderId): AccessEntry => {
    const supported = { ...(deps.adapters.getCapabilities(provider).access ?? NO_ACCESS) };
    return {
      provider,
      limit: deps.repo.getAccessLimit(provider),
      supported,
      ...(supported.changes && !supported.files ? { text: true } : {}),
    };
  };
  const linked = deps.adapters.ids().filter((id) => !isBuiltIn(id));
  return {
    agents: PROVIDER_IDS.map(entryOf),
    ...(linked.length > 0 ? { linked: linked.map(entryOf) } : {}),
    projects: deps.repo.listProjects().map((p) => ({
      id: p.id,
      name: p.name,
      available: projectPathProblem(p.path, deps.config) === null,
      changes: p.changes,
    })),
  };
}

type Usable = ReturnType<ConnectionStore['usable']>;

/** Of the chosen connections, those that work now. Nobody who has chosen none is held up by a look at the others. */
const usableAmong = (repo: Repository, chosen: readonly string[] | undefined): Usable =>
  chosen?.length ? new ConnectionStore(repo.db).usable().filter(({ id }) => chosen.includes(id)) : [];

/** Those of them that the owner opened to this agent and that its program can use. */
function connectionsFor(agent: ProviderId, usable: Usable, adapters: CapabilitySource): { connections?: string[] } {
  const own = usable.filter(({ agents }) => agents.includes(agent)).map(({ id }) => id).sort();
  return own.length > 0 && adapters.getCapabilities(agent).connections === 'yes' ? { connections: own } : {};
}

/** The workspace of a conversation, and who may use it there now. `project`: a copy of it is in there, or goes in with the next question. */
export interface MachineHere {
  knowsYou: boolean;
  agents: readonly ProviderId[];
  project?: MachineProject;
}
export type MachineProject = NonNullable<NonNullable<RunAccessSnapshot['machine']>['project']>;

const machineFor = (agent: ProviderId, agents: readonly ProviderId[], adapters: CapabilitySource): { machine?: true } =>
  agents.includes(agent) && adapters.getCapabilities(agent).machine === 'yes' ? { machine: true } : {};

/** What each agent may use in a run that starts now. With `machine` there is no folder and no connection. */
export function snapshotRunAccess(deps: {
  repo: Repository;
  adapters: CapabilitySource;
  config: AccessConfig;
  thread: Pick<ThreadRecord, 'webAccess' | 'workspaceId' | 'changeFiles' | 'connections'>;
  agents: readonly ProviderId[];
  ceiling?: RunCeiling;
  machine?: MachineHere;
}): RunAccessSnapshot {
  const { ceiling, machine } = deps;
  const isPossible = (what: 'web' | 'files' | 'changes') => !ceiling || valuesOf(ceiling).some((most) => most[what]);
  const web = deps.thread.webAccess && isPossible('web');
  const folder = !machine && (isPossible('files') || isPossible('changes')) ? deps.thread.workspaceId : null;
  const project = folder ? deps.repo.getProject(folder) : undefined;
  const usable = project && projectPathProblem(project.path, deps.config) === null ? project : undefined;
  const changes = deps.thread.changeFiles && usable?.changes === true && isPossible('changes');
  const connections = usableAmong(deps.repo, machine ? undefined : deps.thread.connections)
    .filter(({ id }) => !ceiling || valuesOf(ceiling).some((most) => most.connections?.includes(id)));
  const agents: RunAccessSnapshot['agents'] = {};
  for (const agent of deps.agents) {
    const allowed = effectiveAccess(
      deps.repo.getAccessLimit(agent),
      { web, hasProject: Boolean(usable), changes },
      deps.adapters.getCapabilities(agent).access ?? NO_ACCESS,
    );
    agents[agent] = underCeiling(
      { ...allowed, ...connectionsFor(agent, connections, deps.adapters), ...(machine ? machineFor(agent, machine.agents, deps.adapters) : {}) },
      mostFor(agent, ceiling),
    );
  }
  return {
    web,
    projectId: usable?.id ?? null,
    projectName: usable?.name ?? null,
    changes,
    agents,
    ...(connections.length > 0 ? { connections: connections.map(({ id, name }) => ({ id, name })) } : {}),
    ...(machine ? { machine: { knowsYou: machine.knowsYou, ...(machine.project ? { project: machine.project } : {}) } } : {}),
    ...(ceiling ? { ceiling } : {}),
  };
}

const mostFor = (agent: ProviderId, ceiling: RunCeiling | undefined): RunAgentAccess | undefined =>
  ceiling && (ceiling[agent] ?? NO_ACCESS);

/** What an agent may use that takes over in a run: the run's choices, under the owner's limits of now. */
export function accessInRun(deps: {
  repo: Repository;
  adapters: CapabilitySource;
  config: AccessConfig;
  snapshot: RunAccessSnapshot;
  agent: ProviderId;
  /** Who may use the workspace of the conversation now. Missing: nobody. */
  machineAgents?: readonly ProviderId[];
}): RunAgentAccess {
  const { snapshot, agent, machineAgents = [], ...rest } = deps;
  const thread = {
    webAccess: snapshot.web,
    workspaceId: snapshot.projectId,
    changeFiles: snapshot.changes === true,
    connections: snapshot.connections?.map(({ id }) => id),
  };
  const { ceiling } = snapshot;
  const machine = snapshot.machine ? { ...snapshot.machine, agents: machineAgents } : undefined;
  return snapshotRunAccess({ ...rest, thread, agents: [agent], ceiling, machine }).agents[agent] ?? NO_ACCESS;
}

/**
 * What one agent may use on one turn. A run never gains access after it started, and it loses
 * access at once when the owner lowers a limit, removes the folder, closes it for changes or takes the workspace away.
 * A folder that is removed takes the workspace along in which a copy of it is.
 */
export function resolveTurnAccess(deps: {
  repo: Repository;
  adapters: CapabilitySource;
  config: AccessConfig;
  snapshot: RunAccessSnapshot | undefined;
  agent: ProviderId;
  /** The run's copy of the folder. Agents then read it instead of the folder; without it nothing can be changed. */
  copyDir?: string | null;
  /** Leaves out the look at the folder itself, which can take long. Only for a turn that is going on. */
  settingsOnly?: boolean;
  /** Who may use the workspace of the conversation now. Missing: nobody. */
  machineAgents?: readonly ProviderId[];
}): TurnAccess | undefined {
  const { snapshot, agent, repo } = deps;
  if (!snapshot) return undefined;
  const project = snapshot.projectId ? repo.getProject(snapshot.projectId) : undefined;
  const problem = project && !deps.settingsOnly ? projectPathProblem(project.path, deps.config) : null;
  // Whoever works in a copy that is there does not need the folder itself just now.
  const isAwayFromCopy = problem === NOT_THERE && Boolean(deps.copyDir && path.isAbsolute(deps.copyDir));
  const isUsable = project && (problem === null || isAwayFromCopy);
  const projectDir = isUsable ? project.path : null;
  const copyDir = projectDir && deps.copyDir ? deps.copyDir : null;
  const conversation = {
    web: snapshot.web,
    hasProject: projectDir !== null,
    changes: snapshot.changes === true && project?.changes === true && copyDir !== null,
  };
  // An agent added later ("+ Ask agent") was not in the snapshot; the conversation's choices still
  // apply, but it only reads.
  const chosen = snapshot.connections?.map(({ id }) => id);
  const granted: RunAgentAccess =
    snapshot.agents[agent] ?? { web: snapshot.web, files: snapshot.projectId !== null, changes: false, connections: chosen };
  const allowed = effectiveAccess(
    repo.getAccessLimit(agent),
    conversation,
    deps.adapters.getCapabilities(agent).access ?? NO_ACCESS,
  );
  const usable = usableAmong(repo, granted.connections);
  const now = underCeiling({ ...allowed, ...connectionsFor(agent, usable, deps.adapters) }, mostFor(agent, snapshot.ceiling));
  const web = granted.web && now.web;
  const files = granted.files && now.files;
  const changes = granted.changes === true && now.changes;
  const text = granted.text === true && now.text === true;
  const connections = inBoth(now.connections, chosen);
  const copied = snapshot.machine?.project;
  const hasMachine = Boolean(
    snapshot.machine && granted.machine && (!copied || repo.getProject(copied.id)) && machineFor(agent, deps.machineAgents ?? [], deps.adapters).machine,
  );
  if (!web && !files && !changes && !text && connections.length === 0 && !hasMachine) return undefined;
  return {
    web,
    projectDir: files ? (copyDir ?? projectDir) : null,
    changes,
    ...(text ? { text } : {}),
    ...(connections.length > 0 ? { connections } : {}),
    ...(hasMachine ? { machine: true } : {}),
  };
}
