import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { assertLinked } from '../linked/check.js';
import { ChangeWishSchema, DoNowSchema, SaveScheduleSchema, ScheduleIdSchema } from '../schedules/task-schema.js';
import type { AskingDevice, SaveSchedule } from '../schedules/types.js';
import { NeedsYes, type ConnectionDoor } from './connections.js';
import type { AppEnv, PartDeps } from './parts.js';

const unreadable = (message = 'This task could not be read. Check it and save it again.') =>
  new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 400 });

async function read<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  const body = schema.safeParse(await c.req.json().catch(() => null));
  if (body.success) return body.data;
  throw unreadable(body.error.issues.find((issue) => issue.code === 'custom')?.message);
}

function idOf(c: Context<AppEnv>): string {
  const id = ScheduleIdSchema.safeParse(c.req.param('id'));
  if (!id.success) throw unreadable();
  return id.data;
}

function deviceOf(c: Context<AppEnv>): AskingDevice {
  const { sessionId, deviceLabel } = c.get('auth');
  return { sessionId, label: deviceLabel };
}

/** `/api/schedules`: scheduled tasks, for devices that are signed in and for nobody else. */
export function registerScheduleRoutes(
  app: Hono<AppEnv>,
  authed: MiddlewareHandler<AppEnv>,
  { schedules, adapters }: PartDeps,
  connections: ConnectionDoor,
): void {
  app.get('/api/schedules', authed, (c) => c.json(schedules.overview()));

  app.post('/api/schedules/pause', authed, (c) => {
    schedules.pauseAll();
    return c.json(schedules.overview());
  });

  app.post('/api/schedules/go-on', authed, (c) => {
    schedules.goOnWithAll();
    return c.json(schedules.overview());
  });

  app.put('/api/schedules/:id', authed, async (c) => {
    const { proof, ...change } = await read(c, SaveScheduleSchema);
    const id = idOf(c);
    assertLinked(adapters, change.task.who);
    try {
      const permit: SaveSchedule['permit'] = (what) => connections.forTask({ id, ...what }, proof, c.get('auth'));
      return c.json({ task: schedules.save(id, { ...change, permit }, deviceOf(c)) });
    } catch (error) {
      if (error instanceof NeedsYes) return c.json({ ...error.toEnvelope(), needsYes: error.what }, 403);
      throw error;
    }
  });

  app.post('/api/schedules/:id/now', authed, async (c) => {
    const how = await read(c, DoNowSchema);
    return c.json({ task: await schedules.doNow(idOf(c), how, deviceOf(c)) });
  });

  app.post('/api/schedules/:id/wishes', authed, async (c) => {
    const change = await read(c, ChangeWishSchema);
    return c.json({ task: schedules.wish(idOf(c), change, deviceOf(c)) });
  });

  app.post('/api/schedules/:id/seen', authed, (c) => {
    schedules.seen(idOf(c));
    return c.json({ ok: true });
  });

  /** Also fine when another device was faster. */
  app.delete('/api/schedules/:id', authed, (c) => {
    schedules.remove(idOf(c));
    return c.json({ ok: true });
  });
}
