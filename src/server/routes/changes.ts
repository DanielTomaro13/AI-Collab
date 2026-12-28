import type { Env, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { ApplyChangesSchema, LookAtChangeSchema } from '../../shared/changes.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ChangeService } from '../changes/types.js';
import type { Repository } from '../db/repo.js';

const PageSchema = z.object({
  path: z.string().min(1).max(1024),
  from: z.coerce.number().int().min(0).default(0),
});

function read<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new AppError({
    code: ERROR_CODES.VALIDATION_ERROR,
    message: 'This request does not name files and their versions as expected.',
    status: 400,
  });
}

/**
 * The changes that wait for the owner. A folder is opened for them only on the Mac, and nothing here
 * says where a folder is.
 */
export function registerChangeRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  { changes, repo }: { changes: ChangeService; repo: Repository },
): void {
  app.get('/api/threads/:id/changes', authed, (c) => {
    const id = c.req.param('id');
    if (!repo.threadExists(id)) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This conversation is no longer there.', status: 404 });
    }
    return c.json({ changeSets: changes.list(id) });
  });

  app.get('/api/changes/:id/file', authed, (c) => {
    const { path, from } = read(PageSchema, { path: c.req.query('path'), from: c.req.query('from') });
    return c.json(changes.rows(c.req.param('id'), path, from));
  });

  app.post('/api/changes/:id/file', authed, async (c) => {
    const look = read(LookAtChangeSchema, await c.req.json().catch(() => null));
    return c.json({ changeSet: changes.look(c.req.param('id'), look) });
  });

  app.post('/api/changes/:id/apply', authed, async (c) => {
    const { files } = read(ApplyChangesSchema, await c.req.json().catch(() => null));
    return c.json({ changeSets: await changes.apply(c.req.param('id'), files) });
  });

  app.post('/api/changes/:id/undo', authed, async (c) => c.json({ changeSets: await changes.undo(c.req.param('id')) }));

  app.post('/api/changes/:id/recover', authed, async (c) => {
    const threadId = threadOf(repo, c.req.param('id'));
    await changes.recover(c.req.param('id'));
    return c.json({ changeSets: threadId === null ? [] : changes.list(threadId) });
  });

  app.delete('/api/changes/:id', authed, (c) => c.json({ changeSets: changes.discard(c.req.param('id')) }));
}

function threadOf(repo: Repository, setId: string): string | null {
  const set = repo.db.get<{ thread_id: string | null }>('SELECT thread_id FROM change_sets WHERE id = ?', setId);
  if (!set) throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'These changes are not there any more.', status: 404 });
  return set.thread_id;
}
