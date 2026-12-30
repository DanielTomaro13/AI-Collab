import { createHash } from 'node:crypto';
import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { LibraryIdSchema } from '../../shared/library.js';
import { LIBRARY_KINDS, LibraryItemSchema } from '../library/item-schema.js';
import type { AppEnv, PartDeps } from './parts.js';

const KindSchema = z.enum(LIBRARY_KINDS);

const ChangeSchema = z.object({
  item: LibraryItemSchema.optional(),
  note: z.string().optional(),
  /** `updatedAt` of the version that was changed; missing for something new. */
  basedOn: z.number().int().optional(),
});

/** `GET /api/library`, `PUT /api/library/:kind/:id` (new or changed) and `DELETE /api/library/:kind/:id`. */
export function registerLibraryRoutes(app: Hono<AppEnv>, authed: MiddlewareHandler<AppEnv>, { library }: PartDeps): void {
  const read = (params: { kind: string; id: string }) => {
    const kind = KindSchema.safeParse(params.kind);
    const id = LibraryIdSchema.safeParse(params.id);
    if (!kind.success || !id.success) throw unreadable();
    return [kind.data, id.data] as const;
  };

  /** Devices ask again and again while the library is on screen, so what they have already is not sent twice. */
  app.get('/api/library', authed, (c) => {
    const entries = library.list();
    const version = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    return c.req.header('If-None-Match') === version ? c.body(null, 304) : c.json({ entries, version });
  });

  app.put('/api/library/:kind/:id', authed, async (c) => {
    const [kind, id] = read(c.req.param());
    const body = ChangeSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw unreadable(body.error.issues.find((issue) => issue.code === 'custom')?.message);
    const { basedOn, ...change } = body.data;
    // Read as another kind, it might lack what this one needs.
    if (change.item && change.item.kind !== kind) throw unreadable();
    return c.json({ entry: library.save(kind, id, change, basedOn) });
  });

  /**
   * The original again, or null when it was the owner's own. Also fine when another device was faster.
   * `removed` is what stood there, which can be newer than what this device had seen of it.
   */
  app.delete('/api/library/:kind/:id', authed, (c) => {
    const [kind, id] = read(c.req.param());
    const removed = library.get(kind, id) ?? null;
    library.remove(kind, id);
    return c.json({ entry: library.get(kind, id) ?? null, removed });
  });
}

const unreadable = (message = 'This could not be read. Check it and save it again.') =>
  new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 400 });
