import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { underCeiling, type RunAccessSnapshot, type RunAgentAccess, type RunCeiling } from '../src/shared/access.js';
import { accessInRun, resolveTurnAccess, snapshotRunAccess } from '../src/server/access.js';
import { readRunAccess } from '../src/web/lib/access.js';
import { bootEngine, closeAll } from './engine-harness.js';

afterEach(closeAll);

const POINTS = ['web', 'files', 'changes'] as const;
const some = (web: boolean, files: boolean, changes: boolean): RunAgentAccess => ({ web, files, changes });
/** Every way to say yes or no to the three points. */
const EVERY = [false, true].flatMap((web) =>
  [false, true].flatMap((files) => [false, true].map((changes) => some(web, files, changes))),
);
const say = (access: RunAgentAccess | 'missing') =>
  access === 'missing' ? 'missing' : POINTS.filter((point) => access[point]).join('+') || 'nothing';

describe('the lower of two', () => {
  it('is what both allow, and all of it without a ceiling', () => {
    for (const access of EVERY) {
      expect(underCeiling(access, undefined)).toBe(access);
      for (const most of EVERY) {
        const both = some(access.web && most.web, access.files && most.files, access.changes && most.changes);
        expect(underCeiling(access, most), `${say(access)} under ${say(most)}`).toEqual(both);
      }
    }
  });

  it('sends the texts of files only when both say so', () => {
    const texts = { ...some(false, false, true), text: true };
    expect(underCeiling(texts, texts).text).toBe(true);
    expect(underCeiling(texts, some(true, true, true))).not.toHaveProperty('text');
    expect(underCeiling(some(true, true, true), texts)).not.toHaveProperty('text');
  });
});

describe('what an agent may use in a run', () => {
  /** Settings x conversation x ceiling, 8 x 8 x 10 of them. */
  it('is what the settings, the conversation and the ceiling all allow, at the start and in each later turn', async () => {
    const t = await bootEngine();
    const { repo, adapters, config } = t.server;
    const deps = { repo, adapters, config };
    const project = repo.createProject({ name: 'Corner shop', path: t.projectDir });
    repo.setProjectChanges(project.id, true);
    const agent = 'claude';
    const supported = adapters.getCapabilities(agent).access!;
    expect(supported).toEqual({ web: true, files: true, changes: true });
    let seen = 0;

    for (const settings of EVERY) {
      for (const on of EVERY) {
        const thread = { webAccess: on.web, workspaceId: on.files ? project.id : null, changeFiles: on.changes };
        for (const most of [undefined, 'missing' as const, ...EVERY]) {
          const ceiling: RunCeiling | undefined = most && (most === 'missing' ? { grok: some(true, true, true) } : { [agent]: most });
          const cap = most === undefined ? some(true, true, true) : most === 'missing' ? some(false, false, false) : most;
          const may = {
            web: settings.web && on.web && cap.web,
            files: settings.files && on.files && cap.files,
            changes: settings.files && settings.changes && on.files && on.changes && cap.changes,
          };
          const where = `settings ${say(settings)}, conversation ${say(on)}, ceiling ${most ? say(most) : 'none'}`;
          repo.setAccessLimit(agent, settings);

          // The first run, and what is stored with it for a retry and a restart.
          const first = snapshotRunAccess({ ...deps, thread, agents: [agent], ceiling });
          expect(first.agents[agent], `first run: ${where}`).toMatchObject(may);
          const stored = JSON.parse(JSON.stringify(first)) as RunAccessSnapshot;
          const turn = (snapshot: RunAccessSnapshot) =>
            resolveTurnAccess({ ...deps, snapshot, agent, copyDir: snapshot.changes ? t.projectDir : null });
          const inTurn = { web: may.web, projectDir: may.files ? t.projectDir : null, changes: may.changes };
          const nothing = !may.web && !may.files && !may.changes;
          expect(turn(stored), `later turn: ${where}`).toEqual(nothing ? undefined : inTurn);

          // Another agent that takes over, and one that is asked in addition.
          const without = { ...stored, agents: {} };
          expect(accessInRun({ ...deps, snapshot: without, agent }), `stand-in: ${where}`).toMatchObject(may);
          const added = turn(without);
          expect(added ?? some(false, false, false), `added agent: ${where}`).toMatchObject({ web: may.web, changes: false });
          expect(added?.projectDir ?? null, `added agent: ${where}`).toBe(may.files ? t.projectDir : null);

          // Whatever is allowed later does not add anything, and whatever is taken away counts at once.
          repo.setAccessLimit(agent, some(true, true, true));
          const later = turn(stored);
          for (const point of ['web', 'changes'] as const) {
            if (!may[point]) expect(later?.[point] ?? false, `raised later: ${where}`).toBe(false);
          }
          if (!may.files) expect(later?.projectDir ?? null, `raised later: ${where}`).toBeNull();
          repo.setAccessLimit(agent, some(false, false, false));
          expect(turn(stored), `lowered later: ${where}`).toBeUndefined();
          seen += 1;
        }
      }
    }
    expect(seen).toBe(640);
  });

  it('is also what the app shows under the answer', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    const shown = async (most: RunAgentAccess | null) => {
      const extras = most ? { ceiling: { claude: most } } : undefined;
      return readRunAccess(await t.start(thread.id, 'parallel', { selectedAgents: ['claude'], extras }).then(({ id }) => t.finish(id)));
    };
    const all = await shown(null);
    expect(all).toContain('Corner shop');
    expect(await shown(some(true, true, false))).toBe(all);
    expect(await shown(some(false, false, false))).toBeNull();
    expect(await shown(some(true, false, false))).not.toContain('Corner shop');
    expect(await shown(some(false, true, false))).toBe('Reads: Corner shop');
  });

  it('makes no copy of the folder when nobody may change files under the ceiling', async () => {
    const t = await bootEngine();
    const { repo, adapters, config } = t.server;
    const project = repo.createProject({ name: 'Corner shop', path: t.projectDir });
    repo.setProjectChanges(project.id, true);
    repo.setAccessLimit('claude', some(true, true, true));
    const thread = { webAccess: true, workspaceId: project.id, changeFiles: true };
    const changesUnder = (ceiling?: RunCeiling) =>
      snapshotRunAccess({ repo, adapters, config, thread, agents: ['claude'], ceiling }).changes;
    expect(changesUnder()).toBe(true);
    expect(changesUnder({ claude: some(true, true, true) })).toBe(true);
    expect(changesUnder({ claude: some(true, true, false) })).toBe(false);
    expect(changesUnder({})).toBe(false);
  });
});

describe('a ceiling in the engine', () => {
  const ONLY_WEB: RunCeiling = { claude: some(true, false, false), grok: some(true, false, false) };
  const WEB = { web: true, projectDir: null, changes: false };

  it('holds in the first run, a retry, a retry after a restart, for an added agent and in what is asked again', async () => {
    let t = await bootEngine();
    const root = `${t.root}-kept`;
    await t.close();
    fs.mkdirSync(root, { recursive: true });
    try {
      t = await bootEngine({ root });
      const thread = t.openThread();
      const run = await t.start(thread.id, 'parallel', { selectedAgents: ['claude', 'grok'], extras: { ceiling: ONLY_WEB } });
      await t.finish(run.id);
      expect(t.calls.map(({ req }) => req.access)).toEqual([WEB, WEB]);

      const answer = t.messages(run.id, 'reply').find(({ agentId }) => agentId === 'claude')!;
      const again = (await t.retry(answer.id)).message!;
      expect(t.calls.at(-1)!.req.access).toEqual(WEB);

      // An agent that the ceiling does not name gets nothing, although the conversation allows it.
      await t.server.engine.addMissingAgent(run.id, 'codex');
      await t.waitFor(() => !t.server.repo.getActiveRun(thread.id), 'the added answer');
      expect(t.calls.at(-1)).toMatchObject({ agent: 'codex' });
      expect(t.calls.at(-1)!.req.access).toBeUndefined();

      await t.close();
      t = await bootEngine({ root });
      await t.retry(again.id);
      expect(t.calls.at(-1)!.req.access).toEqual(WEB);

      const worked = await t.server.engine.promoteParallelToCouncil(run.id);
      expect((await t.finish(worked.id)).configSnapshot.extras).toEqual({ ceiling: ONLY_WEB });
      for (const { req } of t.of('critique')) expect(req.access ?? WEB).toEqual(WEB);
      expect(t.of('critique').length).toBeGreaterThan(0);
    } finally {
      await closeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds for an agent that steps in', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    const run = await t.start(thread.id, 'collaborate', {
      extras: { ceiling: { claude: some(true, true, false) } },
    });
    await t.finish(run.id);
    for (const { agent, req } of t.calls) {
      if (agent !== 'claude') expect(req.access, agent).toBeUndefined();
    }
    expect(t.of('plan', 'claude')[0]!.req.access).toEqual({ web: true, projectDir: t.projectDir, changes: false });
  });

  it('stops an answer when the web is switched off meanwhile', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    t.h.before = () => new Promise(() => {});
    const run = await t.start(thread.id, 'parallel', { selectedAgents: ['claude'], extras: { ceiling: ONLY_WEB } });
    await t.waitFor(() => t.calls[0], 'the call');
    // The folder was never his, so taking it away changes nothing for him.
    t.server.repo.setAccessLimit('claude', some(true, false, false));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(t.calls[0]!.req.signal.aborted).toBe(false);
    t.server.repo.setAccessLimit('claude', some(false, true, false));
    await t.finish(run.id);
    expect(t.messages(run.id, 'reply')[0]).toMatchObject({ status: 'error', errorCode: 'ACCESS_LOWERED' });
  });
});
