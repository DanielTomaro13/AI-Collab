import type { Env, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import {
  MAX_TEAM_NAME_CHARS,
  SaveTeamSchema,
  type SavedTeam,
  type TeamJobs,
  type TeamSettings,
  type ThreadTeam,
} from '../../shared/saved-teams.js';
import { MAX_JOB_CHARS, entriesOf, type RelayStepConfig } from '../../shared/types.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import { SavedTeamStore } from '../db/saved-teams.js';
import { applySecretGuardToStoredText, type SecretGuardMode } from '../hooks/secret-guard.js';
import { assertLinked } from '../linked/check.js';

/** Chosen by the device, so that a request it repeats does not make a second team. */
const TeamIdSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);

/** What stands in for a secret can be longer than the secret was. */
function guard(text: string, mode: SecretGuardMode, maxChars = MAX_JOB_CHARS): string {
  return applySecretGuardToStoredText(text, mode).text.slice(0, maxChars);
}

function guardSteps(steps: RelayStepConfig[], mode: SecretGuardMode): RelayStepConfig[] {
  return steps.map((step) => (step.job ? { ...step, job: guard(step.job, mode) } : step));
}

function guardTeam<T extends TeamSettings>(team: T, mode: SecretGuardMode): T {
  const jobs: TeamJobs = {};
  for (const [agent, job] of entriesOf(team.jobs)) jobs[agent] = guard(job, mode);
  const name = guard(team.name, mode, MAX_TEAM_NAME_CHARS);
  return { ...team, name, jobs, steps: guardSteps(team.steps, mode) };
}

/** Jobs are kept and sent like a Room Brief, so the same check for secrets applies to them. */
export function guardJobs<T extends { team?: ThreadTeam | null; relayConfig?: RelayStepConfig[] }>(
  body: T,
  mode: SecretGuardMode,
): T {
  return {
    ...body,
    ...(body.team ? { team: guardTeam(body.team, mode) } : {}),
    ...(body.relayConfig ? { relayConfig: guardSteps(body.relayConfig, mode) } : {}),
  };
}

/** `GET /api/teams`, `PUT /api/teams/:id` (new or changed) and `DELETE /api/teams/:id`. */
export function registerSavedTeamRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  deps: { repo: Repository; config: Pick<AppConfig, 'secretGuardMode'>; adapters: Pick<AdapterRegistryLike, 'has' | 'linkedMentions'> },
): SavedTeamStore {
  const teams = new SavedTeamStore(deps.repo.db);

  app.get('/api/teams', authed, (c) => c.json({ teams: teams.list() satisfies SavedTeam[] }));

  app.put('/api/teams/:id', authed, async (c) => {
    const id = TeamIdSchema.safeParse(c.req.param('id'));
    const body = SaveTeamSchema.safeParse(await c.req.json().catch(() => null));
    if (!id.success || !body.success) {
      const own = body.error?.issues.find((issue) => issue.code === 'custom');
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: own?.message ?? 'This team could not be read. Check it and save it again.',
        status: 400,
      });
    }
    const team = guardTeam(body.data.team, deps.config.secretGuardMode);
    assertLinked(deps.adapters, [...team.agents, ...team.steps.map((step) => step.agentId)]);
    return c.json({ team: teams.save(id.data, team, body.data.basedOn) });
  });

  /** Also fine when another device was faster. */
  app.delete('/api/teams/:id', authed, (c) => {
    teams.delete(c.req.param('id') ?? '');
    return c.json({ ok: true });
  });

  return teams;
}
