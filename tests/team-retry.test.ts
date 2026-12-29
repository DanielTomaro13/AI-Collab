import { afterEach, describe, expect, it } from 'vitest';
import type { MessageRecord, ProviderId } from '../src/shared/types.js';
import { MERGED, bootEngine, closeAll, fenced, review, teamPlan, type Call } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

/** Two prompts are the same when only the random marks around their blocks differ. */
const plain = (text: string) => text.replace(/[a-f0-9]{32}/g, 'NONCE');
const sameTurn = (a: Call, b: Call) => {
  expect(plain(b.prompt)).toBe(plain(a.prompt));
  expect(plain(b.system)).toBe(plain(a.system));
};

/** A team run with a revised part, a rejected patch, sources and a note from the user. */
async function richRun(t: Engine, thread = t.openThread()) {
  t.h.tools = ({ phase, agent }) =>
    phase === 'subtask' || phase === 'revision'
      ? [{ type: 'citation', citation: { url: `https://example.org/${phase}/${agent}` } }]
      : [];
  const script = t.h.script;
  t.h.script = (call) =>
    script(call) ??
    (call.phase === 'review' && call.agent === 'grok'
      ? review(
          {
            criticalGap: true,
            gaps: ['s2 forgets allergies'],
            patchedSections: [
              { section: 's2', patch: 'PATCH_FOOD add a nut-free table' },
              { section: 's1', patch: 'PATCH_BUDGET add a reserve' },
            ],
          },
          'REVIEW_PROSE mostly fine',
        )
      : undefined);
  const before = t.h.before;
  t.h.before = async (call) => {
    if (call.phase === 'plan') await t.server.engine.interject(call.req.runId, 'NOTE_FROM_USER cheap', 'steer');
    await before(call);
  };
  const run = await t.start(thread.id, 'collaborate');
  const done = await t.finish(run.id);
  t.h.before = before;
  return done;
}

const texts = (t: Engine, runId: string) => t.messages(runId).filter((m) => m.role === 'assistant');
const last = (t: Engine, runId: string, kind: MessageRecord['kind'], agent?: ProviderId) =>
  t.messages(runId, kind).filter((m) => !agent || m.agentId === agent).at(-1)!;
const completions = (t: Engine, runId: string) => t.events(runId, 'run.completed').map((e) => e.payload);

describe('retry of the final answer', () => {
  it('sends the very prompt again and finishes the run like a normal merge', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase }) => phase === 'converge';
    const thread = t.openThread();
    const run = await richRun(t, thread);
    expect(run.status).toBe('completed_degraded');
    const original = t.of('converge', 'claude')[0]!;
    for (const part of [
      'GOAL_TEXT',
      'CRITERION neighbours',
      'SUBTASK_claude',
      'REVISION_antigravity',
      'SUBTASK_grok',
      'PATCH_BUDGET',
      'REVIEW_PROSE',
      'NOTE_FROM_USER',
      'https://example.org/revision/antigravity',
    ]) {
      expect(original.prompt).toContain(part);
    }

    t.h.fail = () => false;
    const card = t.messages(run.id, 'team_converge').find((m) => m.agentId === 'claude')!;
    const { message, status } = await t.retry(card.id);
    expect(status).toBe(202);
    sameTurn(original, t.of('converge', 'claude').at(-1)!);

    expect(message).toMatchObject({ status: 'completed', kind: 'team_converge', content: 'MERGED ANSWER' });
    expect(JSON.parse(message!.parsedVerdictJson!)).toMatchObject({ consensus: 'unanimous' });
    expect(message!.citations.map((c) => c.url)).toEqual(
      expect.arrayContaining(['https://example.org/subtask/claude', 'https://example.org/revision/antigravity']),
    );
    const after = t.server.repo.getRun(run.id)!;
    expect(after).toMatchObject({
      status: 'completed',
      artifactMd: 'MERGED ANSWER',
      errorCode: null,
      errorMessage: null,
    });
    expect(t.server.repo.listRounds(run.id).at(-1)).toMatchObject({ roundKind: 'team_converge', status: 'completed' });
    expect(t.events(run.id, 'team.converged').at(-1)!.payload).toMatchObject({ messageId: message!.id });
    expect(completions(t, run.id).at(-1)).toMatchObject({
      status: 'completed',
      runId: run.id,
      run: { artifactMd: 'MERGED ANSWER', errorMessage: null },
    });
    // The newest finished card is the answer; the failed ones stay behind it.
    expect(last(t, run.id, 'team_converge').id).toBe(message!.id);

    // The next question builds on the new answer.
    await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['grok'] })).id);
    expect(t.of('direct', 'grok')[0]!.prompt).toContain('MERGED ANSWER');
  });

  it('still says that the run was degraded when a part was lost before', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'converge' || (phase === 'subtask' && agent === 'grok');
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    t.h.fail = () => false;
    await t.retry(last(t, run.id, 'team_converge', 'claude').id);
    expect(t.server.repo.getRun(run.id)).toMatchObject({ status: 'completed_degraded', artifactMd: 'MERGED ANSWER' });
  });

  it('leaves the run as it was when the retry fails too', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase }) => phase === 'converge';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const { message } = await t.retry(last(t, run.id, 'team_converge', 'claude').id);
    expect(message?.status).toBe('error');
    expect(t.server.repo.getRun(run.id)).toMatchObject({
      status: run.status,
      artifactMd: run.artifactMd,
      errorMessage: run.errorMessage,
    });
    expect(run.artifactMd).toContain('SUBTASK_claude');
  });

  it('can improve an answer that was fine, with the newest parts', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    t.h.script = ({ phase }) =>
      phase === 'subtask' ? 'BETTER_FOOD' : phase === 'converge' ? MERGED.replace('MERGED', 'SECOND') : undefined;
    await t.retry(last(t, run.id, 'subtask', 'antigravity').id);
    expect(t.server.repo.getRun(run.id)!.artifactMd).toBe('MERGED ANSWER');
    const notices = t.events(run.id, 'run.notice').map((e) => String(e.payload.message));
    expect(notices.at(-1)).toMatch(/final answer does not include this new version/i);

    await t.retry(last(t, run.id, 'team_converge').id);
    const merge = t.of('converge').at(-1)!;
    expect(merge.prompt).toContain('BETTER_FOOD');
    expect(merge.prompt).not.toContain('SUBTASK_antigravity');
    expect(t.server.repo.getRun(run.id)).toMatchObject({ status: 'completed', artifactMd: 'SECOND ANSWER' });
  });

  it('works after the server was restarted and in an older run', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase }) => phase === 'converge';
    const thread = t.openThread();
    const run = await richRun(t, thread);
    const original = t.of('converge', 'claude')[0]!;
    t.h.fail = () => false;
    t.h.tools = undefined;
    await t.finish((await t.start(thread.id, 'parallel', { content: 'LATER_QUESTION' })).id);
    await t.close();

    const next = await bootEngine({ root: t.root });
    await next.retry(next.messages(run.id, 'team_converge').find((m) => m.agentId === 'claude')!.id);
    const again = next.of('converge')[0]!;
    expect(again.prompt).not.toContain('LATER_QUESTION');
    sameTurn(original, again);
    expect(next.server.repo.getRun(run.id)).toMatchObject({ status: 'completed', artifactMd: 'MERGED ANSWER' });
  });

  it('can be stopped, and the run then keeps what it had', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    t.h.before = () => new Promise(() => {});
    const card = last(t, run.id, 'team_converge');
    const res = await t.api<{ message: MessageRecord }>(`/api/messages/${card.id}/retry`, 'POST', {});
    await t.waitFor(() => t.of('converge').length === 2, 'the retry');
    expect((await t.api(`/api/runs/${run.id}/stop`, 'POST', {})).status).toBe(200);
    expect(t.server.repo.getMessage(res.body.message.id)!.status).toBe('aborted');
    expect(t.server.repo.getRun(run.id)).toMatchObject({ status: 'completed', artifactMd: run.artifactMd });
    expect(t.of('converge')).toHaveLength(2);
    expect(completions(t, run.id).at(-1)).toMatchObject({ status: 'completed' });
  });

  it('can be stopped by its card as well', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    t.h.before = () => new Promise(() => {});
    const res = await t.api<{ message: MessageRecord }>(
      `/api/messages/${last(t, run.id, 'team_converge').id}/retry`,
      'POST',
      {},
    );
    const { id } = res.body.message;
    await t.waitFor(() => t.of('converge').length === 2, 'the retry');
    const cancelled = await t.api<{ cancelled: boolean }>(`/api/messages/${id}/cancel`, 'POST', {});
    expect(cancelled.body.cancelled).toBe(true);
    await t.waitFor(() => t.server.repo.getMessage(id)!.status === 'aborted', 'the card to stop');
    await t.waitFor(() => t.server.repo.getRun(run.id)!.status === 'completed', 'the run to settle');
  });
});

describe('when the lead cannot write the final answer', () => {
  it('another agent writes it from the same material', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'converge' && agent === 'claude';
    const run = await t.finish((await t.start(t.openThread().id, 'collaborate')).id);
    expect(run).toMatchObject({ status: 'completed_degraded', artifactMd: 'MERGED ANSWER' });
    const [lead, standIn] = t.of('converge');
    expect([lead!.agent, standIn!.agent]).toEqual(['claude', 'antigravity']);
    expect(plain(standIn!.prompt)).toBe(plain(lead!.prompt));
    const cards = t.messages(run.id, 'team_converge');
    expect(cards.map((m) => [m.agentId, m.status])).toEqual([
      ['claude', 'error'],
      ['antigravity', 'completed'],
    ]);
    const notice = t.events(run.id, 'run.degraded').at(-1)!.payload;
    expect(notice).toMatchObject({ reason: 'final_answer_fallback', failedAgent: 'claude', fallbackAgent: 'antigravity' });
    expect(notice.message).toBe('Claude could not write the final answer, so Antigravity writes it.');
  });

  it('asks the ones that still work and gives up only when nobody is left', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'converge' && agent !== 'grok';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.of('converge').map((c) => c.agent)).toEqual(['claude', 'antigravity', 'grok']);
    expect(run.artifactMd).toBe('MERGED ANSWER');

    t.h.fail = ({ phase }) => phase === 'converge';
    const none = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(none.status).toBe('completed_degraded');
    expect(none.artifactMd).toContain('SUBTASK_grok');
  });

  it('does the same for a retry, except when the user chose the API', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase }) => phase === 'converge';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const card = t.messages(run.id, 'team_converge').find((m) => m.agentId === 'claude')!;
    t.h.fail = ({ phase, agent }) => phase === 'converge' && agent === 'claude';
    await t.retry(card.id);
    await t.waitFor(() => t.server.repo.getRun(run.id)!.artifactMd === 'MERGED ANSWER', 'the stand-in');
    expect(last(t, run.id, 'team_converge')).toMatchObject({ status: 'completed', agentId: 'antigravity' });
    expect(t.server.repo.getRun(run.id)!.status).toBe('completed_degraded');

    const calls = t.of('converge').length;
    await t.retry(card.id, { forceApiFallback: true });
    expect(t.of('converge').slice(calls).every((c) => c.agent === 'claude')).toBe(true);
  });

  it('is not asked for after a stop', async () => {
    const t = await bootEngine();
    t.h.before = ({ phase, req }) =>
      phase === 'converge' ? t.server.engine.stopRun(req.runId).then(() => {}) : undefined;
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('aborted');
    expect(t.of('converge')).toHaveLength(1);
  });
});

describe('retry of the other team steps', () => {
  it('refuses the plan and says why', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const calls = t.calls.length;
    const res = await t.retry(last(t, run.id, 'team_plan').id);
    expect(res.status).toBe(409);
    expect(res.error).toMatch(/cannot be made again.*Send your message again/i);
    expect(t.calls).toHaveLength(calls);
    expect(t.server.repo.getRun(run.id)!.status).toBe('completed');
    expect(texts(t, run.id).every((m) => m.status === 'completed')).toBe(true);
  });

  it.each([
    ['subtask', 'antigravity'],
    ['revision', 'antigravity'],
    ['review', 'grok'],
    ['review', 'claude'],
  ] as const)('sends the prompt of a %s by %s again', async (phase, agent) => {
    const t = await bootEngine();
    const run = await richRun(t);
    const original = t.of(phase, agent)[0]!;
    const kind = { subtask: 'subtask', revision: 'team_revision', review: 'team_review' } as const;
    const { message } = await t.retry(last(t, run.id, kind[phase], agent).id);
    expect(message).toMatchObject({ status: 'completed', kind: kind[phase], agentId: agent });
    sameTurn(original, t.of(phase, agent).at(-1)!);
    expect(t.of(phase, agent)).toHaveLength(2);
    if (phase === 'review') expect(JSON.parse(message!.parsedVerdictJson!)).toHaveProperty('gaps');
    else {
      const item = t.server.repo.listWorkItemsByRun(run.id).find((w) => w.subtaskId === 's2')!;
      expect(item).toMatchObject({ status: 'completed', messageId: message!.id });
      expect(t.events(run.id, 'team.subtask.done').at(-1)!.payload).toMatchObject({
        messageId: message!.id,
        status: 'completed',
        agent,
      });
    }
  });

  it('keeps a finished part when its retry fails, and mends a failed one', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'grok';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const item = () => t.server.repo.listWorkItemsByRun(run.id).find((w) => w.subtaskId === 's3')!;
    const taken = item();
    expect(taken).toMatchObject({ status: 'completed' });
    expect(taken.owner).not.toBe('grok');

    const failedCard = t.messages(run.id, 'subtask').find((m) => m.agentId === 'grok')!;
    await t.retry(failedCard.id);
    expect(item()).toMatchObject({ status: 'completed', owner: taken.owner, messageId: taken.messageId });

    t.h.fail = () => false;
    const { message } = await t.retry(failedCard.id);
    expect(item()).toMatchObject({ status: 'completed', owner: 'grok', messageId: message!.id });
  });

  it('puts the answer of a run that went to one agent in place', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) =>
      phase === 'plan' ? fenced('', 'ai-collab-plan', teamPlan({ execution: 'solo', soloAgent: 'grok' })) : undefined;
    t.h.fail = ({ phase }) => phase === 'direct';
    t.h.before = async ({ phase, req }) => {
      if (phase === 'plan') await t.server.engine.interject(req.runId, 'NOTE_FROM_USER', 'steer');
    };
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('failed');
    t.h.fail = () => false;
    await t.retry(last(t, run.id, 'reply', 'grok').id);
    const [first, second] = t.of('direct', 'grok');
    expect(first!.prompt).toContain('NOTE_FROM_USER');
    sameTurn(first!, second!);
    expect(t.server.repo.getRun(run.id)).toMatchObject({
      status: 'completed',
      artifactMd: 'DIRECT_grok',
      errorMessage: null,
    });
  });

  it('refuses a step whose plan was not stored', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    t.server.repo.updateRunPlan(run.id, null);
    for (const kind of ['subtask', 'team_review', 'team_converge'] as const) {
      const res = await t.retry(last(t, run.id, kind).id);
      expect([res.status, res.error]).toEqual([409, expect.stringMatching(/plan of this run was not saved/)]);
    }
    expect(t.server.repo.getRun(run.id)!.status).toBe('completed');
  });
});

describe('retry in the other modes', () => {
  it('gives a relay step the work of the steps before it', async () => {
    const t = await bootEngine();
    const run = await t.start(t.openThread().id, 'relay', {
      // One agent has two steps, so its name alone does not say which one is meant.
      relayConfig: [
        { agentId: 'claude', role: 'Outline' },
        { agentId: 'grok', role: 'Critic' },
        { agentId: 'claude', role: 'Editor' },
      ],
      selectedAgents: ['claude', 'grok'],
    });
    await t.finish(run.id);
    const [outline, critic, editor] = t.of('relay');
    const cards = t.messages(run.id, 'relay_step');
    for (const [i, original] of [outline, critic, editor].entries()) {
      await t.retry(cards[i]!.id);
      sameTurn(original!, t.of('relay').at(-1)!);
    }
    expect(last(t, run.id, 'relay_step').citations.map((c) => c.url).sort()).toEqual([
      'https://example.com/claude',
      'https://example.com/grok',
    ]);
  });

  it('keeps the verdict and the sources of a repeated critique and moderator answer', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.openThread().id, 'council')).id);
    const critique = await t.retry(last(t, run.id, 'critique', 'grok').id);
    expect(JSON.parse(critique.message!.parsedVerdictJson!)).toMatchObject({ stance: 'kept' });
    expect(t.of('critique', 'grok').at(-1)!.prompt).toContain('https://example.com/claude');
    const synthesis = await t.retry(last(t, run.id, 'synthesis').id);
    expect(JSON.parse(synthesis.message!.parsedVerdictJson!)).toMatchObject({ consensus: 'majority' });
    expect(synthesis.message!.citations.map((c) => c.url).sort()).toEqual([
      'https://example.com/claude',
      'https://example.com/grok',
    ]);
  });

  it.each([true, false])('asks a moderator the same again, also after one more round (hidden names: %s)', async (anonymizePeers) => {
    const t = await bootEngine();
    let n = 0;
    t.h.script = ({ phase }) => (phase === 'synthesis' ? `SYNTHESIS_${(n += 1)}` : undefined);
    const run = await t.start(t.openThread().id, 'council', { councilConfig: { anonymizePeers } });
    await t.finish(run.id);
    await t.server.engine.runAnotherRound(run.id);
    await t.finish(run.id);
    const asked = t.of('synthesis');
    const cards = t.messages(run.id, 'synthesis');
    expect(asked).toHaveLength(2);
    expect(asked[0]!.prompt.includes('labels="')).toBe(anonymizePeers);
    expect(asked[1]!.prompt).toContain('SYNTHESIS_1');

    // The later one first, because it answers what the first one said.
    for (const i of [1, 0]) {
      expect((await t.retry(cards[i]!.id)).message?.status).toBe('completed');
      sameTurn(asked[i]!, t.of('synthesis').at(-1)!);
    }
  });

  it.each([
    ['interrupted', 'completed'],
    ['aborted', 'completed'],
    ['failed', 'completed_degraded'],
  ] as const)('a moderator answer ends a run that was %s', async (before, after) => {
    const t = await bootEngine();
    const { id } = await t.finish((await t.start(t.openThread().id, 'council')).id);
    t.server.repo.updateRunStatus(id, before, { errorMessage: 'cut off' });
    await t.retry(last(t, id, 'critique', 'grok').id);
    expect(t.server.repo.getRun(id)!.status).toBe(before);
    await t.retry(last(t, id, 'synthesis').id);
    expect(t.server.repo.getRun(id)).toMatchObject({ status: after, errorMessage: null });
    expect(completions(t, id).at(-1)).toMatchObject({ status: after, consensus: 'majority' });
  });

  it('the answer of the only agent ends a run that a restart cut off', async () => {
    const t = await bootEngine();
    const { id } = await t.finish((await t.start(t.openThread().id, 'parallel', { selectedAgents: ['claude'] })).id);
    t.server.repo.updateRunStatus(id, 'interrupted', { errorMessage: 'cut off' });
    await t.retry(last(t, id, 'reply').id);
    expect(t.server.repo.getRun(id)).toMatchObject({ status: 'completed', errorMessage: null });
  });
});
