// @ts-expect-error -- @types/jsdom is not installed; jsdom is used directly in Node tests
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  MessageRecord,
  ProviderId,
  RoundKind,
  RunRecord,
  RunRoundRecord,
  TeamPlan,
  WorkItemRecord,
} from '../src/shared/types.js';
import type { TeamQuestion } from '../src/shared/workload.js';
import { buildTeamAgentRows, deriveCollaboratePhase } from '../src/web/lib/format.js';
import { buildTeamSections, describeTeamStep, withTeamQuestion } from '../src/web/lib/team.js';

const PLAN = {
  goal: 'A street party',
  execution: 'team',
  needsRevisionRound: false,
  successCriteria: [],
  subtasks: [],
  sharedArtifactOutline: [],
} as TeamPlan;

const RUN = {
  id: 'run',
  status: 'running',
  selectedAgents: ['claude', 'grok'],
  moderatorAgent: 'claude',
  planJson: JSON.stringify(PLAN),
} as RunRecord;

const QUESTION: TeamQuestion = {
  id: 'question',
  runId: 'run',
  from: 'claude',
  to: 'grok',
  question: 'Which permit costs money?',
  answer: null,
  answerMessageId: null,
  createdAt: 1,
};
const ANSWERED = { ...QUESTION, answer: 'The one for the stage.' };

const rounds = (...kinds: RoundKind[]) =>
  kinds.map((roundKind, i) => ({
    id: `r${i}`,
    runId: 'run',
    roundIndex: i + 1,
    roundKind,
    status: i === kinds.length - 1 ? 'running' : 'completed',
  })) as RunRoundRecord[];

const message = (overrides: Partial<MessageRecord>) =>
  ({ id: 'm', runId: 'run', role: 'assistant', content: '', activity: [], createdAt: 1, ...overrides }) as MessageRecord;

const item = (id: string, owner: ProviderId, status: WorkItemRecord['status'], role = id) =>
  ({ id, runId: 'run', subtaskId: id, title: `Title ${id}`, role, owner, status, messageId: null }) as WorkItemRecord;

const headline = (...kinds: RoundKind[]) => {
  const phase = deriveCollaboratePhase(RUN, rounds(...kinds), []);
  const { number, total, label } = describeTeamStep(RUN, rounds(...kinds), [], phase);
  return `${number}/${total} ${label}`;
};

describe('the steps of a team run', () => {
  it('count the answers only when somebody asked, and keep every later number right', () => {
    expect(headline('team_plan', 'subtask')).toBe('2/4 writing');
    expect(headline('team_plan', 'subtask', 'team_review')).toBe("3/4 checking each other's work");
    expect(headline('team_plan', 'subtask', 'team_answer')).toBe("3/5 answering each other's questions");
    expect(headline('team_plan', 'subtask', 'team_answer', 'team_review')).toBe("4/5 checking each other's work");
    const all = ['team_plan', 'subtask', 'team_answer', 'team_review', 'team_revision'] as const;
    expect(headline(...all)).toBe('5/6 fixing what was found');
    expect(headline(...all, 'team_converge')).toBe('6/6 writing the final answer');
  });
});

describe('what each agent is doing', () => {
  const rows = (messages: MessageRecord[], items: WorkItemRecord[], questions: TeamQuestion[], kinds: RoundKind[]) =>
    Object.fromEntries(
      buildTeamAgentRows({
        run: RUN,
        messages,
        workItems: items,
        questions,
        phase: deriveCollaboratePhase(RUN, rounds(...kinds), messages, items),
      }).map((row) => [row.agentId, `${row.status}: ${row.step}`]),
    );
  const items = [item('s1', 'claude', 'completed'), item('s2', 'grok', 'completed')];

  it('names the question while it is asked and answered', () => {
    const kinds: RoundKind[] = ['team_plan', 'subtask', 'team_answer'];
    const answer = message({ id: 'a', kind: 'team_answer', agentId: 'grok', status: 'streaming' });
    const draft = message({ id: 'd', kind: 'subtask', agentId: 'claude', status: 'completed', stepRoleLabel: 's1' });
    expect(rows([draft, answer], items, [QUESTION], kinds)).toEqual({
      claude: 'done: Asked Grok: “Which permit costs money?”',
      grok: 'streaming: Answering Claude: “Which permit costs money?”',
    });
    expect(rows([draft, { ...answer, status: 'completed' }], items, [ANSWERED], kinds)).toEqual({
      claude: 'done: Finished “Title s1”',
      grok: 'done: Answered Claude: “Which permit costs money?”',
    });
  });

  it('does not call a part that was given away a failure', () => {
    const stopped = message({ id: 'd', kind: 'subtask', agentId: 'claude', status: 'aborted', stepRoleLabel: 's1' });
    const moved = [item('s1', 'grok', 'running')];
    const next = message({ id: 'n', kind: 'subtask', agentId: 'grok', status: 'streaming', stepRoleLabel: 's1' });
    expect(rows([stopped, next], moved, [], ['team_plan', 'subtask'])).toEqual({
      claude: 'queued: Gave “Title s1” to Grok',
      grok: 'streaming: Writing “Title s1”, taken over from Claude',
    });
    // Its own other part goes on.
    expect(rows([stopped], [...moved, item('s2', 'claude', 'running')], [], ['team_plan', 'subtask']).claude).toBe(
      'streaming: Writing “Title s2”',
    );
    expect(buildTeamSections(moved, [stopped]).sections[0]!.takenOverFrom).toBe('claude');
  });
});

describe('the exchange between agents', () => {
  it('is replaced by the answered question when the answer comes', () => {
    const other = { ...QUESTION, id: 'other' };
    expect(withTeamQuestion([], QUESTION)).toEqual([QUESTION]);
    expect(withTeamQuestion([QUESTION, other], ANSWERED)).toEqual([ANSWERED, other]);
  });

  it('is shown with the other work of the team', async () => {
    const { window } = new JSDOM('<!doctype html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    const { TeamworkDetails } = await import('../src/web/components/TeamworkDetails.js');
    const render = (questions: TeamQuestion[], failedAnswers: MessageRecord[] = []) =>
      renderToStaticMarkup(
        createElement(TeamworkDetails, {
          plan: PLAN,
          planMessages: [],
          sections: [],
          otherDrafts: [],
          questions,
          failedAnswers,
          reviews: [],
          mergedBy: null,
          unmergedText: null,
          onExpand: () => {},
          onRetryMessage: () => {},
          onToast: () => {},
        }),
      ).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(render([ANSWERED])).toMatch(/Claude asked Grok Which permit costs money\? Grok .*The one for the stage\./);
    const failed = message({ kind: 'team_answer', agentId: 'grok', status: 'error', errorDetail: 'It timed out.' });
    expect(render([QUESTION], [failed])).toMatch(/Did not answer It timed out\. Try again/);
    expect(render([])).not.toContain('asked each other');
    vi.unstubAllGlobals();
  });
});
