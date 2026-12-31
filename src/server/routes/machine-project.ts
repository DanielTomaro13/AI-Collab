import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { CHANGE_LIMITS } from '../../shared/changes.js';
import type { AnswerResult, OwnerAct } from '../../shared/connections.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ChangeProject, ChooseProject, ProjectChoice, ProjectOffer } from '../../shared/machines.js';
import type { ThreadRecord } from '../../shared/types.js';
import { assertOpenForChanges, assertProjectExists } from '../access.js';
import type { ChangeService } from '../changes/types.js';
import { needsMac } from '../machines/apart.js';
import type { AuthContext } from '../security/auth.js';
import { ownerDoor, Permissions, STATUS } from '../security/owner-door.js';
import { ProofSchema } from '../security/owner-yes.js';
import type { AppEnv, PartDeps } from './parts.js';

const Id = z.string().min(1).max(64);
const Path = z.string().max(1024);

export const ProjectChoiceSchema: z.ZodType<ProjectChoice> = z.strictObject({ project: Id, media: z.boolean(), suggests: z.boolean() });
const ChooseSchema: z.ZodType<ChooseProject> = z.strictObject({ project: Id, media: z.boolean(), suggests: z.boolean(), proof: ProofSchema });
/** Another folder, or its pictures as well, is nothing that could be changed here. */
const ChangeSchema: z.ZodType<ChangeProject> = z.strictObject({
  suggests: z.boolean().optional(),
  bring: z.boolean().optional(),
  over: z.array(Path).max(CHANGE_LIMITS.copyFiles).optional(),
  part: z.array(Path).max(CHANGE_LIMITS.copyFiles).optional(),
  putAgain: z.literal(true).optional(),
  again: z.literal(true).optional(),
});

const refuse = (status: number, message: string): AppError =>
  new AppError({ code: status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR, message, status });

async function read<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  const body = schema.safeParse(await c.req.json().catch(() => null));
  if (body.success) return body.data;
  throw refuse(400, 'This could not be read. Load the page again.');
}

/** For whoever begins a conversation with a project in its workspace. */
export interface ProjectDoor {
  /**
   * Throws unless the owner has just said yes on this device to exactly this folder, with or without its pictures. That is used
   * up by it. What it returns chooses the project in the new conversation.
   */
  forNewThread(choice: ProjectChoice, auth: AuthContext): (threadId: string) => Promise<void>;
}

/**
 * The project in the workspace of a conversation. A copy of it goes into something that has the internet, so a folder is chosen
 * only together with a proof of the owner for exactly that one. Everything else here says what becomes of one that has its yes,
 * or takes it away.
 */
export function registerProjectRoutes(
  app: Hono<AppEnv>, authed: MiddlewareHandler<AppEnv>, deps: PartDeps & { changes: Pick<ChangeService, 'assertMayUse'> },
): ProjectDoor {
  const { repo, machines, changes } = deps;
  const { prove, challengeOf } = ownerDoor(deps);
  /** For the next conversation that a device begins. */
  const permissions = new Permissions();
  const nameOf = ({ project, media }: Pick<ProjectChoice, 'project' | 'media'>): string => `${media ? 'with' : 'without'} media ${project}`;
  const actFor = (thread: string | null, { project, media }: Pick<ProjectChoice, 'project' | 'media'>): OwnerAct => ({ do: 'project_in', thread, project, media });

  const threadOf = (c: Context<AppEnv>): ThreadRecord => {
    const thread = repo.getThread(c.req.param('id') ?? '');
    if (!thread) throw refuse(404, 'This conversation is not there any more.');
    return thread;
  };

  /** Null: a conversation that has not begun. */
  function assertWorkspace(thread: ThreadRecord | null): void {
    if (!machines.overview().setup?.isOn) throw needsMac();
    if (thread && !thread.machine?.isOn) throw refuse(409, 'Switch the workspace on first. Then a copy of a project can go in.');
  }

  /** A folder from the list, as long as no changes to another one wait in this conversation. */
  function assertMayBeThere(id: string, thread: ThreadRecord | null, suggests: boolean): void {
    assertProjectExists(repo, id);
    const project = repo.getProject(id)!;
    if (suggests) assertOpenForChanges(project);
    if (thread) changes.assertMayUse(thread.id, project);
  }

  /** What cannot be is refused before the yes counts, so that nobody says it in vain. */
  function assertMayChoose({ project, suggests }: ProjectChoice, thread: ThreadRecord | null): void {
    assertWorkspace(thread);
    assertMayBeThere(project, thread, suggests);
  }

  async function look(c: Context<AppEnv>, thread: ThreadRecord | null): Promise<Response> {
    const project = c.req.query('project');
    if (!project) throw refuse(400, 'Choose a folder first.');
    assertMayChoose({ project, media: false, suggests: false }, thread);
    const threadId = thread?.id ?? null;
    const found = await machines.project.offer({ threadId, project, signal: c.req.raw.signal });
    const challenge = (media: boolean) => challengeOf(c.get('auth'), actFor(threadId, { project, media }));
    const [text, media] = found.no ? [null, null] : [challenge(false), challenge(true)];
    const offer: ProjectOffer = { ...found, challenges: text && media ? { text, media } : null };
    return c.json(offer);
  }

  async function choose(c: Context<AppEnv>, thread: ThreadRecord | null): Promise<Response> {
    const { proof, ...choice } = await read(c, ChooseSchema);
    const auth = c.get('auth');
    const answer = (result: AnswerResult) => c.json({ result }, STATUS[result]);
    assertMayChoose(choice, thread);
    const proved = prove(auth, actFor(thread?.id ?? null, choice), proof);
    if (proved !== 'ok') return answer(proved);
    if (thread) await machines.project.choose(thread.id, choice);
    else permissions.add(auth.sessionId!, nameOf(choice));
    return answer('taken');
  }

  app.get('/api/new-thread/project/look', authed, (c) => look(c, null));
  app.post('/api/new-thread/project', authed, (c) => choose(c, null));
  app.get('/api/threads/:id/project/look', authed, (c) => look(c, threadOf(c)));
  app.post('/api/threads/:id/project', authed, (c) => choose(c, threadOf(c)));

  app.patch('/api/threads/:id/project', authed, async (c) => {
    const thread = threadOf(c);
    const change = await read(c, ChangeSchema);
    const here = machines.project.of(thread.id);
    // One that was taken out has no yes any more.
    if (!here || here.state === 'out') throw refuse(409, 'There is no project in the workspace.');
    if (change.suggests) assertMayBeThere(here.project, thread, true);
    await machines.project.change(thread.id, change);
    return c.json({ ok: true });
  });

  app.post('/api/threads/:id/project/find', authed, async (c) => {
    const thread = threadOf(c);
    assertWorkspace(thread);
    return c.json(await machines.project.lookNow(thread.id));
  });

  app.delete('/api/threads/:id/project', authed, async (c) => {
    await machines.project.takeOut(threadOf(c).id);
    return c.json({ ok: true });
  });

  return {
    forNewThread(choice, auth) {
      assertMayChoose(choice, null);
      const { sessionId } = auth;
      if (auth.kind !== 'session' || !sessionId || !permissions.has(sessionId, nameOf(choice))) {
        const message = `“${repo.getProject(choice.project)!.name}” stays out until you say yes to it once more.`;
        throw new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 403, problem: 'switch_on_again' });
      }
      // Now, and not once the conversation is there: two that begin at the same moment do not both get it.
      permissions.take(sessionId, nameOf(choice));
      return (threadId) => machines.project.choose(threadId, choice);
    },
  };
}
