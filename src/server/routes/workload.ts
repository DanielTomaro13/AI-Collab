import type { Env, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { ProviderIdSchema } from '../../shared/types.js';
import { WorkSharePatchSchema, type WorkloadDays } from '../../shared/workload.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { Repository } from '../db/repo.js';
import { assertLinked } from '../linked/check.js';
import { WorkloadService } from '../workload.js';

const WorkloadQuerySchema = z
  .object({
    days: z.enum(['1', '7', '30']).optional(),
    threadId: z.string().min(1).max(64).optional(),
  })
  .refine((q) => !(q.days && q.threadId));

const JobsQuerySchema = z.object({ agent: ProviderIdSchema, limit: z.coerce.number().int().min(5).max(20).default(5) });

function invalid(message: string): AppError {
  return new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 400 });
}

/** `GET /api/workload`: who did what and how much. `GET /api/workload/jobs`: what one of them did. `PUT /api/workload/share/:provider`: who should do more or less. */
export function registerWorkloadRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  { repo, adapters }: { repo: Repository; adapters: Pick<AdapterRegistryLike, 'ids' | 'has' | 'linkedMentions'> },
): void {
  const workload = new WorkloadService(repo, Date.now, () => adapters.ids());

  app.get('/api/workload', authed, (c) => {
    const query = WorkloadQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      throw invalid('Ask for 1, 7 or 30 days, or for one conversation.');
    }
    const { days, threadId } = query.data;
    if (!threadId) {
      return c.json(workload.getOverview({ days: Number(days ?? 7) as WorkloadDays }));
    }
    const thread = repo.getThread(threadId);
    if (!thread) {
      throw new AppError({
        code: ERROR_CODES.NOT_FOUND,
        message: 'Conversation not found.',
        status: 404,
      });
    }
    return c.json(workload.getOverview({ threadId, since: thread.createdAt }));
  });

  /** What one AI did lately, newest first. */
  app.get('/api/workload/jobs', authed, (c) => {
    const query = JobsQuerySchema.safeParse(c.req.query());
    if (!query.success) throw invalid('Ask for one AI, and for 5 to 20 of its answers.');
    const { agent, limit } = query.data;
    return c.json({ jobs: workload.listJobs(agent, limit) });
  });

  app.put('/api/workload/share/:provider', authed, async (c) => {
    const provider = ProviderIdSchema.safeParse(c.req.param('provider'));
    if (!provider.success) throw invalid('Unknown provider.');
    assertLinked(adapters, [provider.data]);
    const body = WorkSharePatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw invalid('Choose less, normal or more.');
    return c.json({ shares: workload.setShare(provider.data, body.data.share) });
  });
}
