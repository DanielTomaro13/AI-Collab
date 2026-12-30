import type { Env, Hono, MiddlewareHandler } from 'hono';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { LinkedPatchSchema, type LinkedView } from '../../shared/linked.js';
import type { LinkedId, ProviderId } from '../../shared/types.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { Repository } from '../db/repo.js';
import { LinkedStore } from '../linked/store.js';

const goneError = (): AppError =>
  new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This AI is not linked any more.', status: 404 });

/** A linked AI after a fresh look at its computer. */
export async function lookAt(adapters: Pick<AdapterRegistryLike, 'getHealth'>, id: ProviderId): Promise<LinkedView> {
  const { linked } = await adapters.getHealth(id, true);
  if (!linked) throw goneError();
  return linked;
}

/** `PATCH /api/linked/:id` switches a linked AI on or off. Everything else about it is only changed on the Mac. */
export function registerLinkedRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  { repo, adapters }: { repo: Repository; adapters: Pick<AdapterRegistryLike, 'getHealth'> },
): void {
  const store = new LinkedStore(repo.db);

  app.patch('/api/linked/:id', authed, async (c) => {
    const body = LinkedPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      const isMore = body.error.issues.some(({ code }) => code === 'unrecognized_keys');
      throw new AppError({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: isMore ? 'This can only be changed on your Mac.' : 'Choose on or off.',
        status: 400,
      });
    }
    // The store knows only linked AIs, so any other id is one that is not there.
    const { id, name } = store.setOn(c.req.param('id') as LinkedId, body.data.isOn);
    const linked = await lookAt(adapters, id);
    if (linked.state !== 'not_here') return c.json({ linked });
    store.setOn(id, false);
    throw new AppError({
      code: ERROR_CODES.AI_NOT_LINKED,
      message: `${name} is not linked on this Mac.`,
      actionHint: 'Link it again on your Mac: `npm run ais`',
      provider: id,
      status: 409,
    });
  });
}
