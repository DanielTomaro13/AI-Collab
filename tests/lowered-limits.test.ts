import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '../src/shared/types.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { bootChanges, type Changes } from './changes-engine.js';
import { closeAll } from './engine-harness.js';

/** What the owner takes away counts at once, also for something that was prepared before. */

afterEach(closeAll);

const lower: Record<string, (t: Changes) => void> = {
  'the folder was removed': (t) => void t.server.repo.deleteProject(t.project.id),
  'the agent may not have files any more': (t) =>
    (['claude', 'codex'] as const).forEach((id) => t.limit(id, { files: false, changes: false })),
  'the folder was closed for changes': (t) => void t.server.repo.setProjectChanges(t.project.id, false),
};

/** One conversation has the only place of the agent, and `run` waits for it while `meanwhile` happens. */
async function waitForPlace(t: Changes, agent: ProviderId, meanwhile: () => void) {
  let free = () => {};
  const held = new Promise<void>((resolve) => (free = resolve));
  t.h.before = () => (t.calls.length === 1 ? held : undefined);
  const first = await t.start(t.conversation().id, 'parallel', { selectedAgents: [agent] });
  await t.waitFor(() => t.calls.length === 1, 'the first answer');
  const run = await t.start(t.conversation({ webAccess: true }).id, 'parallel', { selectedAgents: [agent] });
  await t.waitFor(() => t.events(run.id, 'message.place').length > 0, 'the second one to wait');
  meanwhile();
  free();
  await t.finish(first.id);
  expect((await t.finish(run.id)).status).toBe('completed');
  expect(t.calls).toHaveLength(2);
  return { call: t.calls[1]!, message: t.answers(run.id)[0]! };
}

describe('an agent that waited for a free place', () => {
  const env = { MAX_CONCURRENT_PER_PROVIDER: '1' };

  it('starts with what it is allowed by then', async () => {
    const t = await bootChanges({ env });
    t.limit('claude', { web: true });
    const { call, message } = await waitForPlace(t, 'claude', () => t.limit('claude', { files: false, changes: false }));
    expect(call.req.access).toBeUndefined();
    expect(call.system).toContain('You cannot search the web');
    expect(call.system).not.toContain('You can suggest changes');
    expect(message.gotPlaceAt).toBeGreaterThanOrEqual(message.queuedAt!);
  });

  it.each(Object.entries(lower))('gets no texts of files when %s', async (_, takeAway) => {
    const t = await bootChanges({ env });
    t.withoutTools('codex');
    const { call } = await waitForPlace(t, 'codex', () => takeAway(t));
    expect(t.calls[0]!.prompt).toContain('CART_TEXT');
    expect(call.prompt).not.toContain('_TEXT');
  });

  it('is told the same as before when nothing was taken away', async () => {
    const t = await bootChanges({ env });
    const { call } = await waitForPlace(t, 'claude', () => {});
    expect(call.req.access).toMatchObject({ changes: true });
    expect(t.service.log.filter((what) => what === 'open')).toHaveLength(2);
  });
});

describe('a message for later', () => {
  it('is not sent when something is switched off while the app asks the agents whether they are ready', async () => {
    const t = await bootChanges();
    const thread = t.conversation({ webAccess: true });
    const { adapters, repo } = t.server;
    const getHealth = adapters.getHealth.bind(adapters);
    adapters.getHealth = async (id, again) => {
      if (again) repo.updateThread(thread.id, { webAccess: false });
      return getHealth(id, again);
    };
    const url = `/api/threads/${thread.id}/waiting`;
    const message = { id: 'wait-1', content: 'Now in English', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'] };
    await t.api(url, 'POST', { ...message, waitsFor: 'answer' });
    await t.waitFor(() => repo.db.get('SELECT 1 FROM waiting_messages WHERE problem IS NOT NULL') || t.calls.length > 0, 'the decision');
    const { waiting } = (await t.api<{ waiting: WaitingMessage | null }>(url)).body;
    expect(waiting?.problem).toBe('The web was switched off for this conversation.');
    expect(t.calls).toEqual([]);
  });
});
