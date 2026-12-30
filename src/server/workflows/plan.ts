import type { RunCeiling } from '../../shared/access.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { LibraryEntry, LibraryItem } from '../../shared/library.js';
import { linkedOnes } from '../../shared/linked.js';
import { describeNotReady, whyNotReady } from '../../shared/readiness.js';
import { PROVIDER_IDS, entriesOf, isBuiltIn, type LinkedId, type ProviderId, type ThreadRecord } from '../../shared/types.js';
import { nameAgents } from '../../shared/wording.js';
import { castWorkflow, tooFewAgents, type WorkflowStep } from '../../shared/workflows.js';
import { snapshotRunAccess } from '../access.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import { refusal } from '../library/refuse.js';
import type { Library } from '../library/types.js';
import { listRoutableProviders, providerCanReceiveImages, type RoutableProvider } from '../orchestrator/router.js';
import { namedIn } from './linked-steps.js';
import type { PlanToKeep } from './types.js';

interface PlanDeps {
  config: AppConfig;
  repo: Repository;
  adapters: AdapterRegistryLike;
  library: Library;
}

interface Asked {
  question: string;
  hasPictures: boolean;
  /** The agents in the order that was shown, best first. */
  agents: readonly ProviderId[];
}

/** Everything that a workflow works with, copied, and who does what of it. */
export async function planWorkflow(
  deps: PlanDeps,
  thread: ThreadRecord,
  { item, note }: LibraryEntry,
  { question, hasPictures, agents }: Asked,
): Promise<PlanToKeep> {
  const ready = await readyFor(deps.adapters, item, agents, hasPictures);
  const tooFew = tooFewAgents(item, ready);
  if (tooFew) {
    const problem = ready.length === 0 ? 'nobody_ready' : 'too_few_agents';
    throw new AppError({ code: ERROR_CODES.PROVIDER_UNAVAILABLE, message: tooFew, status: 422, problem });
  }
  const steps = (item.steps ?? []).map((step) => withRole(deps.library, step));
  return {
    title: item.title,
    question,
    steps,
    note,
    ...(item.speed ? { speed: item.speed } : {}),
    ceiling: ceilingOf(deps, thread),
    projectId: thread.workspaceId,
    ...(item.needs.length > 0 ? { onlyFour: true } : {}),
    ...castWorkflow(steps, ready),
  };
}

/**
 * Whoever is ready of those that were shown. When none of the four among them is any more, whoever else is without
 * costing money. Nobody takes the place of a linked AI that way. Where the web, a folder or a connection is needed, no
 * linked AI takes part, unless a step names it.
 */
async function readyFor(
  adapters: AdapterRegistryLike,
  { steps, needs }: LibraryItem,
  shown: readonly ProviderId[],
  hasPictures: boolean,
): Promise<ProviderId[]> {
  const named = namedIn(steps);
  const isFree = needs.length === 0;
  const canDo = ({ id, health }: RoutableProvider): boolean =>
    !hasPictures || providerCanReceiveImages(health, adapters, !adapters.costsMoney(id));
  const ready = await listRoutableProviders(adapters, null, [...shown, ...named], isFree ? 'stand-in' : undefined, canDo);
  const able = ready.filter(canDo).map(({ id }) => id);
  const missing = named.filter((id) => !able.includes(id));
  if (missing.length > 0) throw await notReadyError(adapters, missing);
  if (ready.length > 0 && able.length === 0) {
    throw new AppError({
      code: ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: 'None of these agents can look at pictures.',
      status: 422,
      retryable: false,
    });
  }
  const mayTakePart = (agent: ProviderId): boolean => isFree || isBuiltIn(agent) || named.includes(agent);
  const inOrder = [...new Set([...shown, ...named])].filter((agent) => able.includes(agent));
  if (inOrder.some(mayTakePart)) return inOrder.filter(mayTakePart);
  if (inOrder.length > 0) throw needsMoreError(linkedOnes(inOrder));
  if (linkedOnes(shown).length > 0) throw await notReadyError(adapters, linkedOnes(shown));
  return able.filter((agent) => !adapters.costsMoney(agent));
}

const needsMoreError = (agents: readonly LinkedId[]): AppError =>
  new AppError({
    code: ERROR_CODES.PROVIDER_UNAVAILABLE,
    message: `${nameAgents(agents)} cannot search the web, open files or use connections, and this workflow needs that. Nobody was asked.`,
    status: 422,
    problem: 'nobody_ready',
  });

async function notReadyError(adapters: AdapterRegistryLike, agents: readonly LinkedId[]): Promise<AppError> {
  const words = agents.map(async (agent) => {
    const reason = whyNotReady(await adapters.getHealth(agent)) ?? { why: 'pictures' as const };
    return `${describeNotReady({ agent, ...reason })}.`;
  });
  return new AppError({
    code: ERROR_CODES.PROVIDER_UNAVAILABLE,
    message: `${(await Promise.all(words)).join(' ')} Nobody was asked.`,
    status: 422,
    problem: 'nobody_ready',
  });
}

function withRole(library: Library, step: WorkflowStep): WorkflowStep {
  if (!step.role) return step;
  const role = library.textOf('role', step.role);
  if (!role) throw refusal('gone', 404);
  return { ...step, text: `${role.text}\n\n${step.text}` };
}

/** What is allowed in the conversation now, without file changes: nobody looks at them in between. */
function ceilingOf({ config, repo, adapters }: PlanDeps, thread: ThreadRecord): RunCeiling {
  const { agents } = snapshotRunAccess({ config, repo, adapters, thread, agents: PROVIDER_IDS });
  return Object.fromEntries(
    entriesOf(agents).map(([agent, { web, files, connections }]) => [
      agent,
      { web, files, changes: false, ...(connections ? { connections } : {}) },
    ]),
  );
}
