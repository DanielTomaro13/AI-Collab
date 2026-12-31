import fs from 'node:fs';
import { Readable } from 'node:stream';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { PROVIDER_IDS } from '../../shared/types.js';
import { FILE_POLICY } from '../security/middleware.js';
import type { AppEnv, PartDeps } from './parts.js';

/** Whatever would give more is not here at all. It is done on the Mac. */
const LowerSchema = z.strictObject({
  isOn: z.literal(false).optional(),
  withoutAgents: z.array(z.enum(PROVIDER_IDS)).optional(),
});
const SwitchOnSchema = z.strictObject({ knowsYou: z.boolean().optional() });
const FROM = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const PATH_CHARS = 4_096;

const refuse = (status: number, message: string): AppError =>
  new AppError({ code: status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR, message, status });
const needsMac = (): AppError =>
  new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message: 'To allow more, use your Mac.', status: 403, problem: 'machine_needs_mac' });

const jsonOf = (c: Context<AppEnv>): Promise<unknown> => c.req.json().catch(() => null);

/** Never shown by the browser itself, whatever the name says that it is. */
function sendFile(c: Context<AppEnv>, name: string, pieces: Readable, bytes?: number): Response {
  const plain = name.replace(/[^\x20-\x7e]+/g, '_').replace(/[%'"\\]/g, '_');
  const whole = encodeURIComponent(name.replace(/\p{Cs}/gu, '_')).replace(/['()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`);
  c.header('Content-Type', 'application/octet-stream');
  c.header('Content-Disposition', `attachment; filename="${plain}"; filename*=UTF-8''${whole}`);
  c.header('Content-Security-Policy', FILE_POLICY);
  if (bytes !== undefined) c.header('Content-Length', String(bytes));
  return c.body(Readable.toWeb(pieces) as ReadableStream<Uint8Array>);
}

/**
 * `/api/machines` and what conversations have to do with their workspaces. Everybody who is signed in may look, stop, switch
 * off and delete. Nothing here makes one, enlarges it, or lets somebody use it who may not: that is only on the Mac.
 */
export function registerMachineRoutes(app: Hono<AppEnv>, authed: MiddlewareHandler<AppEnv>, { machines, repo, publish }: PartDeps): void {
  const threadOf = (c: Context<AppEnv>): string => {
    const id = c.req.param('id') ?? '';
    if (!repo.getThread(id)) throw refuse(404, 'This conversation is not there any more.');
    return id;
  };
  const tellThread = (id: string): void => void publish({ threadId: id, type: 'thread.updated', payload: { thread: repo.getThread(id) } });
  const idOf = (c: Context<AppEnv>): string => c.req.param('id') ?? '';
  const pathOf = (c: Context<AppEnv>): string => {
    const path = c.req.query('path') ?? '';
    if (path.length > PATH_CHARS || path.includes('\0')) throw refuse(400, 'There is no such file or folder.');
    return path;
  };

  app.get('/api/machines', authed, (c) => c.json(machines.overview()));

  app.patch('/api/machines', authed, async (c) => {
    const body = LowerSchema.safeParse(await jsonOf(c));
    if (!body.success) throw needsMac();
    return c.json(await machines.lower(body.data));
  });

  app.post('/api/machines/check', authed, async (c) => c.json(await machines.check()));

  /** All of them, and nobody waits any more. */
  app.post('/api/machines/stop', authed, async (c) => {
    await machines.stop(null);
    return c.json(machines.overview());
  });

  app.get('/api/machines/:id', authed, async (c) => c.json({ machine: await machines.detail(idOf(c)) }));

  for (const what of ['stop', 'fresh', 'wake'] as const) {
    app.post(`/api/machines/:id/${what}`, authed, async (c) => {
      await machines[what](idOf(c));
      return c.json(machines.overview());
    });
  }

  app.delete('/api/machines/:id', authed, async (c) => {
    const threadId = machines.overview().machines.find(({ id }) => id === idOf(c))?.threadId;
    await machines.remove(idOf(c));
    if (threadId) tellThread(threadId);
    return c.json(machines.overview());
  });

  app.get('/api/machines/:id/files', authed, async (c) => {
    const from = FROM.safeParse(c.req.query('from') ?? 0);
    if (!from.success) throw refuse(400, 'There is no such part.');
    return c.json(await machines.look(idOf(c), pathOf(c), from.data));
  });

  app.get('/api/machines/:id/file', authed, async (c) => {
    const { name, pieces } = await machines.download(idOf(c), pathOf(c));
    return sendFile(c, name, Readable.from(pieces, { objectMode: false }));
  });

  app.put('/api/threads/:id/machine', authed, async (c) => {
    const id = threadOf(c);
    const body = SwitchOnSchema.safeParse(await jsonOf(c));
    if (!body.success) throw needsMac();
    machines.switchOn(id, body.data);
    tellThread(id);
    return c.json({ thread: repo.getThread(id) });
  });

  app.delete('/api/threads/:id/machine', authed, async (c) => {
    const id = threadOf(c);
    const off = machines.switchOff(id);
    tellThread(id);
    await off;
    return c.json({ thread: repo.getThread(id) });
  });

  /** A file as it is, with its name in `X-File-Name`, encoded like a part of an address. */
  app.post('/api/threads/:id/machine/files', authed, async (c) => {
    const id = threadOf(c);
    const { body } = c.req.raw;
    if (!body) throw refuse(400, 'This file is empty.');
    let name = '';
    try {
      name = decodeURIComponent(c.req.header('x-file-name') ?? '');
    } catch {
      // Whatever cannot be read has no name.
    }
    return c.json({ file: await machines.give(id, name, Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])) }, 201);
  });

  app.delete('/api/threads/:id/machine/files/:file', authed, async (c) => {
    await machines.takeBack(threadOf(c), c.req.param('file'));
    return c.json({ ok: true });
  });

  /** The question of this run does not wait for the workspace any more. */
  app.post('/api/runs/:id/without-machine', authed, (c) => c.json({ ok: machines.answerWithout(idOf(c)) }));

  app.get('/api/messages/:id/steps', authed, (c) => {
    const answer = machines.answerOf(idOf(c));
    if (!answer) throw refuse(404, 'This answer had no workspace.');
    return c.json(answer);
  });

  app.get('/api/made/:id', authed, (c) => {
    const made = machines.made(idOf(c));
    if (!made?.path || !fs.existsSync(made.path)) throw refuse(404, 'This file is not there any more.');
    return sendFile(c, made.file.name, fs.createReadStream(made.path), fs.statSync(made.path).size);
  });
}
