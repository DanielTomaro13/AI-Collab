import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import {
  AnswerSuggestionSchema,
  MEMORY_FILE_NAME,
  MEMORY_LIMITS,
  MemoryIdSchema,
  SaveLineSchema,
  SuggestsSchema,
  tidyLine,
} from '../../shared/memory.js';
import { ProviderIdSchema, type ProviderId } from '../../shared/types.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';
import { assertLinked } from '../linked/check.js';
import { withoutUnseen } from '../memory/accept.js';
import { formatMemory } from '../memory/file.js';
import { createMemory } from '../memory/memory.js';
import { whatGoesAlong } from '../memory/shown.js';
import type { AppEnv, PartDeps } from './parts.js';

const GoesAlongQuerySchema = z.object({ agent: ProviderIdSchema, threadId: z.string().min(1).max(128).optional() });

const unreadable = () =>
  new AppError({
    code: ERROR_CODES.VALIDATION_ERROR,
    message: 'This could not be read. Check it and save it again.',
    status: 400,
  });

const read = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw unreadable();
  return parsed.data;
};

const bodyOf = async <T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> =>
  read(schema, await c.req.json().catch(() => null));

/** What is remembered about the owner: `/api/memory`, its lines, its suggestions, and what goes along with a question. */
export function registerMemoryRoutes(
  app: Hono<AppEnv>,
  authed: MiddlewareHandler<AppEnv>,
  { config, repo, adapters, memory, publish, toldOfWorkspace }: PartDeps & {
    /** What an AI is told about its workspace in a conversation. Empty: it has none there. */
    toldOfWorkspace(threadId: string, agent: ProviderId): string;
  },
): void {
  /** Too long is said by the store. What stands in for a secret can be longer than the secret was. */
  const guard = (typed: string): string => {
    const text = withoutUnseen(typed);
    return tidyLine(text).length > MEMORY_LIMITS.line
      ? text
      : applySecretGuardToStoredText(text, config.secretGuardMode).text.slice(0, MEMORY_LIMITS.line);
  };

  app.get('/api/memory', authed, (c) => c.json(memory.view()));

  /** New, changed, or back again after a delete. */
  app.put('/api/memory/lines/:id', authed, async (c) => {
    const id = read(MemoryIdSchema, c.req.param('id'));
    const line = await bodyOf(c, SaveLineSchema);
    assertLinked(adapters, [line.agent]);
    return c.json(memory.save(id, { ...line, text: guard(line.text) }));
  });

  /** `removed` is what stood there, for an undo. Null: another device was faster. */
  app.delete('/api/memory/lines/:id', authed, (c) =>
    c.json({ removed: memory.remove(read(MemoryIdSchema, c.req.param('id'))) }),
  );

  /** Forgets everything. */
  app.delete('/api/memory', authed, (c) => {
    for (const threadId of memory.clear()) publish({ threadId, type: 'memory.updated', payload: {} });
    return c.json(memory.view());
  });

  app.post('/api/memory/suggestions/:id', authed, async (c) => {
    const id = read(MemoryIdSchema, c.req.param('id'));
    const given = await bodyOf(c, AnswerSuggestionSchema);
    if (given.act === 'yes') assertLinked(adapters, [given.agent]);
    const { threadId, answer } = memory.answer(
      id,
      given.act === 'yes' && given.text !== undefined ? { ...given, text: guard(given.text) } : given,
    );
    publish({ threadId, type: 'memory.updated', payload: {} });
    return c.json(answer);
  });

  app.put('/api/memory/suggests', authed, async (c) => {
    memory.setSuggests((await bodyOf(c, SuggestsSchema)).on);
    return c.json(memory.view());
  });

  app.delete('/api/memory/refusals', authed, (c) => {
    memory.forgetRefusals();
    return c.json(memory.view());
  });

  /** The texts that one AI gets with the next question, in this conversation or in a new one. */
  app.get('/api/memory/goes-along', authed, (c) => {
    const { agent, threadId } = read(GoesAlongQuerySchema, c.req.query());
    assertLinked(adapters, [agent]);
    const thread = threadId ? repo.getThread(threadId) : null;
    if (thread === undefined) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This conversation is no longer there.', status: 404 });
    }
    const workspace = thread ? toldOfWorkspace(thread.id, agent) : '';
    return c.json(whatGoesAlong({ repo, adapters, memory: createMemory(memory), workspace }, { agent, thread }));
  });

  /** `?timeZone=Europe/Berlin` for the days. */
  app.get('/api/memory/file', authed, (c) => {
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${MEMORY_FILE_NAME}"`);
    return c.body(formatMemory(memory.view().lines, c.req.query('timeZone')));
  });
}
