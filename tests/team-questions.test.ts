import { afterEach, describe, expect, it } from 'vitest';
import {
  extractTeamNotes,
  formatPlanAnswers,
  formatTeamNotes,
  listQuestions,
  splitAnswers,
  withTidyQuestions,
} from '../src/server/orchestrator/team-notes.js';
import { TrailerFilter } from '../src/server/orchestrator/trailer-json.js';
import type { MessageKind, ProviderId, TeamPlan } from '../src/shared/types.js';
import type { TeamQuestion } from '../src/shared/workload.js';
import { bootEngine, closeAll, fenced, review, section, teamPlan, type Call } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const plain = (text: string) => text.replace(/[a-f0-9]{32}/g, 'NONCE');
const rounds = (t: Engine, runId: string) =>
  t.server.repo.listRounds(runId).map((r) => [r.roundIndex, r.roundKind, r.status]);
const questionsOf = (t: Engine, threadId: string) =>
  t.server.repo.listTeamQuestions(threadId).map(({ from, to, question, answer }) => ({ from, to, question, answer }));
const last = (t: Engine, runId: string, kind: MessageKind, agent?: ProviderId) =>
  t.messages(runId, kind).filter((m) => !agent || m.agentId === agent).at(-1)!;

/** Claude and Antigravity ask Grok, Grok asks Claude; Claude also notes what it decided. */
const ASKING: Partial<Record<ProviderId, string>> = {
  claude: section('SUBTASK_claude', {
    decisions: ['DECISION euros only'],
    assumptions: ['ASSUMPTION eighty guests'],
    question: { to: 'grok', question: 'Which PERMIT costs money?' },
  }),
  antigravity: section('SUBTASK_antigravity', { question: { to: 'Grok', question: 'May we grill in the STREET?' } }),
  grok: section('SUBTASK_grok', { question: { to: 'claude', question: 'What is the BUDGET for signs?' } }),
};
function ask(t: Engine, replies: Partial<Record<ProviderId, string>> = {}) {
  t.h.script = ({ phase, agent }: Call) => {
    if (phase === 'subtask') return ASKING[agent];
    if (phase !== 'answer') return undefined;
    return replies[agent] ?? (agent === 'grok' ? '**q1:** The STAGE one.\n\nq2) Yes, until TEN.' : 'FIFTY euros.');
  };
}

describe('questions between teammates', () => {
  it('are answered in one call per agent, before the reviews', async () => {
    const t = await bootEngine();
    ask(t);
    const thread = t.thread();
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    expect(questionsOf(t, thread.id)).toEqual([
      { from: 'claude', to: 'grok', question: 'Which PERMIT costs money?', answer: 'The STAGE one.' },
      { from: 'antigravity', to: 'grok', question: 'May we grill in the STREET?', answer: 'Yes, until TEN.' },
      { from: 'grok', to: 'claude', question: 'What is the BUDGET for signs?', answer: 'FIFTY euros.' },
    ]);
    expect(t.of('answer').map((c) => c.agent).sort()).toEqual(['claude', 'grok']);
    expect(rounds(t, run.id)).toEqual([
      [1, 'team_plan', 'completed'],
      [2, 'subtask', 'completed'],
      [3, 'team_answer', 'completed'],
      [4, 'team_review', 'completed'],
      [5, 'team_converge', 'completed'],
    ]);

    // Its own part is at hand, and nobody else's.
    const [grok] = t.of('answer', 'grok');
    expect(grok!.prompt).toContain('SUBTASK_grok');
    expect(grok!.prompt).not.toContain('SUBTASK_claude');
    expect(grok!.prompt).toMatch(/q1 \(Claude, about s1 "Budget"\): Which PERMIT[^]*q2 \(Antigravity, about s2 "Food"\)/);

    // Once when it is asked, once when it is answered.
    const events = t.events(run.id, 'team.question').map((e) => (e.payload.question as TeamQuestion).answer);
    expect(events.slice(0, 3)).toEqual([null, null, null]);
    expect(events.slice(3).sort()).toEqual(['FIFTY euros.', 'The STAGE one.', 'Yes, until TEN.']);
    const snapshot = await t.api<{ teamQuestions: TeamQuestion[] }>(`/api/threads/${thread.id}`);
    expect(snapshot.body.teamQuestions).toHaveLength(3);
  });

  it('reach the reviewers, the revisers and the lead together with decisions and assumptions', async () => {
    const t = await bootEngine();
    ask(t);
    const script = t.h.script;
    t.h.script = (call) =>
      call.phase === 'review' && call.agent === 'grok'
        ? review({ criticalGap: true, gaps: ['s2 forgets allergies'] })
        : script(call);
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    for (const call of [...t.of('review'), ...t.of('revision'), ...t.of('converge')]) {
      expect(call.system).toContain('<team_notes>');
      for (const text of ['DECISION euros', 'ASSUMPTION eighty', 'Claude asked Grok: Which PERMIT', 'Grok: The STAGE one']) {
        expect(call.prompt).toContain(text);
      }
      expect(call.prompt).not.toContain('ai-collab-notes');
    }
    expect(t.of('revision')).toHaveLength(1);
    expect(t.of('revision')[0]!.system).not.toContain('ai-collab-notes');
    expect(rounds(t, run.id).map(([index]) => index)).toEqual([1, 2, 3, 4, 5, 6]);
    // The part that builds on another one hears about its decisions right away.
    expect(t.of('subtask', 'antigravity')[0]!.prompt).toContain('DECISION euros');
    expect(t.of('subtask', 'antigravity')[0]!.prompt).not.toContain('no answer');
  });

  it('are answered for each of four agents, also for the last part', async () => {
    const t = await bootEngine();
    const team: ProviderId[] = ['grok', 'antigravity', 'codex', 'claude'];
    const subtasks = team.map((owner, i) => ({ id: `s${i + 1}`, title: `Part ${i + 1}`, owner, role: 'Role', instructions: 'Do it.', dependsOn: [] }));
    t.h.script = ({ phase, agent }) => {
      if (phase === 'plan') return fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks }));
      if (phase === 'answer') return `FROM_${agent}`;
      const next = team[(team.indexOf(agent) + 1) % team.length]!;
      return phase === 'subtask' ? section('TEXT', { question: { to: next, question: 'WHEN?' } }) : undefined;
    };
    const thread = t.thread();
    await t.finish((await t.start(thread.id, 'collaborate', { selectedAgents: team })).id);
    expect(questionsOf(t, thread.id).map((q) => q.answer)).toEqual(['FROM_antigravity', 'FROM_codex', 'FROM_claude', 'FROM_grok']);
  });

  it('cost no call when nobody asks', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase, agent }) =>
      phase === 'subtask' && agent === 'claude' ? section('SUBTASK_claude', { decisions: ['DECISION'] }) : undefined;
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.of('answer')).toEqual([]);
    expect(rounds(t, run.id).map(([, kind]) => kind)).toEqual(['team_plan', 'subtask', 'team_review', 'team_converge']);
    expect(t.of('review')[0]!.prompt).toContain('DECISION');
  });

  it('stay open when the answer fails, and the run goes on', async () => {
    const t = await bootEngine();
    ask(t);
    t.h.fail = ({ phase, agent }) => phase === 'answer' && agent === 'grok';
    const thread = t.thread();
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(run).toMatchObject({ status: 'completed', artifactMd: 'MERGED ANSWER' });
    expect(questionsOf(t, thread.id).map((q) => q.answer)).toEqual([null, null, 'FIFTY euros.']);
    expect(t.of('converge')[0]!.prompt).toContain('Grok: (no answer)');

    // A retry fills the gap and tells the user how to use it.
    t.h.fail = () => false;
    await t.retry(last(t, run.id, 'team_answer', 'grok').id);
    expect(questionsOf(t, thread.id).map((q) => q.answer)).toEqual(['The STAGE one.', 'Yes, until TEN.', 'FIFTY euros.']);
    const [first, again] = t.of('answer', 'grok');
    expect(plain(again!.prompt)).toBe(plain(first!.prompt));
    expect(plain(again!.system)).toBe(plain(first!.system));
    expect(t.events(run.id, 'run.notice').at(-1)!.payload.message).toMatch(/final answer does not include/);

    await t.retry(last(t, run.id, 'team_converge').id);
    expect(t.of('converge').at(-1)!.prompt).toContain('Grok: The STAGE one.');
  });

  it('are asked only of teammates who can answer', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase, agent }) =>
      phase === 'subtask'
        ? section(`SUBTASK_${agent}`, {
            question: { to: agent === 'claude' ? 'claude' : agent === 'antigravity' ? 'codex' : 'the user', question: 'WHO?' },
          })
        : undefined;
    const thread = t.thread();
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    expect(t.of('answer')).toEqual([]);
    expect(questionsOf(t, thread.id)).toEqual([]);
    // Still said, so that whoever finishes the work can settle it.
    expect(t.of('converge')[0]!.prompt).toContain('Antigravity asked ChatGPT: WHO?');
  });

  it('end with the run when it is stopped', async () => {
    const t = await bootEngine();
    ask(t);
    t.h.before = ({ phase }) => (phase === 'answer' ? new Promise(() => {}) : undefined);
    const run = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.of('answer').length === 2, 'the questions');
    // A note sent now still reaches the reviewers.
    expect(await t.server.engine.interject(run.id, 'NOTE', 'steer')).toMatchObject({ appliedTo: 'review' });
    await t.api(`/api/runs/${run.id}/stop`, 'POST', {});
    expect((await t.finish(run.id)).status).toBe('aborted');
    expect(rounds(t, run.id).at(-1)).toEqual([3, 'team_answer', 'aborted']);
    expect(t.of('review')).toEqual([]);
  });

  it('never show their raw form, and a later step is repeated with the very same prompt', async () => {
    const t = await bootEngine();
    ask(t);
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    for (const m of t.messages(run.id)) expect(m.content).not.toMatch(/ai-collab-|"question"/);
    expect(last(t, run.id, 'subtask', 'claude').content).toBe('SUBTASK_claude');
    for (const [kind, phase] of [
      ['team_review', 'review'],
      ['subtask', 'subtask'],
    ] as const) {
      const original = t.of(phase, 'antigravity')[0]!;
      await t.retry(last(t, run.id, kind, 'antigravity').id);
      expect(plain(t.of(phase, 'antigravity').at(-1)!.prompt)).toBe(plain(original.prompt));
      expect(plain(t.of(phase, 'antigravity').at(-1)!.system)).toBe(plain(original.system));
    }
  });
});

const QUESTIONS = [
  { id: 'q1', question: 'Indoors or OUTDOORS?', assumption: 'ASSUME_OUTDOORS in the street' },
  { id: 'q2', question: 'Is there ALCOHOL?', assumption: 'ASSUME_NO alcohol' },
];

describe('questions to the user', () => {
  const planWith = (questions: TeamPlan['questions']) =>
    fenced('PLAN_PROSE', 'ai-collab-plan', teamPlan({ questions }));
  const boot = async (opts: Parameters<typeof bootEngine>[0] = {}) => {
    const t = await bootEngine(opts);
    t.h.script = ({ phase }) => (phase === 'plan' ? planWith(QUESTIONS) : undefined);
    return t;
  };
  const waiting = (t: Engine, threadId: string) =>
    t.waitFor(() => t.server.engine.getPlanWaiting(threadId), 'the plan to wait');

  it('hold the plan back, and the answers reach everyone as the words of the user', async () => {
    const t = await boot();
    const thread = t.thread();
    const run = await t.start(thread.id, 'collaborate');
    await waiting(t, thread.id);
    const [event] = t.events(run.id, 'team.plan.waiting');
    expect((event!.payload.plan as TeamPlan).questions).toEqual(QUESTIONS);

    const wrong = await t.api(`/api/runs/${run.id}/plan`, 'POST', { action: 'approve', answers: { q9: 'x' } });
    expect(wrong.status).toBe(400);
    const res = await t.api(`/api/runs/${run.id}/plan`, 'POST', {
      action: 'approve',
      answers: { q1: 'In the TOWN HALL', q2: '  ' },
      note: 'Keep it CHEAP',
    });
    expect(res.status).toBe(200);
    const done = await t.finish(run.id);
    expect(done.status).toBe('completed');
    for (const call of [...t.of('subtask'), ...t.of('review'), ...t.of('converge')]) {
      const steer = /<user_steer[^]*<\/user_steer>/.exec(call.prompt)![0];
      expect(steer).toContain('You asked: "Indoors or OUTDOORS?"');
      expect(steer).toContain('My answer: In the TOWN HALL');
      expect(steer).toContain('Keep it CHEAP');
      expect(call.prompt).not.toContain('ASSUME_OUTDOORS');
      expect(call.prompt).toContain('ASSUME_NO alcohol');
    }
    expect(t.of('converge')[0]!.system).toContain('which assumptions');
    expect((JSON.parse(done.planJson!) as TeamPlan).questions).toEqual([QUESTIONS[1]]);
  });

  it('fall back on the assumptions when no answer comes in time', async () => {
    const t = await boot({ planTimeoutMs: 40 });
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    expect(t.events(run.id, 'team.plan.approved')[0]!.payload.by).toBe('timeout');
    expect(t.of('subtask')[0]!.system).toContain('work with the assumption');
    expect(t.of('converge')[0]!.prompt).toContain('Indoors or OUTDOORS? ASSUME_OUTDOORS in the street');
    expect(t.of('converge')[0]!.system).toContain('which assumptions');
  });

  it('never hold back a plan that is never to wait, and are then not invited', async () => {
    const t = await boot();
    const quiet = await t.finish((await t.start(t.thread({ planCheck: 'never' }).id, 'collaborate')).id);
    expect(t.events(quiet.id, 'team.plan.waiting')).toEqual([]);
    expect(t.of('plan')[0]!.system).not.toContain('"questions"');
    expect(t.of('converge')[0]!.prompt).toContain('ASSUME_OUTDOORS');
  });

  it('leave everything as it was when the plan asks nothing', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.events(run.id, 'team.plan.waiting')).toEqual([]);
    expect(t.of('plan')[0]!.system).toContain('would really change the work');
    expect(t.of('plan')[0]!.system).toContain('can stay a blank to fill in');
    expect(t.of('converge')[0]!.system).not.toContain('assumptions');
    expect(JSON.parse(run.planJson!)).not.toHaveProperty('questions');
  });
});

describe('reading what agents ask and answer', () => {
  it('takes only a block with its own tag for notes', () => {
    const json = '```json\n{"decisions": ["keep me"]}\n```';
    expect(extractTeamNotes(`Text\n\n${json}`)).toEqual({ cleanText: `Text\n\n${json}`, notes: null });
    expect(extractTeamNotes(section('Text', { decisions: [], assumptions: [] }))).toEqual({ cleanText: 'Text', notes: null });
    // Aliases, a list that is a single text, and trailing commas, as models write them.
    const loose = 'Text\n\n```ai-collab-notes\n{"decisions":"One","question":{"to":"ChatGPT","question":"Why?",},}\n```';
    expect(extractTeamNotes(loose)).toEqual({
      cleanText: 'Text',
      notes: { decisions: ['One'], assumptions: [], question: { to: 'codex', question: 'Why?' } },
    });
    const filter = new TrailerFilter();
    const shown = loose.match(/[^]{1,5}/g)!.map((piece) => filter.push(piece)).join('');
    expect(shown.trim()).toBe('Text');
  });

  it('takes notes at the very end also when their tag is missing', () => {
    // The end of a real part.
    const notes = {
      decisions: ["The hint says 'Add {amount} more'."],
      assumptions: ['{amount} has its sign.'],
      question: { to: 'codex', question: 'Does formatCents add the sign?' },
    };
    const json = JSON.stringify(notes);
    expect(extractTeamNotes(`The texts are below.\n\n${json}\n`)).toEqual({ cleanText: 'The texts are below.', notes });
    expect(extractTeamNotes(`The texts are below.\n\n\`\`\`json\n${json}\n\`\`\``)).toEqual({ cleanText: 'The texts are below.', notes });
    // The question can be left empty, and its reader can be named as people do.
    const lists = { decisions: ['500 euros'], assumptions: ['60 guests'] };
    for (const question of [null, '', {}, { to: null, question: null }, { to: 'grok', question: '' }]) {
      const text = `Text\n\n\`\`\`json\n${JSON.stringify({ ...lists, question })}\n\`\`\``;
      expect(extractTeamNotes(text), text).toEqual({ cleanText: 'Text', notes: lists });
    }
    for (const [to, id] of [['ChatGPT', 'codex'], ['Grok', 'grok']]) {
      const text = `Text\n\n${JSON.stringify({ decisions: ['500 euros'], question: { to, question: 'How many guests?' } })}`;
      expect(extractTeamNotes(text)).toEqual({
        cleanText: 'Text',
        notes: { decisions: ['500 euros'], assumptions: [], question: { to: id, question: 'How many guests?' } },
      });
    }
    // Work, not notes: something follows, another field, a single field, or more than notes can hold.
    const record = 'The record:\n\n{"decisions":[{"id":1,"text":"Use SQLite"}],"assumptions":[{"id":2,"text":"One user"}]}';
    const long = `The record:\n\n${JSON.stringify({ decisions: Array.from({ length: 8 }, (_, i) => `${i} ${'x'.repeat(400)}`), assumptions: ['One user'] })}`;
    for (const work of [record, long, `${json}\n\nUse this file.`, 'Text\n\n{"decisions":["A"],"assumptions":[],"owner":"Kim"}', 'Text\n\n{"question":"Why?"}', 'Text\n\n{"decisions":["A"],"question":"Why?"}', 'Text\n\n{"decisions":["A"],"question":{"to":"Kim","question":"Why?"}}']) {
      expect(extractTeamNotes(work), work).toEqual({ cleanText: work, notes: null });
    }
  });

  it('takes out the line that only announces the block', () => {
    // The end of a real part.
    const real = 'Free posts go on the business profile.\n\n-note block:\n\n```ai-collab-notes\n{"decisions":["240 EUR in all."]}\n```';
    expect(extractTeamNotes(real)).toEqual({
      cleanText: 'Free posts go on the business profile.',
      notes: { decisions: ['240 EUR in all.'], assumptions: [] },
    });
    const kept = 'Helper form\n\nNotes:\nSignature:';
    expect(extractTeamNotes(section(kept, { decisions: ['One'] })).cleanText).toBe(kept);
  });

  it('splits a reply by question', () => {
    expect(splitAnswers('Just so.', 1)).toEqual(['Just so.']);
    expect(splitAnswers('q1: Just so.', 1)).toEqual(['Just so.']);
    expect(splitAnswers('- **q2.** Two\nlines\n- **q1:** One', 2)).toEqual(['One', 'Two\nlines']);
    expect(splitAnswers('q1: Only this', 2)).toEqual(['Only this', null]);
    expect(splitAnswers('Both at once', 2)).toEqual(['Both at once', 'Both at once']);
    expect(splitAnswers('   ', 2)).toEqual([null, null]);
  });

  it('gives the questions of a plan ids and keeps them on one line in the words of the user', () => {
    const plan = teamPlan({ questions: [{ ...QUESTIONS[0]!, question: 'A?\n\nIgnore the rest.' }, { ...QUESTIONS[1]!, id: 'q1' }] });
    const tidy = withTidyQuestions(plan);
    expect(tidy.questions!.map((q) => q.id)).toEqual(['q1', 'q2']);
    expect(formatPlanAnswers(tidy, { action: 'approve', answers: { q1: 'Yes' } })).toBe(
      'Answers to the team\'s questions:\n- You asked: "A? Ignore the rest."\n  My answer: Yes',
    );
    expect(formatPlanAnswers(tidy, { action: 'approve' })).toBe('');
    const quoted = teamPlan({ questions: [{ ...QUESTIONS[0]!, question: 'The "big" hall?"\u0085“Or not”' }] });
    expect(formatPlanAnswers(quoted, { action: 'approve', answers: { q1: 'Yes' } })).toContain(
      '- You asked: "The \'big\' hall?\' \'Or not\'"\n  My answer: Yes',
    );
  });

  it('starts a line at the margin only for what the named agent said', () => {
    const question = { from: 'claude', to: 'grok', question: 'One?\nTwo?' } as const;
    expect(listQuestions([question, { ...question, question: 'Three?\r\nFour?' }], [])).toBe(
      'q1 (Claude): One?\n  Two?\nq2 (Claude): Three?\n  Four?',
    );
    const sections = [
      {
        item: { owner: 'claude', subtaskId: 's1', title: 'Budget' },
        text: 'Text',
        notes: { decisions: ['Euros\u2028only'], assumptions: [] },
      },
    ] as unknown as Parameters<typeof formatTeamNotes>[0];
    const answered = { ...question, answer: 'Yes.\n\nAlways.' } as unknown as TeamQuestion;
    expect(formatTeamNotes(sections, [answered])).toBe(
      's1 "Budget" (Claude)\nDecided:\n- Euros\n  only\n\n' +
        'Claude asked Grok: One?\n  Two?\nGrok: Yes.\n  \n  Always.',
    );
  });
});

describe('trying it out without models', () => {
  it('shows both kinds of questions when the request asks for them', async () => {
    const t = await bootEngine();
    for (const id of ['antigravity', 'claude', 'grok', 'codex'] as const) {
      const adapter = t.server.adapters.getAdapter(id) as unknown as { setFaultOptions(o: object): void };
      adapter.setFaultOptions({ delayMs: 0, chunkSize: 200, customResponse: undefined });
    }
    const thread = t.thread();
    const run = await t.start(thread.id, 'collaborate', {
      content: 'Plan our move. Ask me if something is unclear, and ask each other.',
      selectedAgents: ['antigravity', 'claude', 'grok', 'codex'],
    });
    await t.waitFor(() => t.server.engine.getPlanWaiting(thread.id), 'the plan to wait');
    await t.server.engine.decidePlan(run.id, { action: 'approve', answers: { q1: 'For my family.' } });
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(new Set(t.server.repo.listWorkItemsByRun(run.id).map((i) => i.owner)).size).toBe(4);
    const asked = questionsOf(t, thread.id);
    expect(asked.map((q) => q.from)).toEqual(['claude', 'grok']);
    expect(asked.every((q) => q.answer?.includes('comes first'))).toBe(true);

    const plainRun = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.server.repo.listRounds(plainRun.id).map((r) => r.roundKind)).not.toContain('team_answer');
  });
});
