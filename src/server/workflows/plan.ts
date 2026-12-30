import type { RunCeiling } from '../../shared/access.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { LibraryEntry } from '../../shared/library.js';
import { PROVIDER_IDS, entriesOf, type ProviderId, type ThreadRecord } from '../../shared/types.js';
import { castWorkflow, tooFewAgents, type WorkflowPlan, type WorkflowStep } from '../../shared/workflows.js';
import { snapshotRunAccess } from '../access.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import { refusal } from '../library/refuse.js';
import type { Library } from '../library/types.js';
import { listRoutableProviders, providerCanReceiveImages } from '../orchestrator/router.js';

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
): Promise<WorkflowPlan> {
  const ready = await readyFor(deps.adapters, agents, hasPictures);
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
    ...castWorkflow(steps, ready),
  };
}

/** Whoever is ready of those that were shown. When none of them is any more, whoever else is. */
async function readyFor(adapters: AdapterRegistryLike, shown: readonly ProviderId[], hasPictures: boolean): Promise<ProviderId[]> {
  const ready = await listRoutableProviders(adapters);
  const isPaid = (agent: ProviderId) => adapters.getConfiguredTransport(agent) === 'api';
  const able = ready
    .filter(({ id, health }) => !hasPictures || providerCanReceiveImages(health, adapters, !isPaid(id)))
    .map(({ id }) => id);
  if (ready.length > 0 && able.length === 0) {
    throw new AppError({
      code: ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: 'None of these agents can look at pictures.',
      status: 422,
      retryable: false,
    });
  }
  const inOrder = [...new Set(shown)].filter((agent) => able.includes(agent));
  return inOrder.length > 0 ? inOrder : able.filter((agent) => !isPaid(agent));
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
