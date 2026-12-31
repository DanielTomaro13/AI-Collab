import type { Citation } from '../shared/access.js';
import type { GivenFile, MachineAnswer, StepState } from '../shared/machines.js';
import { readExtras } from '../shared/run-extras.js';
import { jobsOfTeam, readRunTeam } from '../shared/saved-teams.js';
import type {
  AttachmentRecord,
  MessageRecord,
  ProviderId,
  RunRecord,
  RunRoundRecord,
  TeamPlan,
  ThreadRecord,
  WorkItemRecord,
} from '../shared/types.js';
import { agentName, describeDissent } from '../shared/wording.js';
import type { TeamQuestion } from '../shared/workload.js';
import { collectCitations, toSafeLinks } from '../web/lib/access.js';
import { withPeerNames } from '../web/lib/council.js';
import {
  CONSENSUS_WORDS,
  MODE_LABELS,
  STANCE_WORDS,
  describeFailure,
  groupThreadTurns,
  joinNames,
  parseCritiqueVerdict,
  parseSynthesisVerdict,
  parseTeamPlan,
  type TurnGroup,
} from '../web/lib/format.js';
import { visibleText } from '../web/lib/readable.js';
import { buildTeamReviews, buildTeamSections } from '../web/lib/team.js';

export interface ConversationContent {
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  attachments: AttachmentRecord[];
  teamQuestions: TeamQuestion[];
  /** Files that went into the workspace. */
  givenFiles?: GivenFile[];
  /** What an answer did in the workspace. Null: it had none. */
  workspaceOf?: (messageId: string) => MachineAnswer | null;
}

/**
 * A conversation as a text to read: every question with its answer first and then how it came
 * about, in the same words and the same order as on the screen.
 */
export function formatConversation(content: ConversationContent, timeZone?: string): string {
  const { thread, runs, rounds, attachments, workItems, teamQuestions, givenFiles = [], workspaceOf } = content;
  const clock = makeClock(timeZone);
  const messages = withPeerNames(content.messages, rounds);
  const blocks = [`# ${oneLine(thread.title)}`, `*Saved from AI-Collab on ${clock.day(Date.now())}*`];
  if (thread.briefMd.trim()) blocks.push('## Room Brief', nest(thread.briefMd, 2));
  /** The project in the workspace, as it was said last. It is said again only when it is another one. */
  let said = '';
  const projectLine = (answer: MachineAnswer | null | undefined): string[] => {
    if (!answer) return [];
    const line = describeProject(answer);
    const isNew = line !== said;
    said = line;
    return isNew && line ? [line] : [];
  };

  groupThreadTurns(runs, rounds, messages).forEach((turn, i) => {
    const { run, promptMessage: question } = turn;
    blocks.push(`## Question ${i + 1} · ${clock.day(turn.createdAt)}`);
    if (question?.content.trim()) blocks.push(nest(question.content, 2));
    for (const picture of attachments.filter((a) => a.messageId === question?.id)) {
      blocks.push(`[Picture: ${oneLine(picture.filename)}]`);
    }
    for (const file of givenFiles.filter(({ messageId }) => messageId === question?.id)) {
      blocks.push(`[File: ${oneLine(file.name)}]`);
    }
    if (run) blocks.push(...(turn.workflow ? formatWhoOfAll(turn.workflow.runs) : formatWho(run)));
    for (const note of turn.interjections) {
      blocks.push(`**Your note, ${clock.after(turn.createdAt, note.createdAt)}:** ${note.content.trim()}`);
    }

    const part: FormatPart = (level, label, m) => [
      `${'#'.repeat(level)} ${[label, nameOf(m.agentId), clock.after(turn.createdAt, m.createdAt)].filter(Boolean).join(' · ')}`,
      ...formatBody(m, level),
      ...formatVerdict(m, clock),
    ];
    if (turn.workflow) {
      blocks.push(...formatWorkflowTurn(turn.workflow.runs, turn.messages, part));
    } else if (run?.mode === 'collaborate') {
      const items = workItems.filter((item) => item.runId === run.id);
      const questions = teamQuestions.filter((q) => q.runId === run.id);
      blocks.push(...formatTeamTurn(turn, items, questions, part));
    } else if (run?.mode === 'council') {
      blocks.push(...formatCouncilTurn(turn.messages, part));
    } else {
      const answers = run?.mode === 'relay' ? turn.messages : withoutRetried(turn.messages);
      answers.forEach((m, step) => {
        const label = run?.mode === 'relay' ? `Step ${step + 1}` : 'Answer';
        const role = m.stepRoleLabel ? `: ${m.stepRoleLabel}` : '';
        const inWorkspace = workspaceOf?.(m.id);
        blocks.push(...part(3, `${label}${role}`, m), ...formatSources(m.citations), ...projectLine(inWorkspace), ...formatWorkspace(inWorkspace));
      });
    }
  });
  return `${blocks.filter((block) => block.trim()).join('\n\n')}\n`;
}

/** Who answered and how, with the jobs of a saved team. The steps of a relay name themselves. */
function formatWho(run: RunRecord): string[] {
  const team = readRunTeam(run);
  const how = `${team ? `${oneLine(team.name)} · ` : ''}${MODE_LABELS[run.mode].label}`;
  const jobs = run.mode === 'relay' ? [] : run.selectedAgents.flatMap((id) => {
    const job = team && jobsOfTeam(team)[id];
    return job ? [`- ${nameOf(id)}: ${oneLine(job)}`] : [];
  });
  return [`*${how}: ${joinNames(run.selectedAgents.map(nameOf))}*`, jobs.join('\n')];
}

function formatWhoOfAll(runs: readonly RunRecord[]): string[] {
  const agents = [...new Set(runs.flatMap((run) => run.selectedAgents))];
  return [`*${oneLine(readExtras(runs[0])?.partOf?.title ?? '')}: ${joinNames(agents.map(nameOf))}*`];
}

/** A heading with the label, the agent and the time, and the text under it. */
type FormatPart = (level: 3 | 4, label: string, message: MessageRecord) => string[];

/** The parts of a workflow: its newest result, and under it the steps that led there. */
function formatWorkflowTurn(runs: readonly RunRecord[], messages: MessageRecord[], part: FormatPart): string[] {
  const isLastPart = (run: RunRecord) => {
    const { part: number, of } = readExtras(run)!.partOf!;
    return number === of;
  };
  const answer = runs
    .filter(isLastPart)
    .flatMap((run) => messages.filter((m) => m.runId === run.id && m.status === 'completed'))
    .at(-1);
  const steps = runs.flatMap((run) => {
    const nameOfStep = (id: ProviderId | null) =>
      readExtras(run)?.texts?.find(({ kind, only }) => kind === 'step' && (!only || only === id))?.name;
    return withoutRetried(messages.filter((m) => m.runId === run.id && m !== answer)).flatMap((m) =>
      part(answer ? 4 : 3, oneLine(m.stepRoleLabel ?? nameOfStep(m.agentId) ?? 'Answer'), m),
    );
  });
  const sources = formatSources(collectCitations(messages));
  if (!answer) return [...steps, ...sources];
  const how = steps.length > 0 ? ['### How they got there', ...steps] : [];
  return [...part(3, 'Answer', answer), ...sources, ...how];
}

function formatCouncilTurn(messages: MessageRecord[], part: FormatPart): string[] {
  const answer = messages.filter((m) => m.kind === 'synthesis').at(-1);
  const before = withoutRetried(messages).filter((m) => m !== answer);
  const drafts = before.flatMap((m) => {
    const stance = m.kind === 'critique' ? parseCritiqueVerdict(m.parsedVerdictJson)?.stance : undefined;
    const label = m.kind === 'synthesis' ? 'Earlier final answer' : m.kind === 'critique' ? 'Check' : 'Draft';
    const text = part(answer ? 4 : 3, label, m);
    return stance ? [...text, `*${STANCE_WORDS[stance]}*`] : text;
  });
  const sources = formatSources(collectCitations(messages));
  if (!answer) return [...drafts, ...sources];
  const how = drafts.length > 0 ? ['### How they got there', ...drafts] : [];
  return [...part(3, 'Final answer', answer), ...sources, ...how];
}

function formatTeamTurn(
  { run, messages }: TurnGroup,
  workItems: WorkItemRecord[],
  questions: TeamQuestion[],
  part: FormatPart,
): string[] {
  const finals = messages.filter((m) => m.kind === 'team_converge' || m.kind === 'reply');
  const answer = finals.filter((m) => m.status === 'completed').at(-1) ?? finals.at(-1);
  const blocks = answer ? part(3, answer.kind === 'reply' ? 'Answer' : 'Team answer', answer) : [];
  // Without the final merge, the parts put together are the best answer there is.
  if (answer?.status !== 'completed' && run?.artifactMd) {
    blocks.push('### Team answer, not merged yet', nest(run.artifactMd, 3));
  }
  blocks.push(...formatSources(collectCitations(messages)));

  const plan = parseTeamPlan(run?.planJson);
  const work = [
    ...formatPlan(messages, workItems, plan, part),
    ...formatParts(messages, workItems, part),
    ...formatTeamQuestions(questions),
    ...formatChecks(messages, plan, part),
  ];
  return work.length > 0 ? [...blocks, '### How the team did it', ...work] : blocks;
}

function formatPlan(
  messages: MessageRecord[],
  workItems: WorkItemRecord[],
  plan: TeamPlan | null,
  part: FormatPart,
): string[] {
  const message = messages.filter((m) => m.kind === 'team_plan').at(-1);
  if (!message) return [];
  const parts = workItems.map((item, i) => `${i + 1}. ${oneLine(item.title)} (${nameOf(item.owner)})`);
  return [...part(4, 'Plan', message), plan ? `Goal: ${plan.goal}` : '', parts.join('\n')];
}

function formatParts(messages: MessageRecord[], workItems: WorkItemRecord[], part: FormatPart): string[] {
  const { sections, otherDrafts } = buildTeamSections(workItems, messages);
  const known = sections.flatMap(({ title, outcome, drafts }) => {
    const finished = drafts.filter((m) => m.status === 'completed');
    if (finished.length === 0) {
      return [`#### Part: ${oneLine(title)}`, outcome === 'skipped' ? '*Left out*' : '*Not finished*'];
    }
    return finished.flatMap((m) =>
      part(4, `Part: ${oneLine(title)}${m.kind === 'team_revision' ? ', fixed after the check' : ''}`, m),
    );
  });
  const others = otherDrafts.flatMap((m) => part(4, `Part${m.stepRoleLabel ? `: ${m.stepRoleLabel}` : ''}`, m));
  return [...known, ...others];
}

function formatTeamQuestions(questions: TeamQuestion[]): string[] {
  if (questions.length === 0) return [];
  return [
    '#### What they asked each other',
    ...questions.flatMap((q) => [
      `**${nameOf(q.from)} asked ${nameOf(q.to)}:** ${q.question.trim()}`,
      q.answer ? `**${nameOf(q.to)}:** ${q.answer.trim()}` : `*${nameOf(q.to)} did not answer*`,
    ]),
  ];
}

function formatChecks(messages: MessageRecord[], plan: TeamPlan | null, part: FormatPart): string[] {
  return buildTeamReviews(messages, plan).flatMap(({ message, critical, gaps, fixes, comments }) => [
    ...part(4, critical ? 'Check: a serious gap' : 'Check', { ...message, content: comments }),
    ...(gaps.length > 0
      ? ['Missing or wrong:', gaps.map((g) => `- ${g.section ? `${g.section}: ` : ''}${oneLine(g.text)}`).join('\n')]
      : []),
    ...fixes.flatMap((fix) => [`Fix for ${fix.section ?? 'the text'}:`, nest(fix.text, 4)]),
  ]);
}

/** The text of a message, or why there is none. */
function formatBody(message: MessageRecord, level: number): string[] {
  const text = visibleText(message).trim();
  const blocks = text ? [nest(text, level)] : [];
  const name = nameOf(message.agentId) || undefined;
  if (message.status === 'error') blocks.push(`*${describeFailure(message.errorCode, name)}*`);
  if (message.status === 'aborted' || message.status === 'interrupted') blocks.push('*Stopped before the end*');
  if (message.status === 'streaming') blocks.push('*Still being written*');
  return blocks;
}

/** How sure the agents are of an answer, what is still open, and the decision it asks for. */
function formatVerdict(message: MessageRecord, clock: Clock): string[] {
  if (message.kind === 'critique') return [];
  const verdict = parseSynthesisVerdict(message.parsedVerdictJson);
  if (!verdict) return [];
  const sure = verdict.confidence === undefined ? '' : ` · ${Math.round(verdict.confidence * 100)}% sure`;
  const blocks = [`**${CONSENSUS_WORDS[verdict.consensus]}${sure}**`];
  if (verdict.recommended_action) blocks.push(`Recommendation: ${verdict.recommended_action}`);
  if (verdict.dissent_note) {
    blocks.push(`${describeDissent(verdict.dissent_by)}: ${verdict.dissent_note}`);
  }
  if (verdict.open_questions?.length) {
    blocks.push('Open questions:', verdict.open_questions.map((q) => `- ${oneLine(q)}`).join('\n'));
  }
  const card = verdict.decision_card;
  if (!card) return blocks;
  const chosen = card.options.find((o) => o.id === card.resolvedOptionId);
  const when = card.resolvedAt ? ` (${clock.day(card.resolvedAt)})` : '';
  return [
    ...blocks,
    `**Decision: ${card.prompt.trim()}**`,
    card.options
      .map((o) => `- [${o === chosen ? 'x' : ' '}] ${o.label}${o.description ? `: ${o.description}` : ''}`)
      .join('\n'),
    chosen ? `Chosen: ${card.resolvedLabel ?? chosen.label}${when}` : 'Not decided yet.',
  ];
}

function formatSources(citations: readonly Citation[] | undefined): string[] {
  const links = toSafeLinks(citations);
  if (links.length === 0) return [];
  return ['Sources:', links.map((link) => `- ${oneLine(link.title)}: ${link.href}`).join('\n')];
}

const STEP_ENDS: Record<StepState, string> = {
  running: 'still running', done: 'done', failed: 'did not work', stopped: 'stopped', unknown: 'its end was not seen',
};
const COMMAND_CHARS = 300;

/** Without the names of files and without where the folder is on the Mac. */
function describeProject({ project }: MachineAnswer): string {
  if (!project) return '';
  const { name, files } = project;
  return `Project in the workspace: a copy of ${oneLine(name)}, ${files.toLocaleString('en-US')} ${files === 1 ? 'file' : 'files'}.`;
}

/** Whether it is still in the workspace, what was finished for the owner, and every step on the way there. The app forgets the steps after 90 days. */
function formatWorkspace(answer: MachineAnswer | null | undefined): string[] {
  if (!answer) return [];
  const made = answer.made.map(({ name, isHere }) => `- ${oneLine(name)}${isHere ? '' : ' (only in the workspace)'}`);
  if (answer.moreMade) made.push(`- ${answer.moreMade} more (only in the workspace)`);
  const steps = answer.steps.map(({ why, command, state }) => {
    const text = oneLine(command);
    const short = text.length > COMMAND_CHARS ? `${text.slice(0, COMMAND_CHARS)}…` : text;
    return `- ${[oneLine(why), short && asCode(short)].filter(Boolean).join(': ')} (${STEP_ENDS[state]})`;
  });
  return [
    ...(answer.takenBackAt === undefined ? [] : ['Taken back: the workspace was set back to before this answer.']),
    ...(made.length > 0 ? ['Files made in the workspace:', made.join('\n')] : []),
    ...(steps.length > 0 ? ['What was done in the workspace:', steps.join('\n')] : []),
  ];
}

/** In as many marks as it takes, so that a command with such marks in it stays one text. */
function asCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((marks) => marks.length));
  const marks = '`'.repeat(longest + 1);
  const space = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${marks}${space}${text}${space}${marks}`;
}

/** An attempt that did not work is of no interest once the same agent tried again. */
function withoutRetried(messages: MessageRecord[]): MessageRecord[] {
  return messages.filter(
    (m, i) =>
      m.status === 'completed' ||
      !messages.slice(i + 1).some((later) => later.agentId === m.agentId && later.kind === m.kind),
  );
}

const nameOf = (id: ProviderId | null) => (id ? agentName(id) : '');

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Puts the headings inside a text below the one that the text stands under. */
function nest(markdown: string, level: number): string {
  let fence: string | null = null;
  return markdown
    .trim()
    .split('\n')
    .map((line) => {
      const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (mark && (!fence || mark.startsWith(fence))) fence = fence ? null : mark;
      const heading = fence ? null : /^(#{1,6})(\s.*)$/.exec(line);
      return heading ? '#'.repeat(Math.min(6, heading[1]!.length + level)) + heading[2] : line;
    })
    .join('\n');
}

interface Clock {
  day: (at: number) => string;
  /** Without the date when it is the same day as `start`. */
  after: (start: number, at: number) => string;
}

function makeClock(timeZone: string | undefined): Clock {
  const format = (options: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat('en-GB', { ...options, timeZone });
    } catch {
      return new Intl.DateTimeFormat('en-GB', options);
    }
  };
  const date = format({ day: 'numeric', month: 'short', year: 'numeric' });
  const time = format({ hour: '2-digit', minute: '2-digit' });
  const day = (at: number) => `${date.format(at)}, ${time.format(at)}`;
  return {
    day,
    after: (start: number, at: number) =>
      date.format(start) === date.format(at) ? time.format(at) : day(at),
  };
}
