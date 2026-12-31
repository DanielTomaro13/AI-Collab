import type { Env, Hono, MiddlewareHandler } from 'hono';
import { exportFileName } from '../../shared/file-name.js';
import type { Repository } from '../db/repo.js';
import type { Machines } from '../machines/types.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { formatConversation } from '../export.js';

/** `GET /api/threads/:id/export`: a conversation as a text file. `?timeZone=Europe/Berlin` for the clock times. */
export function registerExportRoutes<E extends Env>(
  app: Hono<E>,
  authed: MiddlewareHandler,
  { repo, machines }: { repo: Repository; machines: Pick<Machines, 'givenIn' | 'answerOf'> },
): void {
  app.get('/api/threads/:id/export', authed, (c) => {
    const id = c.req.param('id')!;
    const thread = repo.getThread(id);
    if (!thread) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'Thread not found.', status: 404 });
    }
    const markdown = formatConversation(
      {
        thread,
        runs: repo.listRuns(id, -1),
        rounds: repo.listRoundsByThread(id),
        messages: repo.listMessages(id),
        workItems: repo.listWorkItemsByThread(id),
        attachments: repo.listAttachmentsByThread(id),
        teamQuestions: repo.listTeamQuestions(id),
        givenFiles: machines.givenIn(id),
        workspaceOf: (messageId) => machines.answerOf(messageId),
      },
      c.req.query('timeZone'),
    );
    const name = exportFileName(thread.title);
    const plain = name.replace(/[^\x20-\x7e]+/g, '_').replace(/[%']/g, '_');
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    c.header(
      'Content-Disposition',
      `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    );
    return c.body(markdown);
  });
}
