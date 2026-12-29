import {
  TeamReviewSchema,
  type MessageRecord,
  type ProviderId,
  type RunRecord,
  type RunRoundRecord,
  type TeamPlan,
  type TeamReview,
  type WorkItemRecord,
} from '../../shared/types.js';
import type { TeamQuestion } from '../../shared/workload.js';
import {
  COLLABORATE_PHASE_LABELS,
  parseTeamPlan,
  parseTeamReview,
  takenOverFrom,
  type CollaborateUiPhase,
} from './format.js';
import { splitTrailers, visibleText } from './readable.js';

/** Adds a question between agents, or its answer. */
export function withTeamQuestion(questions: TeamQuestion[], next: TeamQuestion): TeamQuestion[] {
  return questions.some((q) => q.id === next.id)
    ? questions.map((q) => (q.id === next.id ? next : q))
    : [...questions, next];
}

/** The parts after one of them was started, finished or given to somebody else, as they are stored. */
export function withPartEvent(
  items: WorkItemRecord[],
  type: string,
  part: Record<string, unknown>,
): WorkItemRecord[] {
  const facts = part as Partial<Pick<WorkItemRecord, 'owner' | 'messageId'>>;
  const status =
    type === 'team.subtask.started'
      ? 'running'
      : type === 'team.subtask.done'
        ? part.ok === false
          ? 'failed'
          : 'completed'
        : // A part that nobody had started yet just waits for somebody else now.
          part.status === 'pending'
          ? 'pending'
          : 'reassigned';
  return items.map((item) =>
    item.id === part.workItemId
      ? {
          ...item,
          status,
          owner: facts.owner ?? item.owner,
          messageId: facts.messageId ?? item.messageId,
          updatedAt: Date.now(),
        }
      : item,
  );
}

export interface TeamStep {
  number: number;
  total: number;
  label: string;
}

export function describeTeamStep(
  run: RunRecord,
  rounds: RunRoundRecord[],
  messages: MessageRecord[],
  phase: CollaborateUiPhase,
): TeamStep {
  const alone =
    parseTeamPlan(run.planJson)?.execution === 'solo' ||
    rounds.some((r) => r.roundKind === 'direct') ||
    messages.some((m) => m.kind === 'reply');
  // Both steps are left out when there is nothing to do in them.
  const hasAnswers = phase === 'answers' || rounds.some((r) => r.roundKind === 'team_answer');
  const hasRevision =
    phase === 'revision' || rounds.some((r) => r.roundKind === 'team_revision');
  const steps: CollaborateUiPhase[] = alone
    ? ['plan', 'converge']
    : [
        'plan',
        'specialists',
        ...(hasAnswers ? (['answers'] as const) : []),
        'review',
        ...(hasRevision ? (['revision'] as const) : []),
        'converge',
      ];
  const at = phase === 'done' ? steps.length - 1 : Math.max(0, steps.indexOf(phase));
  return {
    number: at + 1,
    total: steps.length,
    label:
      run.status === 'waiting_steer'
        ? 'waiting for you to check the plan'
        : COLLABORATE_PHASE_LABELS[phase],
  };
}

export interface TeamSectionView {
  id: string;
  title: string;
  role: string;
  owner: ProviderId;
  /** Drafts of this section, oldest first. The last finished one was used. */
  drafts: MessageRecord[];
  outcome: 'written' | 'fixed' | 'failed' | 'skipped';
  takenOverFrom: ProviderId | null;
}

const isDraft = (m: MessageRecord) => m.kind === 'subtask' || m.kind === 'team_revision';

/** Who wrote which section, and the drafts that belong to no known section. */
export function buildTeamSections(
  workItems: WorkItemRecord[],
  messages: MessageRecord[],
): { sections: TeamSectionView[]; otherDrafts: MessageRecord[] } {
  const draftsOf = new Map<string, MessageRecord[]>(workItems.map((item) => [item.id, []]));
  const otherDrafts: MessageRecord[] = [];
  for (const message of messages.filter(isDraft)) {
    const sameRole = workItems.filter((item) => item.role === message.stepRoleLabel);
    const item =
      workItems.find((w) => w.messageId === message.id) ??
      (sameRole.length === 1 ? sameRole[0] : sameRole.find((w) => w.owner === message.agentId));
    if (item) draftsOf.get(item.id)!.push(message);
    else otherDrafts.push(message);
  }

  const sections = workItems.map((item): TeamSectionView => {
    const drafts = draftsOf.get(item.id)!;
    const finished = drafts.filter((m) => m.status === 'completed');
    return {
      id: item.id,
      title: item.title,
      role: item.role,
      owner: finished.at(-1)?.agentId ?? item.owner,
      drafts,
      outcome:
        finished.length === 0 && item.status !== 'completed'
          ? item.status === 'skipped' || item.status === 'pending'
            ? 'skipped'
            : 'failed'
          : finished.some((m) => m.kind === 'team_revision')
            ? 'fixed'
            : 'written',
      takenOverFrom: takenOverFrom(item, messages),
    };
  });
  return { sections, otherDrafts };
}

export interface ReviewFinding {
  /** Title of the section it is about, when the reviewer named one. */
  section: string | null;
  text: string;
}

export interface TeamReviewView {
  message: MessageRecord;
  /** Null when the reviewer's findings could not be read or were not stored. */
  critical: boolean | null;
  gaps: ReviewFinding[];
  fixes: ReviewFinding[];
  comments: string;
}

/** Reviewers name sections by the ids in the plan (`s2: …`); people know them by title. */
function nameSection(text: string, plan: TeamPlan | null): ReviewFinding {
  const titles = new Map((plan?.subtasks ?? []).map((s) => [s.id.toLowerCase(), s.title]));
  const spelled = (part: string) =>
    part.replace(/\b[a-z]+[-_]?\d+\b/gi, (id) => {
      const title = titles.get(id.toLowerCase());
      return title ? `“${title}”` : id;
    });
  const lead = /^\s*[[(]?([\w-]{1,64})[\])]?\s*[:–—-]\s*(.+)$/s.exec(text);
  const title = lead ? titles.get(lead[1]!.toLowerCase()) : undefined;
  return title ? { section: title, text: spelled(lead![2]!) } : { section: null, text: spelled(text) };
}

export function buildTeamReviews(messages: MessageRecord[], plan: TeamPlan | null): TeamReviewView[] {
  const titles = new Map((plan?.subtasks ?? []).map((s) => [s.id.toLowerCase(), s.title]));
  return messages
    .filter((m) => m.kind === 'team_review')
    .map((message) => {
      const review = parseTeamReview(message.parsedVerdictJson) ?? readReviewText(message.content);
      return {
        message,
        critical: review ? review.criticalGap : null,
        gaps: (review?.gaps ?? []).map((gap) => nameSection(gap, plan)),
        fixes: (review?.patchedSections ?? []).map((p) => ({
          section: titles.get(p.section.trim().toLowerCase()) ?? p.section,
          text: p.patch,
        })),
        comments: visibleText(message),
      };
    });
}

/** Reads the findings from the text of a review that still carries them. */
export function readReviewText(text: string): TeamReview | null {
  for (const block of splitTrailers(text, false).blocks.reverse()) {
    try {
      const json = JSON.parse(block.slice(block.indexOf('{'), block.lastIndexOf('}') + 1)) as unknown;
      const parsed = TeamReviewSchema.safeParse(json);
      if (parsed.success) return parsed.data;
    } catch {
      // Not readable as JSON: the comments still say what the reviewer thought.
    }
  }
  return null;
}

/** Work that ended before it was done. What is still being written may well be done in a moment. */
export const isGivenUp = ({ status }: Pick<MessageRecord, 'status'>): boolean =>
  status !== 'completed' && status !== 'streaming';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line that says what the team did, for the closed drawer. */
export function summarizeTeamwork(
  sections: TeamSectionView[],
  allReviews: TeamReviewView[],
  answered: boolean,
): string {
  const reviews = allReviews.filter((r) => !isGivenUp(r.message));
  if (sections.length > 0 && sections.every((s) => s.outcome === 'skipped')) {
    return answered ? 'One AI answered instead' : 'Only the plan was made';
  }
  const parts: string[] = [];
  const written = sections.filter((s) => s.outcome === 'written' || s.outcome === 'fixed').length;
  if (written > 0) parts.push(count(written, 'section', 'sections'));
  if (reviews.length > 0) {
    const gaps = reviews.reduce((n, r) => n + r.gaps.length, 0);
    const fixes = reviews.reduce((n, r) => n + r.fixes.length, 0);
    parts.push(count(reviews.length, 'review', 'reviews'));
    if (gaps > 0) parts.push(count(gaps, 'gap found', 'gaps found'));
    if (fixes > 0) parts.push(count(fixes, 'fix suggested', 'fixes suggested'));
  }
  return parts.join(', ');
}
