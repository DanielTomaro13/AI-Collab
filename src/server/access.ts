import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  effectiveAccess,
  NO_ACCESS,
  type AccessOverview,
  type AgentAccess,
  type RunAccessSnapshot,
  type TurnAccess,
} from '../shared/access.js';
import { AppError, ERROR_CODES } from '../shared/errors.js';
import { PROVIDER_IDS, type ProviderCapabilities, type ProviderId, type ThreadRecord } from '../shared/types.js';
import type { AppConfig } from './config.js';
import type { Repository } from './db/repo.js';

type AccessConfig = Pick<AppConfig, 'dataDir' | 'sandboxDir'>;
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
    return 'The folder does not exist.';
  }
  if (stat.isSymbolicLink() || realPath(canonicalPath) !== canonicalPath) {
    return 'The folder is now a link to another place.';
  }
  if (!stat.isDirectory()) return 'This is not a folder.';

  const home = realPath(homeDir);
  if (contains(canonicalPath, home)) return 'Choose a single project folder, not your home folder or a folder above it.';
  if (contains(home, canonicalPath)) {
    const top = path.relative(home, canonicalPath).split(path.sep)[0] ?? '';
    if (top.startsWith('.') || top === 'Library') {
      return 'Hidden folders and Library in your home folder hold logins and app data, so agents cannot read them.';
    }
  }
  for (const own of [config.dataDir, config.sandboxDir].map(realPath)) {
    if (contains(canonicalPath, own) || contains(own, canonicalPath)) {
      return "The folder holds AI-Collab's own data.";
    }
  }
  return null;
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

export function getAccessOverview(deps: {
  repo: Repository;
  adapters: CapabilitySource;
  config: AccessConfig;
}): AccessOverview {
  return {
    agents: PROVIDER_IDS.map((provider) => ({
      provider,
      limit: deps.repo.getAccessLimit(provider),
      supported: { ...(deps.adapters.getCapabilities(provider).access ?? NO_ACCESS) },
    })),
    projects: deps.repo.listProjects().map((p) => ({
      id: p.id,
      name: p.name,
      available: projectPathProblem(p.path, deps.config) === null,
    })),
  };
}

/** What each agent may use in a run that starts now. */
export function snapshotRunAccess(deps: {
  repo: Repository;
  adapters: CapabilitySource;
  config: AccessConfig;
  thread: Pick<ThreadRecord, 'webAccess' | 'workspaceId'>;
  agents: readonly ProviderId[];
}): RunAccessSnapshot {
  const project = deps.thread.workspaceId ? deps.repo.getProject(deps.thread.workspaceId) : undefined;
  const usable = project && projectPathProblem(project.path, deps.config) === null ? project : undefined;
  const agents: RunAccessSnapshot['agents'] = {};
  for (const agent of deps.agents) {
    agents[agent] = effectiveAccess(
      deps.repo.getAccessLimit(agent),
      { web: deps.thread.webAccess, hasProject: Boolean(usable) },
      deps.adapters.getCapabilities(agent).access ?? NO_ACCESS,
    );
  }
  return {
    web: deps.thread.webAccess,
    projectId: usable?.id ?? null,
    projectName: usable?.name ?? null,
    agents,
  };
}

/**
 * What one agent may use on one turn. A run never gains access after it started, and it loses
 * access at once when the owner lowers a limit or removes the folder.
 */
export function resolveTurnAccess(deps: {
  repo: Repository;
  adapters: CapabilitySource;
  config: AccessConfig;
  snapshot: RunAccessSnapshot | undefined;
  agent: ProviderId;
}): TurnAccess | undefined {
  const { snapshot, agent, repo } = deps;
  if (!snapshot) return undefined;
  const project = snapshot.projectId ? repo.getProject(snapshot.projectId) : undefined;
  const projectDir = project && projectPathProblem(project.path, deps.config) === null ? project.path : null;
  const conversation = { web: snapshot.web, hasProject: projectDir !== null };
  // An agent added later ("+ Ask agent") was not in the snapshot; the conversation's choices still apply.
  const granted: AgentAccess =
    snapshot.agents[agent] ?? { web: snapshot.web, files: snapshot.projectId !== null };
  const now = effectiveAccess(
    repo.getAccessLimit(agent),
    conversation,
    deps.adapters.getCapabilities(agent).access ?? NO_ACCESS,
  );
  const web = granted.web && now.web;
  const files = granted.files && now.files;
  return web || files ? { web, projectDir: files ? projectDir : null } : undefined;
}
