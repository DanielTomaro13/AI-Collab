import crypto from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderId, RunMode } from '../src/shared/types.js';
import { bootChanges } from './changes-engine.js';
import { AGENTS, closeAll, review } from './engine-harness.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
});

const WAYS: Array<[RunMode, ProviderId[]]> = [
  ['parallel', ['claude']],
  ['parallel', AGENTS],
  ['council', AGENTS],
  ['relay', AGENTS],
  ['collaborate', AGENTS],
];

const FILES_AS_BEFORE =
  'You can list, search, and read the files of the user\'s project "Corner shop" in this turn, but you cannot change them. ' +
  'Look at the files instead of guessing what they hold, and name each file you rely on by its path inside the folder.';

/** Everything that the agents get in all ways of working, also when an answer is written again or added. */
async function whatAgentsGet(offered: boolean) {
  // Who comes first is drawn by lot in a council.
  vi.spyOn(crypto, 'randomInt').mockImplementation((() => 0) as never);
  const t = await bootChanges();
  if (!offered) {
    t.server.repo.setProjectChanges(t.project.id, false);
    for (const agent of [...AGENTS, 'codex' as const]) t.limit(agent, { changes: false });
  }
  t.h.script = ({ phase, agent }) =>
    phase === 'review'
      ? review({ criticalGap: agent === 'claude', gaps: ['s1: too short'], files: [{ path: 'src/cart.js', problem: 'P' }] })
      : undefined;
  const got: string[] = [];
  for (const webAccess of [false, true]) {
    for (const [mode, selectedAgents] of WAYS) {
      const from = t.calls.length;
      const thread = t.conversation({ changeFiles: false, webAccess });
      const run = await t.start(thread.id, mode, { selectedAgents });
      await t.finish(run.id);
      const [, second] = t.answers(run.id);
      await t.retry((second ?? t.answers(run.id)[0]!).id);
      if (!second) await t.server.engine.addMissingAgent(run.id, 'codex');
      await t.server.engine.waitForIdle();
      const calls = t.calls.slice(from).map(({ agent, req: { signal: _signal, ...req } }) => {
        expect(req).not.toHaveProperty('planOnly');
        expect(req.access?.projectDir).toBe(t.projectDir);
        expect(req.systemPrompt).toContain(FILES_AS_BEFORE);
        return `${agent} ${JSON.stringify(req)}`
          .replaceAll(t.root, 'ROOT')
          .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'ID')
          .replace(/\b[0-9a-f]{32}\b/g, 'NONCE')
          .replace(/"(\w*(?:At|Ms))":\d+/g, '"$1":0');
      });
      got.push(`${mode} ${webAccess}`, ...calls.sort());
    }
  }
  expect(t.service.log).toEqual([]);
  return got;
}

it('gives agents the same words in every way of working until changes are switched on', async () => {
  const [offered, plain] = [await whatAgentsGet(true), await whatAgentsGet(false)];
  expect(plain.length).toBeGreaterThan(50);
  expect(offered).toEqual(plain);
  expect(offered.join()).not.toMatch(/@@|suggest(ed)? changes|solvedFiles|"files"/);
});
