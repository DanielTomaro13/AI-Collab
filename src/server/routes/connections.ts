import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { RunCeiling } from '../../shared/access.js';
import { sayNoRoom } from '../../shared/connection-words.js';
import {
  TOOL_LIMITS, type AnswerResult, type ConnectionCode, type ConnectionsOverview, type OwnerAct, type OwnerProof, type TaskYes, type ToolRule,
} from '../../shared/connections.js';
import { AppError, ERROR_CODES, type ErrorCode } from '../../shared/errors.js';
import { PROVIDER_IDS, valuesOf, type ProviderId } from '../../shared/types.js';
import { ceilingDigest } from '../connections/digest.js';
import { plainName } from '../connections/results.js';
import { ConnectionStore, isOpen, toolKey } from '../connections/store.js';
import { Widen } from '../connections/store-widen.js';
import { oneLine } from '../connections/tools.js';
import type { CallRow, ConnectionRecord, YesKey } from '../connections/types.js';
import { factsOfCalls, viewCall, viewCallWhole, viewConnection, type CallViews } from '../connections/view.js';
import { redactSecrets } from '../hooks/secret-guard.js';
import { assertNoMachine } from '../machines/apart.js';
import type { AuthContext } from '../security/auth.js';
import { challengeFor, checkProof, isUsableKey, originsOf, ProofSchema, Signed, takeDeviceCode } from '../security/owner-yes.js';
import type { AppEnv, PartDeps } from './parts.js';

/** How long a device may take from "Switch on" to the first message of a new conversation. */
const PERMISSION_MS = 60 * 60_000;
const NEW_THREAD = 'new';

const Id = z.string().min(1).max(64);
const LowerSchema = z.strictObject({
  isOn: z.literal(false).optional(),
  withoutAgents: z.array(z.enum(PROVIDER_IDS)).optional(),
  tools: z.record(z.string(), z.enum(['off', 'ask'])).optional(),
});
const UseSchema = z.strictObject({ thread: Id.nullable(), connection: Id, proof: ProofSchema });
const AnswerSchema = z.discriminatedUnion('answer', [
  z.strictObject({ answer: z.literal('no'), why: z.string().max(4_000).optional() }),
  z.strictObject({ answer: z.enum(['once', 'always']), digest: z.string().max(200), proof: ProofSchema }),
]);
const YesKeySchema = z.strictObject({
  code: z.string().regex(/^\d{6}$/, 'Enter the six digits that your Mac shows.'),
  credentialId: Signed,
  spki: Signed,
  alg: z.union([z.literal(-7), z.literal(-257)]),
});

const RULES: ToolRule[] = ['off', 'ask', 'free'];
const STATUS: Record<AnswerResult, 200 | 403 | 409> = { taken: 200, already: 409, over: 409, other: 409, proof_old: 409, proof_wrong: 403, no_key: 403 };

const problem = (status: number, message: string, o: { code?: ErrorCode; problem?: ConnectionCode } = {}): AppError =>
  new AppError({ code: o.code ?? ERROR_CODES.VALIDATION_ERROR, message, status, problem: o.problem });
const notThere = (what: string): AppError => problem(404, `This ${what} is not there any more.`, { code: ERROR_CODES.NOT_FOUND });
const needsMac = (): AppError => problem(403, 'To allow more, use your Mac.', { problem: 'needs_mac' });
const switchOnAgain = (): AppError => problem(403, 'Switch the connection on once more.', { problem: 'switch_on_again' });

async function read<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  const body = schema.safeParse(await c.req.json().catch(() => null));
  if (body.success) return body.data;
  throw problem(400, body.error.issues.find(({ code }) => code === 'invalid_format')?.message ?? 'This could not be read. Load the page again.');
}

/** What a scheduled task may use while nobody is there, and the folder that it reads. */
export interface TaskToAgree {
  id: string;
  ceiling: RunCeiling;
  projectId: string | null;
  /** Its conversation, unless a new one begins. */
  threadId: string | null;
}

/** What the rest of the routes needs from those of the connections. */
export interface ConnectionDoor {
  /**
   * For a conversation that is about to begin with connections on. Throws unless this device was allowed each of them
   * just before. What it returns switches them on in the new conversation, which uses the permission up.
   */
  forNewThread(ids: readonly string[], auth: AuthContext): (threadId: string) => void;
  /**
   * For a scheduled task that uses connections. Throws `NeedsYes` unless the owner said yes to exactly this. What cannot
   * be is refused before that, so that nobody says yes in vain.
   * What it returns switches the connections on in the conversation of the task.
   */
  forTask(task: TaskToAgree, proof: OwnerProof | undefined, auth: AuthContext): (threadId: string) => void;
}

/** With what the owner has to say yes to. */
export class NeedsYes extends AppError {
  constructor(
    message: string,
    readonly what: TaskYes,
  ) {
    super({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 403, problem: 'needs_yes' });
  }
}

const YES_MISSING = {
  none: 'Look at what this task may do while you are not there, and say yes to it.',
  no_key: 'This device cannot say yes yet. Set it up under Connections.',
  proof_old: 'That took too long. Try once more.',
  proof_wrong: 'That did not work. Try once more.',
};

/** Connections that devices may switch on in the next conversation that they begin. Kept in memory only. */
class Permissions {
  private readonly until = new Map<string, number>();

  private static key = (sessionId: string, id: string): string => `${sessionId} ${id}`;

  add(sessionId: string, id: string): void {
    for (const [key, until] of this.until) if (until <= Date.now()) this.until.delete(key);
    this.until.set(Permissions.key(sessionId, id), Date.now() + PERMISSION_MS);
  }

  has = (sessionId: string | null, id: string): boolean => (this.until.get(Permissions.key(sessionId ?? '', id)) ?? 0) > Date.now();

  take(sessionId: string, id: string): void {
    this.until.delete(Permissions.key(sessionId, id));
  }
}

/** `/api/connections` and `/api/tool-calls`: everybody may take away here, and only a proof of the owner gives more. */
export function registerConnectionRoutes(app: Hono<AppEnv>, authed: MiddlewareHandler<AppEnv>, deps: PartDeps): ConnectionDoor {
  const { config, repo, adapters, schedules, getBoundPort, publish } = deps;
  const store = new ConnectionStore(repo.db);
  const widen = new Widen(repo.db);
  const permissions = new Permissions();

  /** The key of the device that asks, as long as the app is still open at the address for which it was made. */
  function keyOf(auth: AuthContext): { sessionId: string; key: YesKey; origins: string[] } | null {
    const key = auth.kind === 'session' && auth.sessionId ? repo.yesKeyOf(auth.sessionId) : null;
    const origins = originsOf(config, getBoundPort());
    return key && origins.some((origin) => new URL(origin).hostname === key.rpId) ? { sessionId: auth.sessionId!, key, origins } : null;
  }

  function prove(auth: AuthContext, act: OwnerAct, proof: OwnerProof): 'ok' | 'proof_old' | 'proof_wrong' | 'no_key' {
    const device = keyOf(auth);
    if (!device) return 'no_key';
    return checkProof(device.key, act, proof, { ...device, now: Date.now() });
  }

  const challengeOf = (auth: AuthContext, act: OwnerAct): string | null => {
    const device = keyOf(auth);
    return device && challengeFor(act, device.sessionId, Date.now());
  };

  function threadOf(id: string): string {
    if (!repo.getThread(id)) throw notThere('conversation');
    return id;
  }

  const tellThread = (id: string): void => void publish({ threadId: id, type: 'thread.updated', payload: { thread: repo.getThread(id) } });

  /** The line of a scheduled task says whether it can run with its connections. */
  function tellTasksWith(connection: string): void {
    for (const { task, threadId } of schedules.overview().tasks) {
      if (threadId && task.connections?.includes(connection)) publish({ threadId, type: 'schedule.updated', payload: {} });
    }
  }

  function agentsNow(): ConnectionsOverview['agents'] {
    const stateOf = (agent: ProviderId) => adapters.getCapabilities(agent).connections ?? 'not_here';
    return Object.fromEntries(PROVIDER_IDS.map((agent) => [agent, stateOf(agent)])) as ConnectionsOverview['agents'];
  }

  app.get('/api/connections', authed, async (c) => {
    if (store.list().length > 0) await adapters.learnVersions?.(PROVIDER_IDS);
    const auth = c.get('auth');
    const asked = c.req.query('thread');
    const thread = asked === undefined || asked === NEW_THREAD ? null : threadOf(asked);
    const isOnHere = (id: string): boolean => (thread === null ? permissions.has(auth.sessionId, id) : Object.hasOwn(store.onIn(thread), id));
    const usable = new Set(store.usable().map(({ id }) => id));
    const always = new Set(thread === null ? [] : Object.entries(store.onIn(thread)).flatMap(([id, keys]) => keys.map((key) => `${id}:${key}`)));
    const here = ({ id, tools }: ConnectionRecord) => {
      const challenge = usable.has(id) && !isOnHere(id) ? challengeOf(auth, { do: 'use', thread, connection: id }) : null;
      const alwaysHere = tools.filter((tool) => isOpen(tool) && tool.rule === 'ask' && always.has(`${id}:${toolKey(tool)}`)).map(({ title }) => title);
      return { isOnHere: isOnHere(id), ...(challenge ? { challenge } : {}), ...(alwaysHere.length > 0 ? { alwaysHere } : {}) };
    };
    const key = keyOf(auth)?.key;
    const overview: ConnectionsOverview = {
      connections: store.list().map((connection) => ({ ...viewConnection(connection), ...(asked === undefined ? {} : here(connection)) })),
      agents: agentsNow(),
      yesKey: key ? { credentialId: key.credentialId } : null,
      waiting: store.waiting(),
    };
    return c.json(overview);
  });

  app.patch('/api/connections/:id', authed, async (c) => {
    const connection = store.get(c.req.param('id'));
    if (!connection) throw notThere('connection');
    const body = LowerSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw needsMac();
    const ruleOf = new Map(connection.tools.map(({ name, rule }) => [name, rule]));
    const isWider = Object.entries(body.data.tools ?? {}).some(([name, rule]) => RULES.indexOf(rule) > RULES.indexOf(ruleOf.get(name) ?? 'off'));
    if (isWider) throw needsMac();
    const lowered = store.lower(connection.id, body.data);
    tellTasksWith(connection.id);
    return c.json({ connection: viewConnection(lowered) });
  });

  /** Beside those that are on there already. An agent cannot take in more of them. */
  function checkRoom(ids: ReadonlySet<string>, isOn: (id: string) => boolean): void {
    const why = sayNoRoom(store.list().filter(({ id }) => ids.has(id) || isOn(id)));
    if (why) throw problem(409, why, { problem: 'too_many_tools' });
  }

  app.post('/api/connections/use', authed, async (c) => {
    const { thread, connection, proof } = await read(c, UseSchema);
    const auth = c.get('auth');
    const answer = (result: AnswerResult) => c.json({ result }, STATUS[result]);
    if (!keyOf(auth)) return answer('no_key');
    if (thread !== null) assertNoMachine(repo.db, repo.getThread(threadOf(thread))!);
    if (!store.usable().some(({ id }) => id === connection)) throw notThere('connection');
    const isOnHere = thread === null ? null : store.onIn(thread);
    checkRoom(new Set([connection]), (id) => (isOnHere ? Object.hasOwn(isOnHere, id) : permissions.has(auth.sessionId, id)));
    const proved = prove(auth, { do: 'use', thread, connection }, proof);
    if (proved !== 'ok') return answer(proved);
    if (thread === null) permissions.add(auth.sessionId!, connection);
    else if (!widen.switchOn(thread, connection)) return answer('over');
    else {
      tellThread(thread);
      tellTasksWith(connection);
    }
    return answer('taken');
  });

  app.delete('/api/threads/:id/connections/:connection', authed, (c) => {
    const { id, connection } = c.req.param();
    if (id === NEW_THREAD) {
      permissions.take(c.get('auth').sessionId ?? '', connection);
      return c.json({ ok: true });
    }
    store.switchOff(threadOf(id), connection);
    tellThread(id);
    tellTasksWith(connection);
    return c.json({ ok: true });
  });

  const viewsFor = (auth: AuthContext, threadId: string): CallViews => ({
    ...factsOfCalls(threadId, repo, store),
    challengesOf({ id, digest }: CallRow) {
      const challenge = (answer: 'once' | 'always') => challengeOf(auth, { do: 'answer', call: id, digest, answer });
      const [once, always] = [challenge('once'), challenge('always')];
      return once && always ? { once, always } : null;
    },
  });

  app.get('/api/threads/:id/tool-calls', authed, (c) => {
    const views = viewsFor(c.get('auth'), threadOf(c.req.param('id')));
    return c.json({ calls: views.among.map((call) => viewCall(call, views)) });
  });

  app.get('/api/tool-calls/:id', authed, (c) => {
    const call = store.call(c.req.param('id'));
    if (!call) throw notThere('step');
    return c.json({ call: viewCallWhole(call, viewsFor(c.get('auth'), call.threadId)) });
  });

  /** "No" needs no proof. The step itself tells all screens when it goes on. */
  function refuse(call: CallRow, why: string | undefined, auth: AuthContext): AnswerResult {
    const words = why && oneLine(config.secretGuardMode === 'off' ? why : redactSecrets(why).redactedText, TOOL_LIMITS.wordsChars);
    const isTaken = store.move(call.id, ['waiting'], 'refused', {
      reason: 'said_no', words: words || null, decidedBy: 'owner', decidedOn: auth.deviceLabel, decidedAt: Date.now(),
    });
    if (isTaken) return 'taken';
    const now = store.call(call.id);
    return now && (now.decidedBy === 'owner' || !['refused', 'stopped'].includes(now.state)) ? 'already' : 'over';
  }

  app.post('/api/tool-calls/:id/answer', authed, async (c) => {
    const body = await read(c, AnswerSchema);
    const auth = c.get('auth');
    const answer = (result: AnswerResult) => c.json({ result }, STATUS[result]);
    const call = store.call(c.req.param('id'));
    if (!call) throw notThere('step');
    if (body.answer === 'no') return answer(refuse(call, body.why, auth));
    const proved = prove(auth, { do: 'answer', call: call.id, digest: body.digest, answer: body.answer }, body.proof);
    return answer(proved === 'ok' ? widen.allow(call.id, body.digest, body.answer, auth.deviceLabel ?? 'A device') : proved);
  });

  /** Needs no proof: every device may also do a task now to which the owner has said yes. */
  app.post('/api/tool-calls/:id/looked', authed, (c) => {
    const call = store.call(c.req.param('id'));
    if (!call) throw notThere('step');
    if (store.holdsTask(call)) {
      store.clear(call.id, Date.now());
      const { threadId, runId, messageId } = call;
      const waiting = store.waiting().find((entry) => entry.threadId === threadId)?.calls ?? 0;
      publish({ threadId, runId, type: 'tools.updated', payload: { messageId, waiting } });
      publish({ threadId, type: 'schedule.updated', payload: {} });
    }
    return c.json({ ok: true });
  });

  app.post('/api/yes-key', authed, async (c) => {
    const { code, ...key } = await read(c, YesKeySchema);
    const auth = c.get('auth');
    const origin = c.req.header('origin') ?? '';
    if (auth.kind !== 'session' || !auth.sessionId) throw problem(403, 'Only a device that is signed in can be set up to say yes.');
    if (!originsOf(config, getBoundPort()).includes(origin)) throw problem(409, 'Saying yes does not work at this address. Open the app at its https address, or at http://localhost.');
    if (!isUsableKey(key)) throw problem(422, 'The app cannot use the key of this device.');
    const taken = takeDeviceCode(config.dataDir, code);
    if (taken === 'over') throw problem(409, 'This number does not work any more. Get a new one on your Mac.');
    if (taken === 'wrong') throw problem(403, 'Your Mac shows another number.');
    repo.setYesKey(auth.sessionId, { ...key, rpId: new URL(origin).hostname, at: Date.now() });
    return c.json({ ok: true });
  });

  /** What a task may do while nobody is there, in the words of the owner. */
  function describeTask({ ceiling, projectId }: TaskToAgree): Omit<TaskYes, 'challenge'> {
    const agents = valuesOf(ceiling);
    const names = new Set(agents.flatMap(({ tools = [] }) => tools));
    const uses = store.list().flatMap(({ id, name, tools }) => {
      const open = tools.filter((tool) => names.has(`${id}:${toolKey(tool)}`));
      const titles = (looks: boolean) => open.filter((tool) => tool.looks === looks).map(({ title }) => plainName(title));
      return open.length > 0 ? [{ name: plainName(name), looks: titles(true), changes: titles(false) }] : [];
    });
    const folder = projectId && agents.some(({ files }) => files) ? repo.getProject(projectId)?.name : null;
    return { uses, web: agents.some(({ web }) => web), folder: folder ?? null };
  }

  return {
    forTask(task, proof, auth) {
      const ids = new Set(valuesOf(task.ceiling).flatMap(({ connections = [] }) => connections));
      const isOnThere = task.threadId === null ? {} : store.onIn(task.threadId);
      checkRoom(ids, (id) => Object.hasOwn(isOnThere, id));
      const act: OwnerAct = { do: 'schedule_on', task: task.id, digest: ceilingDigest(task.ceiling, task.projectId) };
      const proved = !keyOf(auth) ? 'no_key' : proof ? prove(auth, act, proof) : 'none';
      if (proved !== 'ok') throw new NeedsYes(YES_MISSING[proved], { challenge: challengeOf(auth, act), ...describeTask(task) });
      return (threadId) => {
        for (const id of ids) widen.switchOn(threadId, id);
        tellThread(threadId);
      };
    },
    forNewThread(ids, auth) {
      if (ids.length === 0) return () => {};
      if (auth.kind !== 'session' || !ids.every((id) => permissions.has(auth.sessionId, id))) throw switchOnAgain();
      return (threadId) => {
        for (const id of ids) {
          permissions.take(auth.sessionId!, id);
          widen.switchOn(threadId, id);
        }
      };
    },
  };
}
