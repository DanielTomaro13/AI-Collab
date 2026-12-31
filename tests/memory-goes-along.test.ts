import { afterEach, describe, expect, it } from 'vitest';
import { SavedTeamStore } from '../src/server/db/saved-teams.js';
import { instructionsFor, whatIsKnown } from '../src/server/memory/goes-along.js';
import { notesOf } from '../src/server/orchestrator/context-budget.js';
import { TeamSettingsSchema } from '../src/shared/saved-teams.js';
import type { ThreadRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

afterEach(closeAll);

type App = Awaited<ReturnType<typeof bootEngine>>;

/** A conversation in which everything that can go along is chosen. */
function thread(t: App, input: Parameters<App['thread']>[0] = {}): ThreadRecord {
  const { repo } = t.server;
  repo.createProfile({ kind: 'user_default', name: 'About you', contentMd: 'OWNER_WORDS' });
  const project = repo.createProfile({ kind: 'project', name: 'Corner shop', contentMd: 'PROJECT_WORDS' });
  const { id } = t.thread({ profileId: project.id, ...input });
  repo.updateBrief(id, 'BRIEF_WORDS');
  const teams = new SavedTeamStore(repo.db);
  const team = teams.save('team-0001', TeamSettingsSchema.parse({
    name: 'Newsletter', mode: 'parallel', agents: ['claude', 'grok'], jobs: { claude: 'JOB_CHECK every number' },
  }));
  teams.choose(id, team);
  return repo.getThread(id)!;
}

const known = (t: App, threadId: string) =>
  notesOf(whatIsKnown(t.server.repo, t.server.repo.getThread(threadId)!)).map(({ what, text, fence }) => ({ what, block: fence(text) }));

describe('the texts that go along with a question', () => {
  it('are word for word those of the prompt', async () => {
    const t = await bootEngine();
    const { id } = thread(t);
    const texts = [{ kind: 'role' as const, id: 'r', name: 'Editor', short: 'Edits.', text: 'ROLE_WORDS' }];
    const run = await t.start(id, 'parallel', { selectedAgents: ['claude'], extras: { texts } });
    await t.finish(run.id);
    const [call] = t.of('direct', 'claude');

    const before = instructionsFor(t.server.repo, {
      runId: run.id, agentId: 'claude', message: { kind: 'reply' }, systemPrompt: '',
    });
    expect(before).toMatch(/JOB_CHECK every number[\s\S]*ROLE_WORDS/);
    expect(call!.system).toContain(before);

    const notes = known(t, id);
    expect(notes.map(({ what }) => what)).toEqual(['user', 'project', 'brief']);
    for (const { block } of notes) expect(call!.prompt).toContain(block);
    expect(notes.map(({ block }) => block).join('')).toMatch(/OWNER_WORDS[\s\S]*PROJECT_WORDS[\s\S]*BRIEF_WORDS/);
  });

  it('are without the words about the owner when the conversation goes on without them', async () => {
    const t = await bootEngine();
    const { id } = thread(t, { useUserProfile: false });
    await t.finish((await t.start(id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(known(t, id).map(({ what }) => what)).toEqual(['project', 'brief']);
    const [call] = t.of('direct', 'claude');
    expect(call!.prompt).toContain('PROJECT_WORDS');
    expect(call!.prompt).not.toContain('OWNER_WORDS');
  });
});
