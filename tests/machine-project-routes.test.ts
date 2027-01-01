import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnswerResult, OwnerProof } from '../src/shared/connections.js';
import { AppError } from '../src/shared/errors.js';
import type { ProjectChoice, ProjectOffer } from '../src/shared/machines.js';
import type { ThreadRecord } from '../src/shared/types.js';
import { connect } from './connections-harness.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { bootWithProjects, type WithProjects } from './project-stand-in.js';
import { Phone } from './signed-in-phone.js';

/** The doors through which a project gets into a workspace. Only the owner opens them, each time for one folder. */

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
});

type Answer = { result?: AnswerResult; error?: { code: string; message: string; problem?: string; actionHint?: string } };
type Looked = ProjectOffer & Answer;

const MINUTE = 60_000;
/** Null: for a conversation that has not begun. */
const base = (thread: string | null): string => (thread === null ? '/api/new-thread/project' : `/api/threads/${thread}/project`);
const lookAt = (phone: Phone, thread: string | null, project: string) => phone.ask<Looked>(`${base(thread)}/look?project=${project}`);
const send = (phone: Phone, thread: string | null, body: object) => phone.ask<Answer>(base(thread), 'POST', body);

/** As the screen does it: look, sign what stands there, send. */
async function sayYes(phone: Phone, thread: string | null, choice: ProjectChoice) {
  const { challenges } = (await lookAt(phone, thread, choice.project)).body;
  return send(phone, thread, { ...choice, proof: phone.device.says(challenges![choice.media ? 'media' : 'text']) });
}
const begin = (phone: Phone, project?: ProjectChoice) => phone.ask<Answer & { thread: ThreadRecord }>('/api/threads', 'POST', { machine: { ...(project ? { project } : {}) } });
const countThreads = (t: WithProjects): number => t.server.repo.listThreadSummaries({ includeArchived: true }).length;

describe('a look at a folder', () => {
  it('says what would go in and what to sign for it, and sends nothing', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    for (const where of [thread, null]) {
      const { status, body } = await lookAt(t.phone, where, t.shop.id);
      expect([status, body]).toMatchObject([200, { project: t.shop.id, name: 'shop', files: 412, media: { files: 38 }, leftOut: { counts: { secret_name: 3 } }, without: ['antigravity'] }]);
      expect(body.challenges!.text).not.toBe(body.challenges!.media);
    }
    expect(t.s.offered).toEqual([thread, null]);
    expect(t.s.chosen).toEqual([]);
  });

  it('has nothing to sign for a device that cannot say yes, and for a folder that cannot go in', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const other = new Phone(t, 'Other phone');
    expect((await lookAt(other, thread, t.shop.id)).body.challenges).toBeNull();
    expect((await t.api<ProjectOffer>(`${base(thread)}/look?project=${t.shop.id}`)).body.challenges).toBeNull();
    t.s.offer = { no: 'too_large' };
    expect((await lookAt(t.phone, thread, t.shop.id)).body).toMatchObject({ no: 'too_large', challenges: null });
  });

  it('is only for a folder from the list on the Mac, and where a workspace is on', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    expect((await lookAt(t.phone, thread, '')).status).toBe(400);
    expect((await lookAt(t.phone, thread, 'none')).status).toBe(400);
    expect((await lookAt(t.phone, 'none', t.shop.id)).status).toBe(404);
    expect(await lookAt(t.phone, t.thread().id, t.shop.id)).toMatchObject({ status: 409, body: { error: { message: 'Switch the workspace on first. Then a copy of a project can go in.' } } });
    await t.lower({ isOn: false });
    for (const where of [thread, null]) expect(await lookAt(t.phone, where, t.shop.id)).toMatchObject({ status: 409, body: { error: { problem: 'machine_needs_mac' } } });
    expect(t.s.offered).toEqual([]);
  });
});

describe('the yes of the owner', () => {
  it('puts exactly this folder into exactly this conversation', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const choice = { project: t.shop.id, media: false, suggests: false };
    expect(await sayYes(t.phone, thread, choice)).toEqual({ status: 200, body: { result: 'taken' } });
    expect(t.s.chosen).toEqual([[thread, choice]]);
    // It is no folder that the AIs could open on the Mac.
    expect(t.server.repo.getThread(thread)).toMatchObject({ workspaceId: null, changeFiles: false });
    expect(await sayYes(t.phone, thread, { ...choice, media: true })).toMatchObject({ body: { result: 'taken' } });
    expect(t.s.chosen.at(-1)).toEqual([thread, { ...choice, media: true }]);
  });

  /** Each of them signs something real, and then asks for something else with it. */
  const others: [string, AnswerResult, (o: { t: WithProjects; thread: string; other: string }) => Promise<[string | null, object]>][] = [
    ['another folder', 'proof_old', async ({ t, thread }) => [thread, { project: t.blog.id, proof: await sign(t, thread) }]],
    ['another conversation', 'proof_old', async ({ t, thread, other }) => [other, { proof: await sign(t, thread) }]],
    ['the next conversation, from one that is there', 'proof_old', async ({ t, thread }) => [null, { proof: await sign(t, thread) }]],
    ['a conversation that is there, from the next one', 'proof_old', async ({ t, thread }) => [thread, { proof: await sign(t, null) }]],
    ['the pictures as well, from one for texts only', 'proof_old', async ({ t, thread }) => [thread, { media: true, proof: await sign(t, thread, 'text') }]],
    ['texts only, from one for the pictures as well', 'proof_old', async ({ t, thread }) => [thread, { proof: await sign(t, thread, 'media') }]],
    ['a project, from one for a connection', 'proof_old', async ({ t, thread }) => {
      const { id } = connect(t.server.db);
      const plain = t.thread().id;
      const { challenge } = (await t.phone.overview(plain)).connections.find((one) => one.id === id)!;
      return [thread, { proof: t.phone.device.says(challenge!) }];
    }],
    ['anything, with another signature', 'proof_wrong', async ({ t, thread }) => [thread, { proof: { ...(await sign(t, thread)), signature: 'AAAA' } }]],
    ['anything, from a device where nobody has shown who it is', 'proof_wrong', async ({ t, thread }) => [thread, { proof: t.phone.device.says(await challenge(t, thread), { flags: 1 }) }]],
    ['anything, when it was said long ago', 'proof_old', async ({ t, thread }) => {
      const proof = await sign(t, thread);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now + 11 * MINUTE);
      return [thread, { proof }];
    }],
  ];
  const challenge = async (t: WithProjects, thread: string | null, kind: 'text' | 'media' = 'text') => (await lookAt(t.phone, thread, t.shop.id)).body.challenges![kind];
  const sign = async (t: WithProjects, thread: string | null, kind?: 'text' | 'media'): Promise<OwnerProof> => t.phone.device.says(await challenge(t, thread, kind));

  it.each(others)('does not count for %s', async (_what, result, make) => {
    const t = await bootWithProjects();
    const [thread, other] = [await t.withMachine(), await t.withMachine('Another one')];
    const [where, body] = await make({ t, thread, other });
    const said = await send(t.phone, where, { project: t.shop.id, media: false, suggests: false, ...body });
    expect(said).toEqual({ status: result === 'proof_wrong' ? 403 : 409, body: { result } });
    expect(t.s.chosen).toEqual([]);
    // Nothing was left behind for a conversation that begins now either.
    for (const media of [false, true]) expect((await begin(t.phone, { project: t.shop.id, media, suggests: false })).status).toBe(403);
    expect(t.s.chosen).toEqual([]);
  });

  it('is needed at all, and in full', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const proof = await sign(t, thread);
    const choice = { project: t.shop.id, media: false, suggests: false };
    for (const body of [choice, { ...choice, proof: null }, { ...choice, proof: {} }, { ...choice, proof: { ...proof, more: 1 } }, { project: t.shop.id, suggests: false, proof }, { ...choice, proof, thread: null }]) {
      for (const where of [thread, null]) expect((await send(t.phone, where, body)).status).toBe(400);
    }
    expect(t.s.chosen).toEqual([]);
  });

  it('counts once', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const body = { project: t.shop.id, media: false, suggests: false, proof: await sign(t, thread) };
    expect((await send(t.phone, thread, body)).body.result).toBe('taken');
    expect((await t.phone.ask(base(thread), 'DELETE')).status).toBe(200);
    expect(t.stateOf(thread)).toBe('out');
    expect(await send(t.phone, thread, body)).toEqual({ status: 409, body: { result: 'proof_old' } });
    expect([t.s.chosen.length, t.stateOf(thread)]).toEqual([1, 'out']);
  });

  it('counts for the device that said it, as long as that is signed in', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const body = { project: t.shop.id, media: false, suggests: false, proof: await sign(t, thread) };
    const other = await new Phone(t, 'Other phone').setUp();
    expect((await send(other, thread, body)).body.result).toBe('proof_wrong');
    expect(await send(new Phone(t, 'A third one'), thread, body)).toEqual({ status: 403, body: { result: 'no_key' } });
    expect((await t.api<Answer>(base(thread), 'POST', body)).body).toEqual({ result: 'no_key' });
    t.server.db.run('UPDATE sessions SET revoked_at = 1 WHERE id = ?', t.phone.sessionId);
    expect((await send(t.phone, thread, body)).status).not.toBe(200);
    expect(t.s.chosen).toEqual([]);
  });

  it('is not used up by something that cannot be', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const body = { project: t.shop.id, media: false, suggests: false, proof: await sign(t, thread) };
    expect(await send(t.phone, thread, { ...body, suggests: true })).toMatchObject({ status: 409, body: { error: { code: 'CHANGES_CLOSED', message: '“shop” is closed for changes. Allow it on the Mac.', actionHint: expect.stringContaining('npm run projects -- changes shop on') } } });
    await t.server.machines.switchOff(thread);
    expect((await send(t.phone, thread, body)).status).toBe(409);
    await t.server.machines.switchOn(thread, {});
    expect(t.s.chosen).toEqual([]);
    expect((await send(t.phone, thread, body)).body.result).toBe('taken');
  });

  it('is not asked for as long as changes to another folder wait', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const body = { project: t.shop.id, media: false, suggests: false, proof: await sign(t, thread) };
    const waits = vi.spyOn(t.server.changes, 'assertMayUse').mockImplementation(() => {
      throw new AppError({ code: 'VALIDATION_ERROR', message: 'Others wait.', status: 409 });
    });
    expect((await lookAt(t.phone, thread, t.shop.id)).status).toBe(409);
    expect((await send(t.phone, thread, body)).status).toBe(409);
    expect(waits).toHaveBeenLastCalledWith(thread, expect.objectContaining({ id: t.shop.id }));
    expect(t.s.chosen).toEqual([]);
    waits.mockRestore();
    expect((await send(t.phone, thread, body)).body.result).toBe('taken');
  });

  it('is not enough for a folder that was taken off the list on the Mac meanwhile', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const proof = await sign(t, thread);
    t.server.repo.deleteProject(t.shop.id);
    expect((await send(t.phone, thread, { project: t.shop.id, media: false, suggests: false, proof })).status).toBe(400);
    expect(t.s.chosen).toEqual([]);
  });
});

describe('a new conversation', () => {
  it('begins with the project that this device was just allowed, once', async () => {
    const t = await bootWithProjects();
    const choice = { project: t.shop.id, media: false, suggests: false };
    const isRefused = { status: 403, body: { error: { problem: 'switch_on_again', message: '“shop” stays out until you say yes to it once more.' } } };
    expect(await begin(t.phone, choice)).toMatchObject(isRefused);
    expect((await sayYes(t.phone, null, choice)).body.result).toBe('taken');
    expect(t.s.chosen).toEqual([]);

    const other = await new Phone(t, 'Other phone').setUp();
    for (const [phone, wants] of [[other, choice], [t.phone, { ...choice, media: true }], [t.phone, { ...choice, project: t.blog.id }]] as const) {
      expect((await begin(phone, wants)).body.error?.problem).toBe('switch_on_again');
    }
    expect((await t.api<Answer>('/api/threads', 'POST', { machine: { project: choice } })).body.error?.problem).toBe('switch_on_again');
    expect(countThreads(t)).toBe(0);

    const { status, body } = await begin(t.phone, choice);
    expect([status, body.thread]).toMatchObject([201, { machine: { isOn: true, knowsYou: false }, workspaceId: null }]);
    expect(t.s.chosen).toEqual([[body.thread.id, choice]]);
    expect(await begin(t.phone, choice)).toMatchObject(isRefused);
    expect(countThreads(t)).toBe(1);
  });

  it('gets it only once, also when two begin at the same moment', async () => {
    const t = await bootWithProjects();
    const choice = { project: t.shop.id, media: true, suggests: false };
    await sayYes(t.phone, null, choice);
    const both = await Promise.all([begin(t.phone, choice), begin(t.phone, choice)]);
    expect(both.map(({ status }) => status).sort()).toEqual([201, 403]);
    expect(t.s.chosen).toHaveLength(1);
  });

  it('has an hour for that', async () => {
    const t = await bootWithProjects();
    const choice = { project: t.shop.id, media: false, suggests: false };
    await sayYes(t.phone, null, choice);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61 * MINUTE);
    expect((await begin(t.phone, choice)).body.error?.problem).toBe('switch_on_again');
    expect(t.s.chosen).toEqual([]);
  });

  it('is not there when the project could not be chosen in it', async () => {
    const t = await bootWithProjects();
    const choice = { project: t.shop.id, media: false, suggests: false };
    await sayYes(t.phone, null, choice);
    t.s.fails = new Error('No room');
    expect((await begin(t.phone, choice)).status).toBe(500);
    expect(countThreads(t)).toBe(0);
    t.s.fails = null;
    expect((await begin(t.phone, choice)).status).toBe(403);
  });

  it('may suggest changes from the start only to a folder that is open for them', async () => {
    const t = await bootWithProjects();
    const choice = { project: t.shop.id, media: false, suggests: true };
    await sayYes(t.phone, null, { ...choice, suggests: false });
    expect((await begin(t.phone, choice)).body.error?.code).toBe('CHANGES_CLOSED');
    t.server.repo.setProjectChanges(t.shop.id, true);
    const { body } = await begin(t.phone, choice);
    expect(t.s.chosen).toEqual([[body.thread.id, choice]]);
  });

  it('never has it together with a folder or a connection', async () => {
    const t = await bootWithProjects();
    const choice = { project: t.shop.id, media: false, suggests: false };
    await sayYes(t.phone, null, choice);
    for (const more of [{ workspaceId: t.shop.id }, { connections: ['c1'] }]) {
      expect(await t.phone.ask<Answer>('/api/threads', 'POST', { machine: { project: choice }, ...more })).toMatchObject({ status: 409, body: { error: { problem: 'machine_not_together' } } });
    }
    expect((await begin(t.phone, choice)).status).toBe(201);
  });
});

describe('a project that has its yes', () => {
  it('is changed without another one, but never to something else', async () => {
    const t = await bootWithProjects();
    const thread = await t.withMachine();
    const change = (body: unknown, where = thread) => t.phone.ask<Answer & { ok?: true }>(base(where), 'PATCH', body);
    const none = { status: 409, body: { error: { message: 'There is no project in the workspace.' } } };
    expect(await change({ putAgain: true })).toMatchObject(none);
    await sayYes(t.phone, thread, { project: t.shop.id, media: false, suggests: false });
    for (const body of [{ project: t.blog.id }, { media: true }, { suggests: false, media: true }, { putAgain: false }, { state: 'in' }, { bring: 'yes' }, null]) expect((await change(body)).status).toBe(400);
    expect(t.s.changed).toEqual([]);

    expect(await change({ bring: true, over: ['src/cart.ts'], part: ['src', ''] })).toEqual({ status: 200, body: { ok: true } });
    expect(t.s.changed).toEqual([[thread, { bring: true, over: ['src/cart.ts'], part: ['src', ''] }]]);
    // It was in there, and is out now: without its yes nothing brings it back.
    await t.finish((await t.start(thread, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(t.stateOf(thread)).toBe('in');
    await t.phone.ask(base(thread), 'DELETE');
    expect(t.server.machines.project.of(thread)).toMatchObject({ state: 'out' });
    for (const body of [{ putAgain: true }, { bring: true }, { again: true }]) expect(await change(body)).toMatchObject(none);
    expect([t.s.changed.length, t.stateOf(thread)]).toEqual([1, 'out']);
    expect((await change({ bring: true }, 'none')).status).toBe(404);
  });

  it('gets suggestions only when the folder is open for them, and no other one waits', async () => {
    const t = await bootWithProjects();
    const thread = await t.withProject();
    const change = (suggests: boolean) => t.phone.ask<Answer>(base(thread), 'PATCH', { suggests });
    expect((await change(true)).body.error).toMatchObject({ code: 'CHANGES_CLOSED', message: '“shop” is closed for changes. Allow it on the Mac.' });
    t.server.repo.setProjectChanges(t.shop.id, true);
    const waits = vi.spyOn(t.server.changes, 'assertMayUse').mockImplementationOnce(() => {
      throw new Error('Changes to another folder wait.');
    });
    expect((await change(true)).status).toBe(500);
    expect(waits).toHaveBeenCalledWith(thread, expect.objectContaining({ id: t.shop.id }));
    expect(t.s.changed).toEqual([]);
    expect((await change(true)).status).toBe(200);
    // To take that away nothing is asked.
    t.server.repo.setProjectChanges(t.shop.id, false);
    expect((await change(false)).status).toBe(200);
    expect(t.s.changed.map(([, { suggests }]) => suggests)).toEqual([true, false]);
  });

  it('is looked at once more when the owner taps, and goes with one tap', async () => {
    const t = await bootWithProjects();
    const thread = await t.withProject();
    expect(await t.phone.ask(`${base(thread)}/find`, 'POST', {})).toEqual({ status: 200, body: { isNew: true } });
    await t.server.machines.switchOff(thread);
    expect((await t.phone.ask(`${base(thread)}/find`, 'POST', {})).status).toBe(409);
    expect(t.s.looked).toEqual([thread]);
    // Also where the workspace is off.
    expect(await t.phone.ask(base(thread), 'DELETE')).toEqual({ status: 200, body: { ok: true } });
    expect(t.stateOf(thread)).toBe('out');
  });
});

it('nobody who is not signed in gets through any of these doors', async () => {
  const t = await bootEngine({ env: { AI_COLLAB_DEV_NO_AUTH: 'false', AI_COLLAB_PRETEND_WORKSPACES: 'true' } });
  const { id } = t.thread();
  for (const [method, route] of [
    ['GET', '/api/new-thread/project/look?project=p'], ['POST', '/api/new-thread/project'], ['GET', `/api/threads/${id}/project/look?project=p`],
    ['POST', `/api/threads/${id}/project`], ['PATCH', `/api/threads/${id}/project`], ['POST', `/api/threads/${id}/project/find`], ['DELETE', `/api/threads/${id}/project`],
  ] as const) {
    expect([method, route, (await t.api(route, method, method === 'GET' ? undefined : {})).status]).toEqual([method, route, 401]);
  }
});

it('where no workspace was set up nothing can be chosen', async () => {
  const t = await bootEngine();
  const { id } = t.server.repo.createProject({ name: 'shop', path: t.projectDir });
  const phone = await new Phone(t, 'My phone').setUp();
  const needsMac = { status: 409, body: { error: { problem: 'machine_needs_mac' } } };
  expect(await lookAt(phone, null, id)).toMatchObject(needsMac);
  expect(await lookAt(phone, t.thread().id, id)).toMatchObject(needsMac);
  expect(await begin(phone, { project: id, media: false, suggests: false })).toMatchObject(needsMac);
});
