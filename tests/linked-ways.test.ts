import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokensOf } from '../src/server/linked/fit.js';
import { titleFromQuestion } from '../src/server/orchestrator/thread-titles.js';
import { readRunLinked } from '../src/shared/linked.js';
import type { ProviderId, RunMode, RunRecord } from '../src/shared/types.js';
import { ask, bootChanges, change } from './changes-engine.js';
import { bootEngine, closeAll, fenced, section, teamPlan, type Call } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, type LinkedInput } from './linked-harness.js';
import { bootWorkflows, planOf as planOfSteps, WRITE } from './workflow-harness.js';

/** All ways of working when some or all of the agents are linked AIs. */

afterEach(closeAll);

const LEADER: LinkedInput = { ...STUDY, settings: { ...STUDY.settings, mayLead: true } };
const SHED: LinkedInput = { ...STUDY, id: 'own:shed000001', name: 'Shed', settings: { ...STUDY.settings, context: 8_192 } };
const TINY: LinkedInput = { ...STUDY, id: 'own:tiny000001', name: 'Tiny', settings: { ...STUDY.settings, context: 4_096 } };
const [study, shed, garage, cloud] = [STUDY.id!, SHED.id!, GARAGE.id!, CLOUD.id!];

type Engine = Awaited<ReturnType<typeof bootEngine>>;

async function work(t: Engine, mode: RunMode, agents: ProviderId[], input: Parameters<Engine['start']>[2] = {}): Promise<RunRecord> {
  const thread = t.thread({ planCheck: 'never' });
  const run = await t.start(thread.id, mode, { selectedAgents: agents, ...input });
  return t.finish(run.id);
}
const asked = (t: Engine): string[] => t.calls.map(({ phase, agent }) => `${phase} ${agent}`);
const notices = (t: Engine, runId: string): string[] =>
  t.events(runId, 'run.notice').map(({ payload }) => String(payload.message));
const planOf = (...owners: string[]): string =>
  fenced('PLAN_PROSE', 'ai-collab-plan', {
    ...teamPlan(),
    subtasks: owners.map((owner, i) => ({ id: `s${i + 1}`, title: `Part ${i + 1}`, owner, role: `Role ${i + 1}`, instructions: 'Do it.' })),
  });

describe('Work Together without anybody who may lead', () => {
  it('has everybody answer, and one of them joins the answers', async () => {
    const t = await bootEngine({ linked: [SHED, STUDY, GARAGE], onlyLinked: true });
    const thread = t.thread({ planCheck: 'always' });
    const started = await t.start(thread.id, 'collaborate', { selectedAgents: [shed, study, garage], quality: 'deep' });
    const run = await t.finish(started.id);
    // Nobody makes or checks a plan, nobody reviews, and the one that takes in most writes last.
    expect(asked(t).toSorted()).toEqual([`converge ${study}`, `direct ${garage}`, `direct ${shed}`, `direct ${study}`]);
    expect(run).toMatchObject({ status: 'completed', moderatorAgent: study });
    expect(notices(t, run.id)).toEqual(['Nobody leads this team, so each one answers and Study joins the answers.']);
    for (const { prompt } of t.of('direct')) {
      expect(prompt).toContain('USER_PROMPT');
      expect(prompt).not.toMatch(/work_plan|your_subtask/);
    }
    const [{ prompt }] = t.of('converge') as [Call];
    for (const text of ['DIRECT_shed', 'DIRECT_study', 'DIRECT_garage', 'says nothing twice']) expect(prompt).toContain(text);
    expect(t.messages(run.id, 'team_converge')[0]!.content).toBe('MERGED ANSWER');
  });

  it('goes on without somebody who fails, and one answer can be had again', async () => {
    const t = await bootEngine({ linked: [SHED, STUDY], onlyLinked: true });
    t.h.fail = ({ agent, phase }) => agent === shed && phase === 'direct';
    const run = await work(t, 'collaborate', [shed, study]);
    expect(asked(t).toSorted()).toEqual([`converge ${study}`, `direct ${shed}`, `direct ${study}`]);
    expect(run.status).toBe('completed_degraded');
    t.h.fail = () => false;
    const failed = t.messages(run.id, 'subtask').find(({ agentId }) => agentId === shed)!;
    const { message } = await t.retry(failed.id);
    expect(message).toMatchObject({ status: 'completed', content: 'DIRECT_shed' });
    expect(t.calls.at(-1)!.prompt).not.toContain('your_subtask');
  });

  it('is the same when the one who may lead cannot', async () => {
    const t = await bootEngine({ linked: [SHED, STUDY] });
    t.h.fail = ({ agent }) => agent === 'claude';
    const run = await work(t, 'collaborate', ['claude', shed, study]);
    expect(asked(t).toSorted()).toEqual([`converge ${study}`, `direct ${shed}`, `direct ${study}`, 'plan claude']);
    expect(run.status).toBe('completed_degraded');
    expect(t.events(run.id, 'run.degraded')[0]!.payload.message).toBe(
      'Claude could not make the plan, so the others answer without one.',
    );
  });

  it('asks a linked AI that is alone only once', async () => {
    for (const linked of [STUDY, LEADER]) {
      const t = await bootEngine({ linked: [linked], onlyLinked: true });
      const run = await work(t, 'collaborate', [study]);
      expect(asked(t)).toEqual([`direct ${study}`]);
      expect(run.status).toBe('completed');
    }
  });
});

describe('changes to files in a team that nobody leads', () => {
  /** Everybody wants to change the same line, and only those in `able` may. */
  async function boot(able: ProviderId[]) {
    const t = await bootChanges({ linked: [SHED, STUDY], onlyLinked: true });
    for (const id of able) t.limit(id);
    for (const id of [shed, study]) t.withoutTools(id);
    t.h.script = ({ phase, agent, prompt, ...call }) => {
      if (phase !== 'direct') return undefined;
      // Their rules for changes stand behind the conversation. Whoever may only read has none for a change.
      if (!/^@@\w{6} CHANGE /m.test(prompt)) return 'WORDS';
      const rules = { ...call, phase, agent, prompt, system: prompt };
      return `WORDS\n\n${change(rules, 'src/cart.js', 'export const cart = [];', `export const cart = ['${agent}'];`)}`;
    };
    const { id: threadId } = t.conversation();
    const run = await t.start(threadId, 'collaborate', { selectedAgents: [shed, study] });
    expect((await t.finish(run.id)).status).toBe('completed');
    return { t, run, cart: () => t.service.textOf(threadId, 'src/cart.js') };
  }

  it('in a file that is longer than their room come after they have read as much of it as they can', async () => {
    const long = Array.from({ length: 4_000 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    for (const first of ['asks', 'guesses']) {
      const t = await bootChanges({ linked: [SHED], onlyLinked: true });
      fs.writeFileSync(path.join(t.projectDir, 'src/long.js'), long);
      t.limit(shed);
      t.withoutTools(shed);
      t.h.script = ({ prompt, ...call }) => {
        const rules = { ...call, prompt, system: prompt };
        if (t.calls.length > 1) return `Done.\n\n${change(rules, 'src/long.js', 'export const v1 = 1;', 'export const v1 = 7;')}`;
        return first === 'asks' ? ask(rules, 'src/long.js') : change(rules, 'src/long.js', 'export let v1 = 1;', 'export const v1 = 7;');
      };
      const { id: threadId } = t.conversation();
      const run = await t.start(threadId, 'parallel', { selectedAgents: [shed], content: 'Set v1 to 7, please.' });
      expect((await t.finish(run.id)).status, first).toBe('completed');
      const { system, prompt } = t.calls[1]!;
      expect(prompt).toMatch(/lines 1 to \d+ of 4000 of src\/long\.js/);
      expect(prompt).toContain('Set v1 to 7, please.');
      expect(tokensOf(system) + tokensOf(prompt)).toBeLessThanOrEqual(8_192);
      expect(t.service.textOf(threadId, 'src/long.js')).toContain('v1 = 7;');
      await closeAll();
    }
  });

  it('that did not fit are asked for once more, and words that come again are shown once', async () => {
    for (const [again, shown] of [
      ['I made it 1.', 'I made it 1.'],
      ['I  made it 1.\nThe line was another one.', 'I  made it 1.\nThe line was another one.'],
      ['Now it fits.', 'I made it 1.\n\nNow it fits.'],
    ]) {
      const t = await bootChanges({ linked: [STUDY], onlyLinked: true });
      t.limit(study);
      t.withoutTools(study);
      t.h.script = ({ prompt, ...call }) => {
        const rules = { ...call, prompt, system: prompt };
        return t.calls.length === 1
          ? `I made it 1.\n\n${change(rules, 'src/total.js', 'let total = 5;', 'let total = 1;')}`
          : `${again}\n\n${change(rules, 'src/total.js', 'export const total = 0;', 'export const total = 1;')}`;
      };
      const { id: threadId } = t.conversation();
      const run = await t.start(threadId, 'parallel', { selectedAgents: [study] });
      expect((await t.finish(run.id)).status).toBe('completed');
      expect(t.calls).toHaveLength(2);
      expect(t.answers(run.id)).toMatchObject([{ status: 'completed', content: shown }]);
      expect(t.service.textOf(threadId, 'src/total.js')).toContain('total = 1;');
      await closeAll();
    }
  });

  it('come from one of them only, also when an answer is had again', async () => {
    const { t, run, cart } = await boot([shed, study]);
    expect(t.notices(run.id)).toEqual([
      'Nobody leads this team, so each one answers and Study joins the answers. Only Study changes files.',
    ]);
    expect(cart()).toContain(`['${study}']`);
    expect(t.messages(run.id, 'subtask').find(({ agentId }) => agentId === study)).toMatchObject({ content: 'WORDS' });
    for (const { prompt } of t.of('direct')) expect(prompt).toContain('CART_TEXT');

    const ofShed = t.messages(run.id, 'subtask').find(({ agentId }) => agentId === shed)!;
    expect((await t.retry(ofShed.id)).message?.status).toBe('completed');
    const askedShed = t.of('direct', shed);
    expect(askedShed).toHaveLength(2);
    for (const { prompt } of askedShed) expect(prompt).not.toMatch(/@@\w{6} CHANGE/);
    expect(cart()).toContain(`['${study}']`);
  });

  it('come from whoever may change them', async () => {
    const { t, run, cart } = await boot([shed]);
    expect(t.notices(run.id).join()).toContain('Only Shed changes files.');
    expect(cart()).toContain(`['${shed}']`);
  });
});

describe('Work Together with a linked AI as the lead', () => {
  it('takes its plan and its words as they are', async () => {
    const t = await bootEngine({ linked: [SHED, LEADER], onlyLinked: true });
    t.h.script = ({ phase }) => {
      if (phase === 'plan') return planOf('shed', 'Study');
      if (phase === 'subtask') return section('PART', { decisions: ['Blue'] });
      return undefined;
    };
    const run = await work(t, 'collaborate', [shed, study]);
    expect(run.status).toBe('completed');
    expect(t.of('subtask').map(({ agent }) => agent)).toEqual([shed, study]);
    expect(t.of('plan').map(({ agent }) => agent)).toEqual([study]);
    expect(t.of('review')).toHaveLength(2);
    for (const { prompt, system } of t.calls) expect(prompt + system).not.toContain('own:');
  });

  it('divides the work itself when the plan cannot be read, and counts a review without findings as text', async () => {
    const t = await bootEngine({ linked: [SHED, LEADER], onlyLinked: true });
    t.h.script = ({ phase }) => {
      if (phase === 'plan') return 'First we think, then we write.';
      if (phase === 'review') return 'REVIEW_WORDS It is good, only a bit short.';
      return undefined;
    };
    const run = await work(t, 'collaborate', [shed, study]);
    expect(run.status).toBe('completed');
    expect(notices(t, run.id)).toEqual([
      'The app divided the work itself, because the plan of Study could not be read.',
    ]);
    expect(t.of('subtask')).toHaveLength(2);
    expect(t.of('converge')[0]!.prompt).toContain('REVIEW_WORDS');
  });

  it('takes nothing for a plan, a question or a finding that only repeats the example', async () => {
    const t = await bootEngine({ linked: [SHED, LEADER], onlyLinked: true });
    const example = (system: string) => system.slice(system.lastIndexOf('```ai-collab-'));
    t.h.script = ({ phase, system }) => {
      if (phase === 'plan') return `The plan:\n${example(system)}`;
      if (phase === 'subtask') return `PART\n\n${example(system)}`;
      return phase === 'review' ? `Fine.\n\n${example(system)}` : undefined;
    };
    const run = await work(t, 'collaborate', [shed, study]);
    expect(run.status).toBe('completed');
    expect(notices(t, run.id)).toEqual(['The app divided the work itself, because the plan of Study could not be read.']);
    // Nobody was asked "...", and nothing had to be written again for it.
    expect(asked(t).toSorted()).toEqual([
      `converge ${study}`, `plan ${study}`, `review ${shed}`, `review ${study}`, `subtask ${shed}`, `subtask ${study}`,
    ]);
    const [{ prompt }] = t.of('converge') as [Call];
    expect(prompt).toContain('PART');
    expect(prompt).not.toContain('...');
  });

  it('asks once more for the part itself when only the notes for the others came, or the task', async () => {
    const t = await bootEngine({ linked: [SHED, LEADER], onlyLinked: true });
    const notes = fenced('', 'ai-collab-notes', { decisions: ['Blue'] });
    t.h.script = ({ phase, agent, system }) => {
      if (phase === 'plan') return planOf('shed', 'Study');
      if (phase !== 'subtask') return undefined;
      return agent === shed && system.includes('ai-collab-notes') ? notes : `PART of ${agent}`;
    };
    const run = await work(t, 'collaborate', [shed, study]);
    expect(run.status).toBe('completed');
    expect(t.messages(run.id, 'subtask').filter(({ agentId }) => agentId === shed)).toMatchObject([
      { status: 'error', errorCode: 'MODEL_NO_ANSWER', errorDetail: 'Shed sent its notes without writing its part.' },
      { status: 'completed', content: `PART of ${shed}` },
    ]);
    expect(run.artifactMd).toBe('MERGED ANSWER');

    const itsTask = (): string => '## Part 1\nRole: Role 1\n\n**Do it.**';
    const thePlan = (prompt: string): string => `\`\`\`json\n${/<work_plan[^>]*>\s*(\{[^]*?\})\s*<\/work_plan>/.exec(prompt)![1]!}\n\`\`\``;
    const itsOwnPlan = (): string => '{\n  "goal": "Do it",\n  "needsRevisionRound": false,\n  "subtasks": [{ "id": "s2", "owner": "shed", "instructions": "Do it later." }]\n}';
    for (const repeat of [itsTask, thePlan, itsOwnPlan]) {
      t.h.script = ({ phase, agent, system, prompt }) => {
        if (phase === 'plan') return planOf('shed', 'Study');
        if (phase !== 'subtask') return undefined;
        return agent === shed && system.includes('ai-collab-notes') ? repeat(prompt) : 'Do it. That is done.';
      };
      const repeated = await work(t, 'collaborate', [shed, study]);
      expect(t.messages(repeated.id, 'subtask').map(({ errorDetail }) => errorDetail).filter(Boolean)).toEqual(['Shed repeated its task without writing its part.']);
    }

    // The owner can want such a file, or so few words, or something that he sent himself.
    const plan = '```json\n{ "goal": "Move house", "subtasks": ["Pack", "Drive"] }\n```';
    for (const wanted of [plan, '{ "port": 8080 }', '{}', '0', '... --- ...', 'Part 1', '**Part 2**', '-> :-)']) {
      t.h.script = ({ phase }) => (phase === 'plan' ? planOf('shed', 'Study') : phase === 'subtask' ? wanted : undefined);
      const asked = await work(t, 'collaborate', [shed, study], { content: 'What does {} give, and { "port": 8080 }?' });
      expect(t.messages(asked.id, 'subtask').map(({ status, content }) => [status, content]), wanted).toEqual([['completed', wanted], ['completed', wanted]]);
    }

    t.h.script = ({ phase }) => (phase === 'plan' ? planOf('shed', 'Study') : phase === 'subtask' ? notes : undefined);
    const empty = await work(t, 'collaborate', [shed, study]);
    expect(empty).toMatchObject({ status: 'failed', errorMessage: 'None of the agents could do its part.' });
    t.calls.length = 0;
    t.h.script = () => 'PART after all';
    expect((await t.retry(t.messages(empty.id, 'subtask').at(-1)!.id)).message?.status).toBe('completed');
    expect(t.of('subtask')[0]!.system).not.toContain('ai-collab-notes');
  });

  it('asks once more for the final answer when only the verdict about it came', async () => {
    const t = await bootEngine({ linked: [LEADER, SHED], onlyLinked: true });
    const verdict = fenced('', 'ai-collab-verdict', { consensus: 'unanimous', confidence: 0.85, needs_another_round: false });
    t.h.script = ({ phase, system }) => {
      if (phase === 'plan') return planOf('Study', 'shed');
      return phase === 'converge' ? (system.includes('ai-collab-verdict') ? verdict : 'The whole work.') : undefined;
    };
    const run = await work(t, 'collaborate', [study, shed]);
    expect(run.status).toBe('completed');
    const [first] = t.messages(run.id, 'team_converge');
    expect(t.messages(run.id, 'team_converge')).toMatchObject([
      { agentId: study, status: 'error', errorDetail: 'Study sent its verdict without writing an answer.' },
      { agentId: study, status: 'completed', content: expect.stringContaining('The whole work.') },
    ]);
    expect(run.artifactMd).toContain('The whole work.');
    expect((await t.retry(first!.id)).message).toMatchObject({ status: 'completed', content: expect.stringContaining('The whole work.') });
  });

  it('has the parts in its final answer, also when the lead only says who did what', async () => {
    const t = await bootEngine({ linked: [SHED, LEADER], onlyLinked: true });
    const only = fenced('## What each agent contributed\nAll of it.', 'ai-collab-verdict', { consensus: 'unanimous', confidence: 0.8 });
    t.h.script = ({ phase, agent }) => (phase === 'plan' ? planOf('shed', 'Study') : phase === 'subtask' ? `PART of ${agent === shed ? 'the shed' : 'the study'}` : phase === 'converge' ? only : undefined);
    const run = await work(t, 'collaborate', [shed, study]);
    expect(run.artifactMd).toMatch(/^## Part 1 \(Shed\)\n\nPART of the shed\n\n## Part 2 \(Study\)\n\nPART of the study\n\nThis time .*\n\n## What each agent contributed/);
    const [message] = t.messages(run.id, 'team_converge');
    expect(message!.content).toBe(run.artifactMd);
    t.h.script = () => only;
    expect((await t.retry(message!.id)).message?.content).toBe(run.artifactMd);
  });

  it('still says that something is missing when one of the four writes no findings', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    t.h.script = ({ phase, agent }) => {
      if (phase === 'plan') return planOf('claude', 'study');
      return phase === 'review' && agent === 'claude' ? 'Fine.' : undefined;
    };
    expect((await work(t, 'collaborate', ['claude', study])).status).toBe('completed_degraded');
  });
});

describe('a part that needs another one', () => {
  it('waits longer for own computers, which do their parts one after the other', async () => {
    const t = await bootEngine({ linked: [SHED, LEADER], onlyLinked: true });
    // Twice this is how long a part waits among the four.
    t.server.config.wallTimeoutMs = 300;
    const plan = { ...teamPlan(), subtasks: teamPlan().subtasks.slice(0, 2).map((part, i) => ({ ...part, owner: ['shed', 'study'][i] })) };
    t.h.script = ({ phase }) => (phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', plan) : undefined);
    t.h.before = ({ phase, agent }) =>
      phase === 'subtask' && agent === shed ? new Promise((resolve) => setTimeout(resolve, 900)) : undefined;
    await work(t, 'collaborate', [shed, study]);
    expect(t.of('subtask', study)[0]!.prompt).toContain('SUBTASK_shed');
    expect(t.of('subtask', study)[0]!.prompt).not.toContain('missing_inputs');
  });
});

describe('small rooms', () => {
  it('keep a linked AI out of teamwork, but not out of the others', async () => {
    const t = await bootEngine({ linked: [TINY] });
    for (const mode of ['council', 'collaborate'] as const) {
      const run = await work(t, mode, ['claude', 'grok', TINY.id!]);
      expect(run.selectedAgents).toEqual(['claude', 'grok']);
      expect(run.configSnapshot.routing).toMatchObject({ leftOut: [{ agent: TINY.id, why: 'too_small' }] });
    }
    for (const mode of ['parallel', 'relay'] as const) {
      expect((await work(t, mode, ['claude', TINY.id!])).selectedAgents).toContain(TINY.id);
    }
  });
});

describe('Work It Out', () => {
  it('counts a comment as text when its drafts came shortened or its verdict cannot be read', async () => {
    const t = await bootEngine({ linked: [SHED, STUDY, CLOUD], onlyLinked: true });
    t.h.script = ({ phase, agent }) => {
      if (phase === 'draft') return `DRAFT ${'word, '.repeat(3000)}`;
      if (phase === 'critique' && agent === study) return 'STUDY_WORDS I think they are right.';
      return undefined;
    };
    const run = await work(t, 'council', [shed, study, cloud]);
    expect(run).toMatchObject({ status: 'completed', moderatorAgent: cloud });
    expect(readRunLinked(run)[shed]?.missed).toContain('texts');
    const verdicts = t.messages(run.id, 'critique').map(({ agentId, parsedVerdictJson }) => [agentId, parsedVerdictJson !== null]);
    expect(Object.fromEntries(verdicts)).toEqual({ [shed]: false, [study]: false, [cloud]: true });
    const [{ prompt }] = t.of('synthesis') as [Call];
    expect(prompt).toContain('Stances: kept=1, revised=0, merged=0');
    for (const text of ['CRITIQUE_shed', 'STUDY_WORDS']) expect(prompt).toContain(text);
    expect(prompt).not.toMatch(/Missing R2/);
  });

  it('has one of the four write the end when they take part, and take over first', async () => {
    const t = await bootEngine({ linked: [CLOUD, STUDY] });
    t.h.fail = ({ phase, agent }) => phase === 'synthesis' && agent === 'claude';
    const run = await work(t, 'council', [cloud, study, 'claude', 'grok']);
    expect(t.of('synthesis').map(({ agent }) => agent)).toEqual(['claude', 'grok']);
    expect(run).toMatchObject({ status: 'completed_degraded', moderatorAgent: 'grok' });
  });
});

describe('Relay', () => {
  it('passes the last step on whole before the earlier ones', async () => {
    const t = await bootEngine({ linked: [SHED, STUDY, TINY], onlyLinked: true });
    const text = (name: string) => `${name} ${'word, '.repeat(700)}${name}_END`;
    t.h.script = ({ agent }) => (agent === shed ? text('FIRST') : agent === study ? text('SECOND') : undefined);
    const run = await work(t, 'relay', [shed, study, TINY.id!]);
    expect(run.status).toBe('completed');
    const { prompt, system } = t.calls.at(-1)!;
    expect(prompt).toContain(text('SECOND'));
    expect(prompt).not.toContain(text('FIRST'));
    expect(prompt).toContain('FIRST_END');
    expect(tokensOf(system) + tokensOf(prompt)).toBeLessThanOrEqual(t.server.adapters.roomOf(TINY.id!, 'fast')!);
  });
});

describe('a workflow', () => {
  it('gives a step with little room what it can of the results, and the draft more than the check', async () => {
    const t = await bootWorkflows({ linked: [TINY, GARAGE], onlyLinked: true });
    const [tiny, words] = [TINY.id!, 'all the words of it '.repeat(900)];
    const usual = t.h.script;
    t.h.script = (call) => {
      const name = /OUT_[A-Z]+/.exec(String(usual(call)))?.[0];
      return name && `${name} ${words}${name}_END`;
    };
    const { id } = t.thread();
    t.workflows.begin('w', id, planOfSteps(WRITE, [tiny, garage]));
    await t.until(id, 'done');
    expect(t.calls.map(({ agent }) => agent)).toEqual([tiny, garage, tiny]);
    const [, check, finish] = t.calls as [Call, Call, Call];
    expect(check.prompt).toContain(`OUT_WRITE ${words}OUT_WRITE_END`);
    expect(check.prompt).toContain('<earlier_result title="Write" by="tiny">');
    const blockOf = (title: string): string =>
      new RegExp(`<earlier_result title="${title}"[\\s\\S]*?</earlier_result>`).exec(finish.prompt)![0];
    for (const block of [blockOf('Write'), blockOf('Check')]) expect(block).toMatch(/truncated \d+ chars[\s\S]*_END/);
    expect(blockOf('Write').length).toBeGreaterThan(blockOf('Check').length * 2);
    expect(tokensOf(finish.system) + tokensOf(finish.prompt)).toBeLessThanOrEqual(t.server.adapters.roomOf(tiny, 'fast')!);
    const run = t.server.repo.getRun(t.view(id).runIds.at(-1)!)!;
    expect(readRunLinked(run)[tiny]?.missed).toEqual(['texts']);
  });
});

describe('a conversation with only an own AI', () => {
  it('goes nowhere else, also for its title and for a summary', async () => {
    const t = await bootEngine({ linked: [STUDY], env: { CONTEXT_BUDGET_TOKENS: '4000' } });
    const thread = t.thread({ title: 'New Conversation' });
    t.h.script = () => `ANSWER ${'word, '.repeat(900)}`;
    for (let i = 0; i < 4; i += 1) {
      const run = await t.start(thread.id, 'parallel', { selectedAgents: [study], content: `@study What is question ${i} about, please?` });
      await t.finish(run.id);
    }
    await t.server.engine.waitForIdle();
    expect(new Set(t.calls.map(({ agent }) => agent))).toEqual(new Set([study]));
    expect(t.of('service')).toHaveLength(0);
    expect(t.calls).toHaveLength(4);
    expect(t.server.repo.getThread(thread.id)!.title).toBe('What is question 0 about, please');
    expect(t.server.repo.getLatestThreadSummary(thread.id)).toBeFalsy();
    expect(titleFromQuestion('@qwen-at-home What now?')).toBe('What now');
  });

  it('gets its title from one of the four when one takes part', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    t.h.script = ({ phase }) => (phase === 'service' ? 'A Better Title' : undefined);
    const thread = t.thread({ title: 'New Conversation' });
    const run = await t.start(thread.id, 'parallel', { selectedAgents: [study, 'grok'] });
    await t.finish(run.id);
    await t.waitFor(() => t.server.repo.getThread(thread.id)!.title === 'A Better Title', 'the title');
    expect(t.of('service').map(({ agent }) => agent)).toEqual(['grok']);
  });
});

describe('asking a team about an answer', () => {
  it('takes whoever gave it and whom Auto may ask, and no company', async () => {
    const t = await bootEngine({ linked: [STUDY, SHED, GARAGE, CLOUD], onlyLinked: true });
    const first = await work(t, 'parallel', [garage]);
    t.calls.length = 0;
    const { id } = await t.server.engine.escalateRunToCollaborate(first.id);
    const run = await t.finish(id);
    expect(run.selectedAgents.toSorted()).toEqual([garage, shed, study].toSorted());
    expect(run.status).toBe('completed');
  });

  it('tells a plan maker of the four who gave the answer by its short name', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const first = await work(t, 'parallel', [study]);
    const { id } = await t.server.engine.escalateRunToCollaborate(first.id);
    const run = await t.finish(id);
    expect(run.selectedAgents).toContain(study);
    expect(t.of('plan')[0]!.prompt).toContain('study previously answered:');
  });
});
