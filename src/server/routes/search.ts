import type { Env, Hono, MiddlewareHandler } from 'hono';
import type { DbClient } from '../db/client.js';
import { searchConversations } from '../db/search.js';

/** `GET /api/search?q=…`: conversations by the words in them. `&threadId=…` lists more of one conversation. */
export function registerSearchRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  deps: { db: DbClient },
): void {
  app.get('/api/search', authed, (c) =>
    c.json(searchConversations(deps.db, c.req.query('q') ?? '', c.req.query('threadId'))),
  );
}
