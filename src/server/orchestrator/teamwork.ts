import type { Citation, ToolActivity } from '../../shared/access.js';
import { linkedOnes } from '../../shared/linked.js';
import {
  MAX_AGENTS_PER_RUN,
  type PlanDecision,
  type ProviderId,
  type TeamPlan,
  type TeamPlanSubtask,
  type TeamReview,
  type WorkItemRecord,
} from '../../shared/types.js';
import { agentName, promptName } from '../../shared/wording.js';
import { truncateHeadTail } from './context-budget.js';
import type { TeamNotes } from './team-notes.js';

/** Usually no shared text is trimmed below this, even when the budget is tiny. */
const MIN_SHARED_TEXT_CHARS = 1000;

/**
 * Fits texts that share one prompt into `maxTotalChars`. Everything stays whole while it
 * fits; past that, only the longest texts are trimmed, all to the same length. The one at
 * the index `whole` is left alone as long as there is room for some of each other text. `least`: no
 * text is cut below that.
 */
export function fitTexts(
  texts: readonly string[],
  maxTotalChars: number,
  whole = -1,
  least = MIN_SHARED_TEXT_CHARS,
): string[] {
  const total = texts.reduce((sum, t) => sum + t.length, 0);
  if (total <= maxTotalChars) return [...texts];

  const kept = texts[whole];
  if (kept !== undefined) {
    const others = texts.filter((_, i) => i !== whole);
    const room = maxTotalChars - kept.length;
    if (room >= others.reduce((sum, t) => sum + Math.min(t.length, least), 0)) {
      return fitTexts(others, room, -1, least).toSpliced(whole, 0, kept);
    }
  }

  const lengths = texts.map((t) => t.length).sort((a, b) => a - b);
  let left = Math.max(0, maxTotalChars);
  let cap = 0;
  for (let i = 0; i < lengths.length; i++) {
    cap = Math.floor(left / (lengths.length - i));
    if (lengths[i]! > cap) break;
    left -= lengths[i]!;
  }
  return texts.map((t) => truncateHeadTail(t, Math.max(cap, least)));
}

// =============================================================================
// Who gets which part
// =============================================================================

/** A plan may have a part for everyone, and at least three so that a pair can split work finely. */
export function maxTeamParts(participants: number): number {
  return Math.min(MAX_AGENTS_PER_RUN, Math.max(3, participants));
}

/** What each one is told to do in a team that nobody leads. */
const WHOLE_ANSWER = 'Answer the whole request yourself. The others do the same, and one of you joins the answers.';

/** Whether this part is an answer of its own and not a piece of one. */
export const answersWhole = ({ instructions }: Pick<WorkItemRecord, 'instructions'>): boolean =>
  instructions === WHOLE_ANSWER;

/** The app's plan when nobody may divide the work: everybody answers, and the answers become one. */
export function planWithoutLead(participants: readonly ProviderId[], prompt: string): TeamPlan {
  const [only, another] = participants;
  return {
    goal: prompt.slice(0, 240) || 'One answer',
    ...(another ? { execution: 'team' } : { execution: 'solo', soloAgent: only }),
    needsRevisionRound: false,
    successCriteria: ['One answer that takes what is right from each of them and says nothing twice'],
    subtasks: participants.map((owner, i) => ({
      id: `s${i + 1}`,
      title: `Answer of ${agentName(owner)}`,
      owner,
      role: 'Answer',
      instructions: WHOLE_ANSWER,
      dependsOn: [],
    })),
    sharedArtifactOutline: [],
  };
}

const MAX_TITLE_CHARS = 160;
const MAX_INSTRUCTIONS_CHARS = 4000;
const MAX_DEPENDENCIES = 8;
const MAX_FILES_PER_PART = 40;

/** Keeps `max` parts. The last of them also takes over what the lead planned beyond that. */
export function foldExtraParts(subtasks: readonly TeamPlanSubtask[], max: number): TeamPlanSubtask[] {
  const kept = subtasks.slice(0, max);
  const extra = subtasks.slice(max);
  const last = kept.at(-1);
  if (!last || extra.length === 0) return kept;

  const namesOf = (parts: readonly TeamPlanSubtask[]) =>
    new Set(parts.flatMap((part) => [normalizeRef(part.id), normalizeRef(part.title)]));
  const stays = namesOf(kept);
  const folded = namesOf(extra);
  const relink = (refs: readonly string[]) => [
    ...new Set(
      refs.map((ref) => {
        const key = normalizeRef(ref);
        return folded.has(key) && !stays.has(key) ? last.id : ref;
      }),
    ),
  ];
  const own = namesOf([last]);
  const orders = [last.instructions, ...extra.map((part) => `Also write "${part.title}": ${part.instructions}`)];
  const files = [...new Set([last, ...extra].flatMap((part) => part.files ?? []))].slice(0, MAX_FILES_PER_PART);
  const whole: TeamPlanSubtask = {
    ...last,
    ...(files.length > 0 ? { files } : {}),
    title: truncateHeadTail([last, ...extra].map((part) => part.title).join(' + '), MAX_TITLE_CHARS),
    instructions: truncateHeadTail(orders.join('\n\n'), MAX_INSTRUCTIONS_CHARS),
    dependsOn: relink([last, ...extra].flatMap((part) => part.dependsOn))
      .filter((ref) => !own.has(normalizeRef(ref)))
      .slice(0, MAX_DEPENDENCIES),
  };
  return kept.map((part) => (part === last ? whole : { ...part, dependsOn: relink(part.dependsOn) }));
}

export interface MovedPart {
  title: string;
  from: ProviderId;
  to: ProviderId;
}

/**
 * Leaves each spared agent the part with the shortest instructions and hands its other parts to
 * the takers with the fewest parts. Takers come in order of preference; a part that no taker can
 * do stays where it is.
 */
export function moveExtraParts(
  subtasks: readonly TeamPlanSubtask[],
  opts: {
    spared: readonly ProviderId[];
    takers: readonly ProviderId[];
    canReplace: (taker: ProviderId, owner: ProviderId, part: TeamPlanSubtask) => boolean;
  },
): { subtasks: TeamPlanSubtask[]; moved: MovedPart[] } {
  const next = [...subtasks];
  const moved: MovedPart[] = [];
  const partsOf = (id: ProviderId) => next.filter((s) => s.owner === id);
  for (const from of opts.spared) {
    const [, ...extra] = partsOf(from).sort((a, b) => a.instructions.length - b.instructions.length);
    for (const part of next.filter((s) => extra.includes(s))) {
      const able = opts.takers.filter((id) => opts.canReplace(id, from, part));
      if (able.length === 0) continue;
      const to = able.reduce((a, b) => (partsOf(b).length < partsOf(a).length ? b : a));
      next[next.indexOf(part)] = { ...part, owner: to };
      moved.push({ title: part.title, from, to });
    }
  }
  return { subtasks: next, moved };
}

/**
 * Hands parts that change files to agents that may do that. `able` comes in order of preference, and
 * the first of those with the fewest parts gets the next one.
 */
export function moveFileParts(
  subtasks: readonly TeamPlanSubtask[],
  able: readonly ProviderId[],
): { subtasks: TeamPlanSubtask[]; moved: MovedPart[] } {
  const next = [...subtasks];
  const moved: MovedPart[] = [];
  if (able.length === 0) return { subtasks: next, moved };
  const load = (id: ProviderId) => next.filter((s) => s.owner === id).length;
  for (const [index, part] of next.entries()) {
    if (!part.files?.length || able.includes(part.owner)) continue;
    const to = able.reduce((a, b) => (load(b) < load(a) ? b : a));
    next[index] = { ...part, owner: to };
    moved.push({ title: part.title, from: part.owner, to });
  }
  return { subtasks: next, moved };
}

// =============================================================================
// Subtask dependencies
// =============================================================================

export interface DependencyPlan {
  /** The subtasks with `dependsOn` reduced to the links that will be honoured. */
  subtasks: TeamPlanSubtask[];
  /** For each subtask, the indexes of the subtasks it waits for. Always acyclic. */
  inputs: number[][];
  /** For each subtask, a line per planned input that it can never receive. */
  unavailable: string[][];
  /** Short descriptions of every link that was dropped, for the user. */
  dropped: string[];
}

function normalizeRef(ref: string): string {
  return ref.trim().toLowerCase();
}

/**
 * Turns a plan's `dependsOn` lists into an acyclic graph. Unknown ids and self-references
 * are dropped, and each cycle is opened at its earliest subtask so the rest keep their order.
 */
export function resolveDependencies(subtasks: readonly TeamPlanSubtask[]): DependencyPlan {
  const unavailable: string[][] = subtasks.map(() => []);
  const dropped: string[] = [];

  const inputs = subtasks.map((subtask, self) => {
    const found = new Set<number>();
    for (const ref of subtask.dependsOn) {
      const key = normalizeRef(ref);
      const target = subtasks.findIndex(
        (other, i) =>
          i !== self && (normalizeRef(other.id) === key || normalizeRef(other.title) === key),
      );
      if (target >= 0) {
        found.add(target);
      } else if (key === normalizeRef(subtask.id)) {
        dropped.push(`${subtask.id} depends on itself`);
      } else {
        unavailable[self]!.push(`${ref}: no subtask with this id is part of the run.`);
        dropped.push(`${subtask.id} depends on unknown ${ref}`);
      }
    }
    return [...found];
  });

  const settled = new Set<number>();
  while (settled.size < subtasks.length) {
    const ready = inputs.flatMap((deps, i) =>
      !settled.has(i) && deps.every((d) => settled.has(d)) ? [i] : [],
    );
    if (ready.length > 0) {
      ready.forEach((i) => settled.add(i));
      continue;
    }
    // Every remaining subtask waits for another one, so following the links must loop.
    const path: number[] = [];
    let at = subtasks.findIndex((_, i) => !settled.has(i));
    while (!path.includes(at)) {
      path.push(at);
      at = inputs[at]!.find((d) => !settled.has(d))!;
    }
    const cycle = path.slice(path.indexOf(at));
    const first = Math.min(...cycle);
    const waitsFor = cycle[(cycle.indexOf(first) + 1) % cycle.length]!;
    inputs[first] = inputs[first]!.filter((d) => d !== waitsFor);
    const other = subtasks[waitsFor]!;
    unavailable[first]!.push(
      `${other.id} "${other.title}": it also waits for your subtask, so yours runs first.`,
    );
    dropped.push(`${subtasks[first]!.id} and ${other.id} depend on each other`);
  }

  return {
    subtasks: subtasks.map((subtask, i) => ({
      ...subtask,
      dependsOn: inputs[i]!.map((d) => subtasks[d]!.id),
    })),
    inputs,
    unavailable,
    dropped,
  };
}

/** Makes every subtask id unique, because the user's edits name subtasks by id. */
export function withUniqueIds(subtasks: readonly TeamPlanSubtask[]): TeamPlanSubtask[] {
  const taken = new Set<string>();
  return subtasks.map((subtask) => {
    let { id } = subtask;
    for (let n = 2; taken.has(normalizeRef(id)); n++) id = `${subtask.id.slice(0, 60)}-${n}`;
    taken.add(normalizeRef(id));
    return id === subtask.id ? subtask : { ...subtask, id };
  });
}

/** Makes every role unique, because a draft carries only the role of the part it belongs to. */
export function withUniqueRoles(subtasks: readonly TeamPlanSubtask[]): TeamPlanSubtask[] {
  const taken = new Set<string>();
  return subtasks.map((subtask) => {
    let { role } = subtask;
    for (let n = 2; taken.has(role); n++) role = `${subtask.role.slice(0, 76)} ${n}`;
    taken.add(role);
    return role === subtask.role ? subtask : { ...subtask, role };
  });
}

/** Subtask ids that the user's edits name but the plan does not have. */
export function unknownSubtaskIds(plan: TeamPlan, edits: PlanDecision): string[] {
  const known = new Set(plan.subtasks.map((s) => s.id));
  return [...Object.keys(edits.owners ?? {}), ...(edits.remove ?? [])].filter((id) => !known.has(id));
}

export interface EditedPlan {
  plan: TeamPlan;
  dependencies: DependencyPlan;
  /** Index in the original plan of every subtask that is still in the new one. */
  kept: number[];
}

/**
 * Applies the user's edits. A subtask no longer waits for one that was taken out; its owner is
 * told that this input will not come.
 */
export function editPlan(
  plan: TeamPlan,
  dependencies: DependencyPlan,
  edits: Pick<PlanDecision, 'owners' | 'remove'>,
): EditedPlan {
  const removed = new Set(edits.remove ?? []);
  const kept = plan.subtasks.flatMap((s, i) => (removed.has(s.id) ? [] : [i]));
  const inputs = kept.map((i) =>
    dependencies.inputs[i]!.map((dep) => kept.indexOf(dep)).filter((dep) => dep >= 0),
  );
  const unavailable = kept.map((i) => [
    ...dependencies.unavailable[i]!,
    ...dependencies.inputs[i]!.filter((dep) => !kept.includes(dep)).map((dep) => {
      const { id, title } = plan.subtasks[dep]!;
      return `${id} "${title}": the user took this subtask out of the plan.`;
    }),
  ]);
  const subtasks = kept.map((i, position) => {
    const subtask = plan.subtasks[i]!;
    return {
      ...subtask,
      owner: edits.owners?.[subtask.id] ?? subtask.owner,
      dependsOn: inputs[position]!.map((dep) => plan.subtasks[kept[dep]!]!.id),
    };
  });
  return {
    plan: { ...plan, subtasks },
    dependencies: { ...dependencies, subtasks, inputs, unavailable },
    kept,
  };
}

/** Why inputs of a subtask will not come, worked out again from the plan as the lead wrote it. */
export function unavailableInputs(
  written: TeamPlan,
  removed: string[],
  subtaskId: string,
): string[] {
  const resolved = resolveDependencies(withUniqueIds(written.subtasks));
  const { plan, dependencies } = editPlan({ ...written, subtasks: resolved.subtasks }, resolved, {
    remove: removed,
  });
  return dependencies.unavailable[plan.subtasks.findIndex((s) => s.id === subtaskId)] ?? [];
}

/** While a job waits for the owner, the time that is left for it stays the same. */
const MIN_LOOK_MS = 100;

/**
 * Runs one job per index, each as soon as its inputs have settled, so independent jobs
 * overlap. A job stops waiting `waitLimitMs` after the call and then runs without whatever
 * is still missing; `run` decides how to cope with that. `ownerMs` says how long a job has waited
 * for the owner so far, and by that time whoever needs it waits longer.
 */
export async function runInDependencyOrder<T>(opts: {
  inputs: readonly (readonly number[])[];
  waitLimitMs: number;
  ownerMs?: (index: number) => number;
  run: (index: number) => Promise<T>;
}): Promise<T[]> {
  const deadline = Date.now() + opts.waitLimitMs;
  const heldUp = (index: number): number =>
    Math.max(0, ...(opts.inputs[index] ?? []).map((input) => (opts.ownerMs?.(input) ?? 0) + heldUp(input)));
  const jobs = new Map<number, Promise<T>>();

  const start = (index: number): Promise<T> => {
    const existing = jobs.get(index);
    if (existing) return existing;
    const job = (async () => {
      const waitsFor = opts.inputs[index] ?? [];
      if (waitsFor.length > 0) {
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<void>((resolve) => {
          const look = (soonest: number): void => {
            const left = deadline + heldUp(index) - Date.now();
            if (left <= 0) resolve();
            else timer = setTimeout(() => look(MIN_LOOK_MS), Math.max(soonest, left));
          };
          look(0);
        });
        try {
          await Promise.race([Promise.all(waitsFor.map(start)), limit]);
        } finally {
          clearTimeout(timer);
        }
      }
      return opts.run(index);
    })();
    jobs.set(index, job);
    return job;
  };

  return Promise.all(opts.inputs.map((_, index) => start(index)));
}

// =============================================================================
// Reviews and patches
// =============================================================================

export interface TeamSection {
  item: WorkItemRecord;
  text: string;
  /** True once the owner rewrote the section in answer to the reviews. */
  revised?: boolean;
  /** Links the section's author found. */
  citations?: readonly Citation[];
  /** What the author used, and what became of its file changes. */
  activity?: readonly ToolActivity[];
  /** What the author wants teammates to know. */
  notes?: TeamNotes | null;
}

export interface TeamReviewEntry {
  agentId: ProviderId;
  /** Null when the structured trailer could not be read; `prose` still counts. */
  review: TeamReview | null;
  prose: string;
  /** Links the reviewer found. */
  citations?: readonly Citation[];
}

export interface AttributedPatch {
  reviewer: ProviderId;
  /** The section name exactly as the reviewer wrote it. */
  section: string;
  patch: string;
  /** The work item the patch belongs to, or null when the name matches none. */
  itemId: string | null;
}

function mentions(text: string, name: string): boolean {
  const needle = normalizeRef(name);
  if (needle.length < 2) return false;
  const haystack = text.toLowerCase();
  if (/[^\x00-\x7f]/.test(needle)) return haystack.includes(needle);
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`).test(haystack);
}

/** Sections a piece of review text names by subtask id or title, or failing that by owner. */
export function sectionsNamedIn(text: string, items: readonly WorkItemRecord[]): WorkItemRecord[] {
  const byName = items.filter(
    (item) =>
      (/[a-z]/i.test(item.subtaskId) && mentions(text, item.subtaskId)) ||
      mentions(text, item.title),
  );
  if (byName.length > 0) return byName;
  return items.filter(({ owner }) =>
    [agentName(owner), ...linkedOnes([owner]).map(promptName)].some((name) => mentions(text, name)),
  );
}

/** The one section a patch is meant for, or null when its name fits none or several. */
export function matchPatchSection(
  section: string,
  items: readonly WorkItemRecord[],
): WorkItemRecord | null {
  const key = normalizeRef(section);
  const exact = items.filter(
    (item) => normalizeRef(item.subtaskId) === key || normalizeRef(item.title) === key,
  );
  if (exact.length === 1) return exact[0]!;
  const named = sectionsNamedIn(section, items);
  if (named.length === 1) return named[0]!;
  if (named.length > 1) return null;
  const partial = items.filter((item) => key.length >= 4 && mentions(item.title, section));
  return partial.length === 1 ? partial[0]! : null;
}

export function attributePatches(
  reviews: readonly TeamReviewEntry[],
  items: readonly WorkItemRecord[],
): AttributedPatch[] {
  return reviews.flatMap(({ agentId, review }) =>
    (review?.patchedSections ?? []).map((p) => ({
      reviewer: agentId,
      section: p.section,
      patch: p.patch,
      itemId: matchPatchSection(p.section, items)?.id ?? null,
    })),
  );
}

/** `leftOut` names the subtasks the user removed, so nobody reports them as missing. */
export function formatTeamGoal(plan: TeamPlan, leftOut: readonly string[] = []): string {
  const list = (title: string, entries: readonly string[]) =>
    entries.length > 0 ? [`${title}:\n${entries.map((e) => `- ${e}`).join('\n')}`] : [];
  return [
    `Goal: ${plan.goal}`,
    ...list('Success criteria', plan.successCriteria),
    ...list('Planned outline', plan.sharedArtifactOutline),
    ...list('Left out because the user removed it from the plan', leftOut),
    ...list(
      'Questions the user did not answer, and what the team assumes instead',
      (plan.questions ?? []).map((q) => `${q.question} ${q.assumption || 'No assumption was made.'}`),
    ),
  ].join('\n\n');
}

/**
 * Renders one review for another agent, structured findings first. With `about`, it keeps
 * only what concerns that section: gaps that name just other sections are left out, and the
 * section's own patches are included. `withFiles` adds what was found in changed files.
 */
export function formatReview(
  entry: TeamReviewEntry,
  about?: {
    item: WorkItemRecord;
    items: readonly WorkItemRecord[];
    patches: readonly AttributedPatch[];
  },
  withFiles = false,
): string {
  const { review } = entry;
  const parts = [`Reviewer: ${agentName(entry.agentId)}`];
  if (review) {
    const gaps = about
      ? review.gaps.filter((gap) => {
          const named = sectionsNamedIn(gap, about.items);
          return named.length === 0 || named.some((item) => item.id === about.item.id);
        })
      : review.gaps;
    if (review.confidence !== undefined) parts.push(`Confidence: ${review.confidence}`);
    const elsewhere = about && gaps.length === 0 && review.gaps.length > 0;
    parts.push(
      `Critical gap: ${
        !review.criticalGap ? 'no' : elsewhere ? 'yes, in another section' : 'YES, this must be closed'
      }`,
    );
    if (gaps.length > 0) parts.push(`Gaps:\n${gaps.map((gap) => `- ${gap}`).join('\n')}`);
    const patches = about
      ? about.patches.filter((p) => p.reviewer === entry.agentId && p.itemId === about.item.id)
      : [];
    for (const p of patches) parts.push(`Proposed patch for your section:\n${p.patch}`);
    if (withFiles && review.files?.length) {
      parts.push(`Problems in files:\n${review.files.map((f) => `- ${f.path}: ${f.problem}`).join('\n')}`);
    }
  }
  const prose = entry.prose.trim();
  if (prose) parts.push(`Comments:\n${prose}`);
  return parts.join('\n\n');
}

function patchHeading(section: TeamSection, withIds: boolean): string {
  const id = withIds ? ` [${section.item.subtaskId}]` : '';
  return `${section.item.title} (${agentName(section.item.owner)})${id}`;
}

/**
 * Builds the shared artifact: one heading per section, then the review patches grouped by
 * section, each under its reviewer's name.
 */
export function assembleArtifact(
  sections: readonly TeamSection[],
  patches: readonly AttributedPatch[],
  opts: { forPrompt?: boolean } = {},
): string {
  const forPrompt = opts.forPrompt === true;
  const parts = sections
    .filter((s) => s.text.trim().length > 0)
    .map((s) => {
      const note = forPrompt && s.revised ? ' (revised after the reviews)' : '';
      return `## ${patchHeading(s, forPrompt)}${note}\n\n${s.text.trim()}`;
    });

  const groups: string[] = [];
  for (const section of sections) {
    const own = patches.filter((p) => p.itemId === section.item.id);
    if (own.length === 0) continue;
    const reviewers = new Set(own.map((p) => p.reviewer)).size;
    const conflict = reviewers > 1 ? ` - CONFLICT: ${reviewers} reviewers changed this section` : '';
    groups.push(
      [
        `### ${patchHeading(section, forPrompt)}${conflict}`,
        ...own.map((p) => `**${agentName(p.reviewer)}:**\n\n${p.patch}`),
      ].join('\n\n'),
    );
  }
  const unmatched = patches.filter((p) => p.itemId === null);
  if (unmatched.length > 0) {
    groups.push(
      [
        '### Patches that match no section',
        ...unmatched.map(
          (p) => `**${agentName(p.reviewer)}, for "${p.section}":**\n\n${p.patch}`,
        ),
      ].join('\n\n'),
    );
  }
  if (groups.length > 0) parts.push(`## Review patches\n\n${groups.join('\n\n')}`);
  return parts.join('\n\n').trim();
}
