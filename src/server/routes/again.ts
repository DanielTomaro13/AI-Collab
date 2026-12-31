import type { Env, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { choiceOf, type RunAccessSnapshot } from '../../shared/access.js';
import { endedEarly } from '../../shared/again.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ThreadTeam } from '../../shared/saved-teams.js';
import {
  ProviderIdSchema,
  type CouncilConfig,
  type RelayStepConfig,
  type RunRecord,
} from '../../shared/types.js';
import { copyAttachments, removeAttachmentFiles } from '../attachments.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { Machines } from '../machines/types.js';
import type { OrchestrationEngine, StartRunOptions } from '../orchestrator/engine.js';
import { extrasToRepeat } from '../orchestrator/run-extras.js';

const AskAgainSchema = z.object({
  agentId: ProviderIdSchema.optional(),
  /** In the workspace, but the project of the conversation does not go in for this. */
  withoutProject: z.literal(true).optional(),
});
type AskAgain = z.infer<typeof AskAgainSchema>;

interface AgainDeps {
  config: AppConfig;
  repo: Repository;
  engine: OrchestrationEngine;
  machines: Pick<Machines, 'giveAgain' | 'takeBack'>;
}

function refuse(message: string, status = 409): AppError {
  return new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status });
}

/** How the run worked: the same agents, team and way of working. */
function sameChoices(run: RunRecord): Partial<StartRunOptions> {
  const { councilConfig, relayConfig, priorAnswerContext, team } = run.configSnapshot as {
    councilConfig?: CouncilConfig;
    relayConfig?: RelayStepConfig[];
    priorAnswerContext?: string;
    team?: ThreadTeam;
  };
  return {
    mode: run.mode,
    selectedAgents: run.selectedAgents,
    councilConfig,
    ...(run.mode === 'relay' ? { relayConfig } : {}),
    priorAnswerContext,
    // Where that answer came from, because a tool may have to ask on account of what was read for it.
    forkedFromRunId: run.forkedFromRunId,
    team: team ?? null,
  };
}

/** Asks the question of `run` once more, of the same agents or only of `agentId`. */
async function askAgain(deps: AgainDeps, run: RunRecord, { agentId, withoutProject }: AskAgain): Promise<RunRecord> {
  const { config, repo, engine, machines } = deps;
  const question = run.triggerMsgId ? repo.getMessage(run.triggerMsgId) : undefined;
  if (!question) throw refuse('The question was not saved. Write it again.');

  const access = run.configSnapshot.access as RunAccessSnapshot | undefined;
  // Each message keeps its own pictures and files.
  const attachments = copyAttachments(
    config.paths.attachmentsDir,
    repo.listAttachmentsByMessage(question.id),
  );
  const givenFiles = await machines.giveAgain(run.threadId, question.id);
  try {
    const started = await engine.startRun({
      threadId: run.threadId,
      content: question.content,
      quality: run.quality,
      routing: 'manual',
      fixedAgents: true,
      ...(agentId ? { mode: 'parallel', selectedAgents: [agentId], team: null } : sameChoices(run)),
      ...(access ? { access: { ...choiceOf(access), withoutProject } } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(givenFiles.length > 0 ? { givenFiles } : {}),
      extras: extrasToRepeat(run, agentId),
    });
    return started.run;
  } catch (err) {
    removeAttachmentFiles(attachments.map((a) => a.storagePath));
    for (const id of givenFiles) await machines.takeBack(run.threadId, id);
    throw err;
  }
}

/**
 * `POST /api/runs/:id/again`: tries a run again that ended early, or asks its question of another
 * agent (`agentId`). A Relay with finished steps goes on after the last one. `withoutProject`: this time the project of the
 * conversation does not go into its workspace.
 */
export function registerAgainRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  deps: AgainDeps,
): void {
  app.post('/api/runs/:id/again', authed, async (c) => {
    const run = deps.repo.getRun(c.req.param('id'));
    if (!run) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This answer is no longer there.', status: 404 });
    }
    const body = AskAgainSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) throw refuse('Unknown agent.', 400);
    const { agentId, withoutProject } = body.data;
    // A Relay waits after a step that failed because the project did not go in.
    const isWaiting = withoutProject === true && run.mode === 'relay' && run.status === 'paused_on_error';
    if (!agentId && !endedEarly(run.status) && !isWaiting) {
      throw refuse('Only something that was stopped or failed can be tried again.');
    }

    const goOn = !agentId && (isWaiting || deps.engine.canGoOn(run));
    const next = goOn
      ? await deps.engine.resumeRelay(run.id, 'retry', { withoutProject })
      : await askAgain(deps, run, body.data);
    return c.json({ run: next }, 202);
  });
}
