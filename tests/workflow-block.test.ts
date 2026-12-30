// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunExtras } from '../src/shared/run-extras.js';
import type { MessageRecord, ProviderId, RunRecord } from '../src/shared/types.js';
import type { WorkflowView, WorkflowViewSeat, WorkflowViewStep } from '../src/shared/workflows.js';
import { Feed } from '../src/web/components/Feed.js';
import { describeEnd, describeGaps, describeSeats, hasLaterStep, stepNow } from '../src/web/lib/workflows.js';

/** What the conversation shows of a workflow. */

type Task = NonNullable<RunExtras['partOf']>['task'];

const seat = (agent: ProviderId, runId: string | null = null, rest: Partial<WorkflowViewSeat> = {}): WorkflowViewSeat => ({ agent, runId, ...rest });
const step = (title: string, state: WorkflowViewStep['state'], part: number, ...seats: WorkflowViewSeat[]): WorkflowViewStep => ({ title, state, part, seats });

const view = (rest: Partial<WorkflowView> = {}): WorkflowView => ({
  id: 'w', title: 'Fresh ideas', state: 'working', part: 1, problem: null, runIds: ['p1'], resultRunId: null, nextAgent: null,
  steps: [step('Collect', 'now', 1, seat('claude', 'p1'), seat('grok', 'p1')), step('Pick', 'next', 2, seat('codex'))],
  ...rest,
});

const part = (id: string, number: number, status: RunRecord['status'] = 'completed', task?: Task): RunRecord =>
  ({
    id, threadId: 't', mode: 'parallel', status, quality: 'fast', selectedAgents: ['claude'], triggerMsgId: 'ask', startedAt: number * 10,
    finishedAt: null, configSnapshot: { extras: { partOf: { workflow: 'w', part: number, of: 2, title: 'Fresh ideas', task } } },
  }) as unknown as RunRecord;

const message = (runId: string, agentId: ProviderId | null, status: MessageRecord['status'], content = `text of ${agentId}`): MessageRecord =>
  ({
    id: agentId ? `${runId}-${agentId}` : 'ask', threadId: 't', runId, role: agentId ? 'assistant' : 'user', kind: agentId ? 'reply' : 'prompt',
    agentId, status, content, thinking: '', citations: [], activity: [], stepRoleLabel: null, parsedVerdictJson: null, createdAt: 5,
  }) as unknown as MessageRecord;

const ask = message('p1', null, 'completed', 'A present for my mother-in-law');
const collected = [message('p1', 'claude', 'completed'), message('p1', 'grok', 'completed')];

describe('the words', () => {
  const collect = (...seats: WorkflowViewSeat[]) => step('Collect', 'now', 1, ...seats);

  it('say what everybody does now', () => {
    const messages = [message('p1', 'claude', 'streaming'), message('p1', 'grok', 'completed')];
    expect(describeSeats(view().steps[0]!, messages)).toBe('Claude is writing · Grok is ready');
    expect(describeSeats(view().steps[1]!, messages)).toBe('ChatGPT');
    const waiting = { ...messages[0]!, queuedAt: 1, gotPlaceAt: null };
    expect(describeSeats(collect(seat('claude', 'p1'), seat('codex', 'p1', { problem: 'agent_failed' })), [waiting])).toBe(
      'Claude waits for a free place · ChatGPT did not answer',
    );
    const three = collect(seat('claude', 'p1'), seat('claude', 'p2'), seat('claude'));
    expect(describeSeats(three, [message('p1', 'claude', 'completed'), message('p2', 'claude', 'streaming')])).toBe(
      'Claude is writing, 1 of 3 ready',
    );
  });

  it('name who stepped in, before and after', () => {
    const standIn = seat('grok', 'p1', { insteadOf: 'claude' });
    expect(describeSeats(collect(standIn), [message('p1', 'grok', 'streaming')])).toBe('Grok is writing in place of Claude');
    expect(describeSeats(step('Collect', 'done', 1, standIn, seat('codex', 'p1')), [])).toBe('Grok in place of Claude and ChatGPT');
  });

  it('name only those who answered once a step is over', () => {
    const done = step('Collect', 'done', 1, seat('claude', 'p1'), seat('grok', 'p1', { problem: 'limit' }));
    expect(describeSeats(done, [])).toBe('Claude');
    expect(describeGaps(done)).toEqual(['Only 1 of 2 answered here. Grok is at its limit.']);
    const stopped = step('Collect', 'done', 1, seat('claude', 'p1'), seat('grok', 'p1', { problem: 'stopped' }));
    expect(describeGaps(stopped)).toEqual(['Only 1 of 2 answered here. You stopped Grok.']);
    expect(describeGaps({ ...step('Pick', 'now', 2, seat('codex')), shortened: ['Collect 1'] })).toEqual([
      'Too long to finish in one piece: only the start and the end of "Collect 1" could be passed on.',
    ]);
    expect(describeGaps(view().steps[0]!)).toEqual([]);
  });

  it('say why there is no finished text', () => {
    const steps = [step('Collect', 'done', 1, seat('claude', 'p1')), step('Pick', 'failed', 2, seat('codex', 'p2'))];
    const stuck = (problem: WorkflowView['problem']) => describeEnd(view({ state: 'stuck', part: 2, steps, problem }));
    expect(stuck({ code: 'agent_failed', agent: 'codex' })).toBe(
      'Stopped at step 2 of 2: ChatGPT did not answer, and no other agent could step in. What is done stays.',
    );
    expect(describeEnd(view({ state: 'stuck', part: 2, steps, problem: { code: 'agent_failed', agent: 'codex' }, nextAgent: 'grok' }))).toBe(
      'Stopped at step 2 of 2: ChatGPT did not answer. What is done stays.',
    );
    expect(stuck({ code: 'signed_out', agent: 'codex' })).toBe('Stopped at step 2 of 2: ChatGPT needs a new login. What is done stays.');
    expect(describeEnd(view({ state: 'stopped', part: 2, steps, problem: { code: 'stopped' } }))).toBe(
      'You stopped it at step 2 of 2. What is done stays.',
    );
    expect(describeEnd(view({ state: 'stopped', steps: [{ ...steps[0]!, state: 'failed' }, steps[1]!] }))).toBe('You stopped it at step 1 of 2.');
    expect(describeEnd(view({ state: 'gaps', steps: [steps[1]!], problem: { code: 'left_for_you' } }))).toBe(
      'Your plans are more than 85% used. The rest is left for you.',
    );
    expect(describeEnd(view())).toBeNull();
    expect(stepNow(view({ state: 'done', part: 2, steps: [steps[0]!, { ...steps[1]!, state: 'done' }] }))).toBe(2);
  });

  it('know whether a note can still count', () => {
    expect([part('p1', 1), part('p2', 2), { ...part('x', 1), configSnapshot: {} }, null].map((run) => hasLaterStep(run))).toEqual([
      true, false, false, false,
    ]);
  });
});

describe('the block', () => {
  let place: HTMLElement;
  let root: Root;
  const onWorkflowAct = vi.fn(async () => {});

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    onWorkflowAct.mockClear();
    place = document.body.appendChild(document.createElement('div'));
    root = createRoot(place);
  });
  afterEach(() => {
    act(() => root.unmount());
    place.remove();
    vi.unstubAllGlobals();
  });

  const show = (props: Partial<ComponentProps<typeof Feed>>) => {
    const nothing = { rounds: [], pictures: [], workItems: [], providers: [], entries: [], news: [], task: null };
    act(() => root.render(createElement(Feed, { load: 'ready', runs: [], messages: [], ...nothing, onWorkflowAct, ...props } as never)));
  };
  const text = (selector: string) => [...place.querySelectorAll(selector)].map((el) => el.textContent.trim());
  const button = (name: string) => [...place.querySelectorAll('button')].find((el) => (el.ariaLabel ?? el.textContent) === name);

  it('shows what was asked and who will do it before the first part has begun', () => {
    show({ workflows: [view({ runIds: [], question: { text: 'A present', askedAt: 1 } })] });
    expect(text('.user-bubble')).toEqual(['A present']);
    expect(text('.workflow-step')).toEqual(['NowCollectClaude · Grok', 'NextPickChatGPT']);
    expect(place.querySelector('.empty-state')).toBeNull();
    show({ workflows: [view({ question: { text: 'A present', askedAt: 1 } })], runs: [part('p1', 1, 'running')], messages: [ask] });
    expect(text('.user-bubble')).toEqual(['A present for my mother-in-law']);
  });

  it('shows the texts all the same while it is not known how far the workflow is', () => {
    show({ workflows: [], runs: [part('p1', 1)], messages: [ask, ...collected] });
    expect(text('.message-card-body')).toEqual(['text of claude', 'text of grok']);
  });

  it('leaves it to the block to say how far it is, not to every answer', () => {
    show({ workflows: [view()], runs: [part('p1', 1, 'running')], messages: [ask] });
    show({ workflows: [view()], runs: [part('p1', 1)], messages: [ask, ...collected] });
    expect(text('[role="status"]')).toEqual(['', 'Step 1 of 2']);
  });

  const finished = view({
    state: 'done', part: 2, runIds: ['p1', 'p2'], resultRunId: 'p2',
    steps: [step('Collect', 'done', 1, seat('claude', 'p1'), seat('grok', 'p1')), step('Pick', 'done', 2, seat('codex', 'p2'))],
  });
  const all = [ask, ...collected, message('p2', 'codex', 'completed')];

  it('offers nothing of its own beside the answer of a part', () => {
    show({ workflows: [finished], runs: [part('p1', 1), part('p2', 2)], messages: all });
    expect(text('.message-card-body')).toEqual(['text of codex']);
    const names = [...place.querySelectorAll('.workflow-block button')].map((el) => el.ariaLabel ?? el.textContent);
    expect(names.filter((name) => /\+ Ask|Try again|Retry|Work It Out/.test(name ?? ''))).toEqual([]);
    expect(names).toContain('Do it again from here: Collect');
  });

  it('keeps the finished text from before while it is done again and afterwards', () => {
    const earlier = [{ agent: 'codex' as const, runId: 'p2' }];
    const [collect, pick] = finished.steps;
    const isOpen = () => place.querySelector<HTMLDetailsElement>('.workflow-block > details:last-child')!.open;

    const now = { ...pick!, state: 'now' as const, seats: [seat('codex', 'p3')] };
    const runs = [part('p1', 1), part('p2', 2), part('p3', 2, 'running')];
    show({ workflows: [{ ...finished, state: 'working', earlier, steps: [collect!, now] }], runs, messages: all });
    expect(text('summary').at(-1)).toBe('The finished text from before');
    expect(isOpen()).toBe(false);

    show({ workflows: [{ ...finished, state: 'stopped', earlier, steps: [collect!, { ...now, state: 'failed' }] }], runs: runs.slice(0, 2), messages: all });
    expect(isOpen()).toBe(true);
    expect(text('.message-card-body')).toEqual(['text of codex']);

    const again = { ...message('p3', 'codex', 'completed'), content: 'a new text' };
    const done = { ...finished, earlier: [...earlier, ...earlier], steps: [collect!, { ...now, state: 'done' as const }] };
    show({ workflows: [done], runs: [...runs.slice(0, 2), part('p3', 2)], messages: [...all, again] });
    expect(text('.message-card-body')[0]).toBe('a new text');
    expect(text('summary')).toEqual(['How it came about: 2 texts', 'The 2 finished texts from before']);
  });

  it('opens the text of a step that was found by the search', () => {
    vi.stubGlobal('CSS', { escape: String });
    const onExpand = vi.fn();
    const found = { messageId: 'p1-claude', terms: ['text'] } as never;
    show({ workflows: [finished], runs: [part('p1', 1), part('p2', 2)], messages: all, found, onExpand });
    expect(onExpand).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'p1-claude', markdown: 'text of claude', terms: ['text'] }));
  });

  it('waits with its buttons until another answer is written', () => {
    const other = { ...part('other', 3, 'running'), configSnapshot: {}, triggerMsgId: null };
    show({ workflows: [finished], runs: [part('p1', 1), part('p2', 2), other], messages: all });
    expect(button('Do it again from here: Pick')!.disabled).toBe(true);
    show({ workflows: [finished], runs: [part('p1', 1), part('p2', 2)], messages: all });
    act(() => button('Do it again from here: Pick')!.click());
    expect(onWorkflowAct).toHaveBeenCalledWith('w', { do: 'from', part: 2 });
  });

  it('shows of a task with one step only the answer, and of one that ended early how far it came', () => {
    const task = { id: 's', dueAt: 1 };
    const [collect, pick] = finished.steps;
    show({ workflows: [{ ...finished, steps: [pick!] }], runs: [part('p2', 2, 'completed', task)], messages: all.slice(3) });
    expect(text('.workflow-block')).toEqual([text('.message-card')[0]]);

    const early = view({ state: 'gaps', part: 2, problem: { code: 'busy' }, steps: [collect!, { ...pick!, state: 'failed' }] });
    show({ workflows: [early], runs: [part('p1', 1, 'completed', task)], messages: all.slice(0, 3) });
    expect(text('.workflow-end')).toEqual(['Stopped at step 2 of 2: Another answer was still being written there. What is done stays.']);
    expect(text('.message-card-body')).toEqual(['text of claude', 'text of grok']);
    expect(text('.workflow-again')).toEqual([]);
  });
});
