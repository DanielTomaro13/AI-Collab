import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { LibraryIdSchema } from '../../shared/library.js';
import { isTextFile, MessageAttachmentsSchema } from '../../shared/text-files.js';
import { ProviderIdSchema } from '../../shared/types.js';
import { refusal } from '../library/refuse.js';
import { assertLinked } from '../linked/check.js';
import { planWorkflow } from '../workflows/plan.js';
import type { AppEnv, PartDeps } from './parts.js';

const BeginSchema = z
  .object({
    /** Chosen by the device, so the same tap sent twice begins one workflow. */
    id: z.string().trim().min(1).max(128),
    workflowId: LibraryIdSchema,
    question: z.string().max(100_000),
    attachments: MessageAttachmentsSchema.optional(),
    agents: z.array(ProviderIdSchema).max(20),
  })
  .refine(({ question, attachments }) => question.trim() !== '' || Boolean(attachments?.length), {
    message: 'Write something first.',
  });

const ActSchema = z.discriminatedUnion('do', [
  z.object({ do: z.literal('stop') }),
  z.object({ do: z.literal('from'), part: z.number().int().min(1), agent: ProviderIdSchema.optional() }),
]);

/** `POST /api/threads/:id/workflows` begins one, `POST /api/workflows/:id` stops it or goes on from a part. */
export function registerWorkflowRoutes(app: Hono<AppEnv>, authed: MiddlewareHandler<AppEnv>, deps: PartDeps): void {
  const { repo, library, workflows, adapters } = deps;

  app.post('/api/threads/:id/workflows', authed, async (c) => {
    const { id, workflowId, question, attachments = [], agents } = await readBody(c, BeginSchema);
    const thread = repo.getThread(c.req.param('id'));
    if (!thread) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This conversation is no longer there.', status: 404 });
    }
    const known = workflows.view(thread.id).find((workflow) => workflow.id === id);
    if (known) return c.json({ workflow: known }, 202);
    const entry = library.get('workflow', workflowId);
    if (!entry) throw refusal('gone', 404);
    assertLinked(adapters, agents, 'Nobody was asked.');
    const hasPictures = attachments.some((file) => !isTextFile(file));
    const plan = await planWorkflow(deps, thread, entry, { question, hasPictures, agents });
    const workflow = workflows.begin(id, thread.id, plan, attachments);
    library.used('workflow', workflowId);
    return c.json({ workflow }, 202);
  });

  app.post('/api/workflows/:id', authed, async (c) => {
    const what = await readBody(c, ActSchema);
    if (what.do === 'from') assertLinked(adapters, [what.agent], 'Nobody was asked.');
    return c.json({ workflow: workflows.act(c.req.param('id'), what) });
  });
}

async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const body = schema.safeParse(await c.req.json().catch(() => null));
  if (body.success) return body.data;
  throw new AppError({
    code: ERROR_CODES.VALIDATION_ERROR,
    message: body.error.issues[0]?.message ?? 'This could not be read.',
    status: 400,
  });
}
