import type { Env, Hono, MiddlewareHandler } from 'hono';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { QueueMessageSchema } from '../../shared/waiting.js';
import type { WaitingMessages } from '../waiting-messages.js';

/** The message that waits in a conversation: look at it, leave one, take it back. */
export function registerWaitingRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  waiting: WaitingMessages,
): void {
  app.get('/api/threads/:id/waiting', authed, (c) => c.json({ waiting: waiting.view(c.req.param('id')) }));

  app.post('/api/threads/:id/waiting', authed, async (c) => {
    const body = QueueMessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: body.error.issues[0]?.message ?? 'This message cannot wait.',
        status: 400,
      });
    }
    return c.json({ waiting: waiting.queue(c.req.param('id'), body.data) }, 202);
  });

  app.delete('/api/threads/:id/waiting/:waitingId', authed, (c) =>
    c.json({ message: waiting.take(c.req.param('id'), c.req.param('waitingId')) }),
  );
}
