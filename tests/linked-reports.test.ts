import { afterEach, describe, expect, it } from 'vitest';
import type { UsageOverview } from '../src/shared/usage.js';
import type { WorkShare, WorkloadOverview } from '../src/shared/workload.js';
import type { LinkedWork } from '../src/server/workload.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, removeLinked } from './linked-harness.js';

/** What the app says afterwards about linked AIs: what they cost, who did what, and a conversation as a text. */

afterEach(closeAll);

const [STUDY_ID, GARAGE_ID, CLOUD_ID] = [STUDY.id!, GARAGE.id!, CLOUD.id!];

describe('what was used', () => {
  it('adds up what a company cost, also for an answer that was stopped', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD] });
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY_ID, CLOUD_ID] });
    await t.finish(run.id);
    const { db } = t.server.repo;
    db.run('UPDATE messages SET estimated_cost_usd = 0.02 WHERE run_id = ? AND agent_id = ?', run.id, CLOUD_ID);
    const stopped = t.server.repo.createMessage({ threadId: run.threadId, runId: run.id, role: 'assistant', kind: 'reply', agentId: CLOUD_ID, status: 'interrupted', content: 'Half' });
    db.run('UPDATE messages SET estimated_cost_usd = 0.01 WHERE id = ?', stopped.id);
    const { linked } = (await t.api<UsageOverview>('/api/usage')).body;
    expect(linked).toEqual([
      expect.objectContaining({ provider: STUDY_ID, windows: [], canRefresh: false, note: 'Study has no limits to show.' }),
      expect.objectContaining({ provider: CLOUD_ID, windows: [], canRefresh: false, note: 'Cloud Example has no limits to show.' }),
    ]);
    expect(linked![0]!.last7Days).toMatchObject({ messages: 1, costUsd: 0 });
    expect(linked![1]!.last7Days.messages).toBe(1);
    expect(linked![1]!.last7Days.costUsd).toBeCloseTo(0.03);
  });
});

describe('who does what', () => {
  it('keeps how much a linked AI should do, apart from the list that older apps know', async () => {
    const t = await bootEngine({ linked: [STUDY, GARAGE] });
    const saved = await t.api<{ shares: Record<string, WorkShare> }>(`/api/workload/share/${STUDY_ID}`, 'PUT', { share: 'more' });
    expect(saved.body.shares).toEqual({ antigravity: 'normal', claude: 'normal', grok: 'normal', codex: 'normal', [STUDY_ID]: 'more' });
    const { linked, shares } = (await t.api<WorkloadOverview>('/api/workload?days=7')).body;
    expect((linked as LinkedWork[]).map(({ agentId, share }) => [agentId, share])).toEqual([[STUDY_ID, 'more'], [GARAGE_ID, 'normal']]);
    expect(Object.keys(shares)).toEqual(['antigravity', 'claude', 'grok', 'codex']);
  });

  it('keeps the work of one that was removed, with its name', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY_ID, 'claude'] });
    await t.finish(run.id);
    removeLinked(t.server.repo.db, STUDY_ID);
    const { linked } = (await t.api<WorkloadOverview>('/api/workload?days=7')).body;
    expect(linked).toEqual([expect.objectContaining({ agentId: STUDY_ID, steps: 1 })]);
  });
});

describe('a conversation as a text file', () => {
  it.each(['parallel', 'council', 'relay', 'collaborate'] as const)('names linked AIs in %s, also after they were removed', async (mode) => {
    const t = await bootEngine({ linked: [STUDY, CLOUD] });
    const run = await t.start(t.thread().id, mode, { selectedAgents: ['claude', STUDY_ID, CLOUD_ID] });
    await t.finish(run.id);
    t.server.repo.createTeamQuestion({ runId: run.id, from: STUDY_ID, to: 'claude', question: 'Who pays?' });
    removeLinked(t.server.repo.db, STUDY_ID);
    const text = await (await fetch(`${t.server.baseUrl}/api/threads/${run.threadId}/export`)).text();
    expect(text).toMatch(/^\*.+: Claude, Study and Cloud Example\*$/m);
    expect(text).toMatch(/^#{3,4} .+ · Study · \d\d:\d\d$/m);
    if (mode === 'collaborate') expect(text).toContain('**Study asked Claude:** Who pays?');
    for (const internal of ['own:', 'study00001', 'api.example.com', '127.0.0.1']) expect(text, internal).not.toContain(internal);
  });
});
