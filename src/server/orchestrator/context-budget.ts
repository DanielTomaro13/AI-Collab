import { ERROR_CODES } from '../../shared/errors.js';
import {
  CritiqueVerdictSchema,
  type CritiqueVerdict,
  type MessageRecord,
  type ProfileRecord,
  type ProviderId,
  type RunRecord,
  type ThreadRecord,
} from '../../shared/types.js';
import { promptName } from '../../shared/wording.js';
import type { ThreadSummaryRecord } from '../db/repo.js';
import { knownGoesAlong } from '../memory/block.js';
import { withFinishedWork } from './finished-work.js';
import { fenceTaggedBlock, fenceWithNonce, sanitizeUntrustedModelOutput } from './prompts.js';
import { withoutEarlierParts } from './run-extras.js';
import { withMisfits } from './turn-sources.js';

export const USER_PROFILE_MAX_CHARS = 2000;
export const PROJECT_BRIEF_MAX_CHARS = 4000;
export const ROOM_BRIEF_MAX_CHARS = 6000;
/** Most text that a decision may add to the room brief at once. */
export const BRIEF_PATCH_MAX_CHARS = 2000;
export const THREAD_SUMMARY_MAX_CHARS = 8000;
/** Compact sizes, used only when a turn cannot be carried whole. */
export const DEFAULT_PARALLEL_REPLY_MAX_CHARS = 1600;
export const DEFAULT_TURN_ITEM_MAX_CHARS = 4000;
const STEER_MAX_CHARS = 1000;
/** Stands behind the name of an agent whose answer the user marked with a star. */
export const PREFERRED_NOTE = '(starred: the user prefers this answer)';
export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.75;
/** Most of the history room an oversized turn has to leave for the turns before it. */
const OLDER_TURNS_SHARE = 0.5;
/** Share of the history room that recent turns may keep when older ones are summarised. */
const KEPT_AFTER_COMPACTION_SHARE = 0.5;
const MIN_TURNS_KEPT_AFTER_COMPACTION = 2;
/**
 * Most transcript text sent in one summary request. Stays below 128 KB because Linux
 * limits a single command-line argument to that, and `agy` takes its prompt as one.
 */
export const COMPACTION_INPUT_MAX_CHARS = 120_000;
/** Requests one oversized turn may be spread over before its middle is left out. */
export const COMPACTION_MAX_PARTS = 4;
/** A shortened turn smaller than this says too little to be worth its place. */
const MIN_SHORTENED_TURN_CHARS = 400;
export const SECTION_SEPARATOR = '\n\n';
export const TURN_SEPARATOR = '\n\n---\n\n';
const CHARS_PER_TOKEN = 4;

/**
 * Fast, deterministic token heuristic (~4 chars per token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Returns true when estimated context tokens approach or exceed the configured budget
 * threshold (default 75%), signalling that background rolling compaction should run.
 */
export function shouldCompactThread(
  tokens: number,
  budget: number,
  thresholdRatio: number = DEFAULT_COMPACTION_THRESHOLD_RATIO,
): boolean {
  if (budget <= 0) return false;
  return tokens >= Math.floor(budget * thresholdRatio);
}

/**
 * Truncates verbose text keeping **75% head + 25% tail** so conclusions, recommendations,
 * and verdict trailers at the end of drafts are never sliced off.
 */
export function truncateHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;

  const sampleMarker = '\n\n[...truncated 0 chars...]\n\n';
  if (maxChars <= sampleMarker.length + 16) {
    return text.slice(0, maxChars);
  }

  // Compute exact omission count iteratively so total length never exceeds maxChars
  const approxAvailable = maxChars - sampleMarker.length - 8;
  const approxOmitted = Math.max(1, text.length - approxAvailable);
  const marker = `\n\n[...truncated ${approxOmitted} chars...]\n\n`;

  const available = Math.max(0, maxChars - marker.length);
  const headChars = Math.floor(available * 0.75);
  const tailChars = available - headChars;

  const actualOmitted = Math.max(1, text.length - headChars - tailChars);
  const finalMarker = `\n\n[...truncated ${actualOmitted} chars...]\n\n`;
  const finalAvailable = Math.max(0, maxChars - finalMarker.length);
  const finalHead = Math.floor(finalAvailable * 0.75);
  const finalTail = finalAvailable - finalHead;

  const head = text.slice(0, finalHead).trimEnd();
  const tail = finalTail > 0 ? text.slice(text.length - finalTail).trimStart() : '';

  return `${head}${finalMarker}${tail}`;
}

interface CarryoverItem {
  label: string;
  content: string;
  /** Size this item is cut to when its turn has to give way to others. */
  compactChars: number;
}

export interface CarryoverTurn {
  runId: string | null;
  startedAt: number;
  /** The whole turn. Only `assembleThreadContext` shortens turns, and only to fit the budget. */
  text: string;
  items: readonly CarryoverItem[];
  /** Several answers to one prompt, which together can crowd out the other turns. */
  sideBySide: boolean;
}

function renderItems(items: readonly CarryoverItem[], contents: readonly string[]): string {
  return items.map((item, i) => `${item.label}: ${contents[i] ?? ''}`).join('\n');
}

function makeTurn(runId: string | null, startedAt: number, items: CarryoverItem[], answers: number): CarryoverTurn {
  return {
    runId,
    startedAt,
    text: renderItems(items, items.map((item) => item.content)),
    items,
    sideBySide: answers > 1,
  };
}

function readRanking(message: MessageRecord): CritiqueVerdict | null {
  if (message.kind !== 'critique') return null;
  try {
    return CritiqueVerdictSchema.safeParse(JSON.parse(message.parsedVerdictJson ?? 'null')).data ?? null;
  } catch {
    return null;
  }
}

/**
 * Selects what a completed run contributes to later turns (Tier 2 Consensus Carryover):
 * - `council`: ONLY user prompt + Final Synthesis (+ any user interjections). One that only talks
 *   about the drafts brings along the work of the one before it, or else the best draft.
 *   If synthesis is absent (e.g., degraded 2->1 downgrade), falls back to completed replies.
 * - `parallel`: user prompt + all replies, starred ones marked as preferred (+ interjections).
 * - `relay`: user prompt + final completed relay step (+ interjections). When the last step did not
 *   finish, all completed steps, because the one before it may only be remarks about a draft.
 * - `collaborate`: ONLY user prompt + converged final answer (+ interjections).
 */
function buildRunTurn(run: RunRecord, runMessages: readonly MessageRecord[]): CarryoverTurn | null {
  const promptMsg =
    runMessages.find((m) => m.id === run.triggerMsgId) ??
    runMessages.find((m) => m.role === 'user' && m.kind === 'prompt');
  const interjections = runMessages.filter(
    (m) => m.role === 'user' && m.kind === 'interjection' && m.content.trim().length > 0,
  );
  const completedAssistant = runMessages.filter(
    (m) => m.role === 'assistant' && m.status === 'completed' && m.content.trim().length > 0,
  );

  const items: CarryoverItem[] = [];
  const add = (label: string, content: string, compactChars = DEFAULT_TURN_ITEM_MAX_CHARS) =>
    items.push({ label, content: content.trim(), compactChars });
  let answers = 0;
  const addReplies = (replies: readonly MessageRecord[]) => {
    answers = replies.length;
    for (const reply of replies) {
      add(
        `${promptName(reply.agentId ?? 'assistant')}${reply.starred ? ` ${PREFERRED_NOTE}` : ''}`,
        withMisfits(reply.content, reply.activity),
        answers > 1 && !reply.starred ? DEFAULT_PARALLEL_REPLY_MAX_CHARS : DEFAULT_TURN_ITEM_MAX_CHARS,
      );
    }
  };

  if (promptMsg && promptMsg.content.trim().length > 0) add('User', promptMsg.content);
  for (const interj of interjections) add('User (steer)', interj.content, STEER_MAX_CHARS);

  if (run.mode === 'council') {
    const [latestSynthesis, previousSynthesis] = completedAssistant.filter((m) => m.kind === 'synthesis').reverse();
    if (latestSynthesis) {
      const drafts = new Map<ProviderId, { agentId: ProviderId; content: string }>();
      for (const { kind, agentId, content } of completedAssistant) {
        if (kind === 'reply' && agentId) drafts.set(agentId, { agentId, content });
      }
      add(
        latestSynthesis.agentId ? `Council Synthesis (${promptName(latestSynthesis.agentId)})` : 'Council Synthesis',
        withFinishedWork(latestSynthesis.content, {
          request: [promptMsg, ...interjections].map((m) => m?.content ?? '').join('\n'),
          drafts: [...drafts.values()],
          verdicts: completedAssistant.map(readRanking),
          previous: previousSynthesis?.content,
        }),
      );
    } else {
      addReplies(completedAssistant.filter((m) => m.kind === 'reply'));
    }
  } else if (run.mode === 'collaborate') {
    const latest = completedAssistant
      .filter((m) => m.kind === 'team_converge' || m.kind === 'synthesis')
      .at(-1);
    if (latest) {
      add(`Collaborate Final (${promptName(latest.agentId ?? 'assistant')})`, latest.content);
    } else if (run.artifactMd && run.artifactMd.trim().length > 0) {
      // One agent did the work alone, and its answer became the work of the team.
      const text = run.artifactMd.trim();
      const alone = completedAssistant.filter((m) => m.kind === 'reply' && m.content.trim() === text).at(-1);
      add('Collaborate Artifact', withMisfits(text, alone?.activity));
    } else {
      addReplies(completedAssistant.filter((m) => m.kind === 'reply' || m.kind === 'subtask'));
    }
  } else if (run.mode === 'relay') {
    const steps = completedAssistant.filter((m) => m.kind === 'relay_step');
    const finalStep = steps.at(-1);
    const wasCutShort = runMessages.filter((m) => m.kind === 'relay_step').at(-1) !== finalStep;
    for (const step of wasCutShort ? steps : steps.slice(-1)) {
      const rolePart = step.stepRoleLabel ? ` [${step.stepRoleLabel}]` : '';
      add(`Relay ${step === finalStep ? 'Final' : 'Step'} (${promptName(step.agentId ?? 'assistant')}${rolePart})`, step.content);
    }
  } else {
    addReplies(completedAssistant.filter((m) => m.kind === 'reply'));
  }

  // Whoever is asked to go on needs what was asked, and how far it came. The files are still in the workspace.
  const last = runMessages.findLast((m) => m.role === 'assistant');
  if (last?.errorCode === ERROR_CODES.MACHINE_ENDED) {
    add(`${promptName(last.agentId ?? 'assistant')}, stopped before the end`, last.content.trim() || '(It had written nothing yet.)');
  }

  return items.length > 0 ? makeTurn(run.id, run.startedAt, items, answers) : null;
}

/** Full, unshortened carryover text of a run, or null when it contributes nothing. */
export function formatRunForCarryover(
  run: RunRecord,
  runMessages: readonly MessageRecord[],
): string | null {
  return buildRunTurn(run, runMessages)?.text ?? null;
}

/**
 * Extracts chronologically ordered Tier 2 carryover turns for a thread, skipping runs
 * already covered by `coversUntilRunId` and excluding `excludeRunId` (e.g. active run).
 */
export function buildCarryoverTurns(opts: {
  runs: readonly RunRecord[];
  messages: readonly MessageRecord[];
  coversUntilRunId?: string | null;
  excludeRunId?: string | null;
}): CarryoverTurn[] {
  const { runs, messages, coversUntilRunId, excludeRunId } = opts;

  // Sort runs chronologically ascending
  const orderedRuns = [...runs].sort((a, b) => a.startedAt - b.startedAt);

  // Determine cutoff index if a summary already covers up to `coversUntilRunId`
  let startIdx = 0;
  if (coversUntilRunId) {
    const idx = orderedRuns.findIndex((r) => r.id === coversUntilRunId);
    if (idx !== -1) {
      startIdx = idx + 1;
    }
  }

  const msgsByRun = new Map<string, MessageRecord[]>();
  const orphanMessages: MessageRecord[] = [];
  for (const msg of messages) {
    if (msg.runId) {
      const bucket = msgsByRun.get(msg.runId);
      if (bucket) {
        bucket.push(msg);
      } else {
        msgsByRun.set(msg.runId, [msg]);
      }
    } else if (msg.status === 'completed' && msg.content.trim().length > 0) {
      orphanMessages.push(msg);
    }
  }

  const counted = new Set(withoutEarlierParts(orderedRuns.filter((r) => r.id !== excludeRunId)).map((r) => r.id));
  const leftOut = new Set(orderedRuns.map((r) => r.id).filter((id) => id !== excludeRunId && !counted.has(id)));
  /** The question of a workflow is stored with its first part. It comes along with the part that counts. */
  const takeLeftOutQuestion = (run: RunRecord): MessageRecord[] => {
    const question = messages.find((m) => m.id === run.triggerMsgId);
    // Once for all runs that answer it.
    return question?.runId && leftOut.delete(question.runId) ? [question] : [];
  };

  const turns: CarryoverTurn[] = [];
  const coveredUntilTimestamp =
    startIdx > 0 && orderedRuns[startIdx - 1]
      ? orderedRuns[startIdx - 1]!.startedAt
      : -1;

  for (let i = startIdx; i < orderedRuns.length; i++) {
    const run = orderedRuns[i];
    if (!run || !counted.has(run.id)) continue;
    if (
      run.status !== 'completed' &&
      run.status !== 'completed_degraded' &&
      run.status !== 'aborted' &&
      run.status !== 'interrupted' &&
      run.status !== 'failed'
    ) {
      continue;
    }

    const turn = buildRunTurn(run, [...takeLeftOutQuestion(run), ...(msgsByRun.get(run.id) ?? [])]);
    // A failed run counts once a retry has brought an answer.
    const isAnswered = turn?.items.some((item) => !item.label.startsWith('User'));
    if (turn && (isAnswered || run.status !== 'failed')) turns.push(turn);
  }

  // Include standalone messages not attached to any run (if newer than summary cutoff)
  for (const msg of orphanMessages) {
    if (msg.createdAt <= coveredUntilTimestamp) continue;
    const label = msg.role === 'user' ? 'User' : promptName(msg.agentId ?? 'Assistant');
    const item = { label, content: msg.content.trim(), compactChars: DEFAULT_TURN_ITEM_MAX_CHARS };
    turns.push(makeTurn(null, msg.createdAt, [item], 1));
  }

  turns.sort((a, b) => a.startedAt - b.startedAt);
  return turns;
}

/** Shortens the longest items of a turn, and only those, until the turn fits `maxChars`. */
export function shortenTurn(turn: CarryoverTurn, maxChars: number): string {
  const labels = renderItems(turn.items, []).length;
  let room = maxChars - labels;
  let itemCap = 0;
  const lengths = turn.items.map((item) => item.content.length).sort((a, b) => a - b);
  for (const [i, length] of lengths.entries()) {
    itemCap = Math.max(0, Math.floor(room / (lengths.length - i)));
    if (length > itemCap) break;
    room -= length;
  }
  return renderItems(
    turn.items,
    turn.items.map((item) => truncateHeadTail(item.content, itemCap)),
  );
}

function compactLength(turn: CarryoverTurn): number {
  const labels = renderItems(turn.items, []).length;
  return turn.items.reduce((sum, item) => sum + Math.min(item.content.length, item.compactChars), labels);
}

/**
 * Fits the newest turns into `maxChars`. Turns are carried whole, newest first, while they
 * fit. A turn that does not fit, or side-by-side answers that would take the room other
 * turns need, are shortened but keep at least their compact size where possible. Older
 * turns that no longer fit are left out.
 */
export function fitTurns(turns: readonly CarryoverTurn[], maxChars: number): string[] {
  const olderCompact: number[] = [];
  let sum = 0;
  for (const turn of turns) {
    olderCompact.push(sum);
    sum += compactLength(turn) + TURN_SEPARATOR.length;
  }

  const fitted: string[] = [];
  let remaining = maxChars;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    const room = remaining - (fitted.length > 0 ? TURN_SEPARATOR.length : 0);
    const shared = room - Math.min(olderCompact[i]!, Math.floor(maxChars * OLDER_TURNS_SHARE));

    let text = turn.text.length <= (turn.sideBySide ? shared : room) ? sanitizeUntrustedModelOutput(turn.text) : null;
    if (text === null || text.length > room) {
      const target = Math.max(shared, Math.min(compactLength(turn), room));
      if (target < Math.min(MIN_SHORTENED_TURN_CHARS, turn.text.length)) break;
      let size = target;
      text = sanitizeUntrustedModelOutput(shortenTurn(turn, size));
      // How much escaping adds depends on where the text is cut. It never doubles the length,
      // so taking off half of the excess at a time does not remove more than needed.
      while (text.length > target && size > 0) {
        size = Math.max(0, size - Math.ceil((text.length - target) / 2));
        text = sanitizeUntrustedModelOutput(shortenTurn(turn, size));
      }
      if (text.length > room) break;
    }
    fitted.unshift(text);
    remaining = room - text.length;
  }
  return fitted;
}

/**
 * Picks the oldest turns for the next rolling summary. The newest turns stay verbatim as
 * long as they fit in half of `historyTokens`, so a summary never replaces more than it
 * has to. The last picked turn always belongs to a run, which marks how far it reaches.
 */
export function selectTurnsForCompaction(
  turns: readonly CarryoverTurn[],
  historyTokens: number,
): CarryoverTurn[] {
  const keepChars = historyTokens * CHARS_PER_TOKEN * KEPT_AFTER_COMPACTION_SHARE;
  let keepFrom = turns.length;
  let kept = 0;
  while (keepFrom > 0) {
    kept += turns[keepFrom - 1]!.text.length;
    if (turns.length - keepFrom >= MIN_TURNS_KEPT_AFTER_COMPACTION && kept > keepChars) break;
    keepFrom -= 1;
  }

  const picked: CarryoverTurn[] = [];
  let size = 0;
  for (const turn of turns.slice(0, keepFrom)) {
    size += turn.text.length;
    if (picked.length > 0 && size > COMPACTION_INPUT_MAX_CHARS) break;
    picked.push(turn);
  }
  while (picked.length > 0 && picked.at(-1)!.runId === null) picked.pop();
  return picked;
}

/** What every turn in a conversation gets to know. */
export interface NoteSources {
  thread: ThreadRecord;
  userProfile?: ProfileRecord | null;
  projectProfile?: ProfileRecord | null;
  latestSummary?: ThreadSummaryRecord | null;
}

export interface ContextNote {
  what: 'user' | 'project' | 'brief' | 'summary';
  text: string;
  fence: (text: string) => string;
}

/** The notes in the order in which they stand, each at its usual most. */
export function notesOf({ thread, userProfile, projectProfile, latestSummary }: NoteSources): ContextNote[] {
  const notes: ContextNote[] = [];
  const known = knownGoesAlong(thread);
  const add = (
    what: ContextNote['what'],
    text: string | undefined,
    maxChars: number,
    fence: ContextNote['fence'],
  ): void => {
    if (text?.trim()) notes.push({ what, text: truncateHeadTail(text.trim(), maxChars), fence });
  };
  if (known.owner) {
    add('user', userProfile?.contentMd, USER_PROFILE_MAX_CHARS, (text) => fenceTaggedBlock('user_profile', text));
  }
  if (known.project && projectProfile) {
    const { name, contentMd } = projectProfile;
    add('project', contentMd, PROJECT_BRIEF_MAX_CHARS, (text) => fenceTaggedBlock('project_brief', text, { name }));
  }
  // Parts of it can come from a model, through a decision.
  add('brief', thread.briefMd, ROOM_BRIEF_MAX_CHARS, (text) =>
    fenceTaggedBlock('room_brief', text, { readonly: 'true' }, { sanitizeUntrusted: true }),
  );
  add('summary', latestSummary?.summaryText, THREAD_SUMMARY_MAX_CHARS, (text) => fenceTaggedBlock('thread_summary', text));
  return notes;
}

export const fenceQuestion = (question: string, nonce?: string): string =>
  nonce ? fenceWithNonce('current_prompt', nonce, question.trim()) : fenceTaggedBlock('current_prompt', question.trim());

export interface AssembleThreadContextOptions extends NoteSources {
  runs: readonly RunRecord[];
  messages: readonly MessageRecord[];
  currentPrompt: string;
  currentRunId?: string;
  /** Files that the user added to this conversation, each in a block of its own. */
  fileBlocks?: readonly string[];
  /** Additional volatile blocks appended after the current prompt (e.g., `<peer_output>`). */
  volatileBlocks?: readonly string[];
  budgetTokens: number;
  /** When set, fence the current user prompt with this per-run nonce. */
  nonce?: string;
}

export interface AssembledContext {
  prompt: string;
  estimatedTokens: number;
  staticTokens: number;
  historyTokens: number;
  volatileTokens: number;
  includedTurnsCount: number;
  truncatedTurnsCount: number;
  needsCompaction: boolean;
  latestCoveredRunId: string | null;
}

/**
 * Assembles context in **cache-friendly static-to-volatile order**:
 *   1. `<user_profile>` (if enabled, capped at 2,000 chars)
 *   2. `<project_brief>` (if selected, capped at 4,000 chars)
 *   3. `<room_brief>` (read-only `thread.briefMd`, capped at 6,000 chars, EXEMPT from compaction)
 *   4. `<thread_summary>` (latest persisted structured summary, if present, capped at 8,000 chars)
 *   5. `<attached_file>` blocks, EXEMPT from compaction (`attached-files.ts` keeps them small enough)
 *   6. Recent turns (Tier 2 Consensus Carryover, whole while they fit the remaining budget,
 *      shortened then dropped oldest-first when they do not)
 *   7. Current user prompt + any `<peer_output>` / volatile blocks
 */
export function assembleThreadContext(opts: AssembleThreadContextOptions): AssembledContext {
  // 1. to 4. The room brief is read-only, ALWAYS preserved & exempt from rolling compaction!
  const staticSections = notesOf(opts).map(({ text, fence }) => fence(text));

  // 5. <attached_file>
  staticSections.push(...(opts.fileBlocks ?? []));

  const staticText = staticSections.join(SECTION_SEPARATOR);
  const staticTokens = estimateTokens(staticText);

  // 7. Volatile section (Current Prompt + optional peer/relay/steer blocks)
  const volatileSections: string[] = [];
  if (opts.currentPrompt.trim().length > 0) {
    volatileSections.push(fenceQuestion(opts.currentPrompt, opts.nonce));
  }
  if (opts.volatileBlocks && opts.volatileBlocks.length > 0) {
    for (const block of opts.volatileBlocks) {
      if (block.trim().length > 0) {
        volatileSections.push(block.trim());
      }
    }
  }
  const volatileText = volatileSections.join(SECTION_SEPARATOR);
  const volatileTokens = estimateTokens(volatileText);

  // 6. Recent turns (Tier 2 Consensus Carryover) fitted inside remaining budget
  const allTurns = buildCarryoverTurns({
    runs: opts.runs,
    messages: opts.messages,
    coversUntilRunId: opts.latestSummary?.coversUntilRunId ?? null,
    excludeRunId: opts.currentRunId ?? null,
  });

  const surrounding = [staticText, fenceTaggedBlock('recent_turns', ''), volatileText]
    .filter((section) => section.length > 0)
    .join(SECTION_SEPARATOR).length;
  const historyChars = opts.budgetTokens * CHARS_PER_TOKEN - surrounding;
  const selectedTurns = fitTurns(allTurns, historyChars);
  const historyBody = selectedTurns.join(TURN_SEPARATOR);
  const truncatedTurnsCount = allTurns.length - selectedTurns.length;

  const finalSections: string[] = [];
  if (staticText.length > 0) {
    finalSections.push(staticText);
  }
  if (selectedTurns.length > 0) {
    finalSections.push(fenceTaggedBlock('recent_turns', historyBody));
  }
  if (volatileText.length > 0) {
    finalSections.push(volatileText);
  }

  const prompt = finalSections.join(SECTION_SEPARATOR);
  const totalTokens = estimateTokens(prompt);
  const fullUncappedTokens =
    staticTokens +
    volatileTokens +
    allTurns.reduce((sum, t) => sum + estimateTokens(t.text), 0);

  const latestRunTurn = [...allTurns].reverse().find((t) => t.runId !== null);

  return {
    prompt,
    estimatedTokens: totalTokens,
    staticTokens,
    historyTokens: estimateTokens(historyBody),
    volatileTokens,
    includedTurnsCount: selectedTurns.length,
    truncatedTurnsCount,
    needsCompaction:
      truncatedTurnsCount > 0 || shouldCompactThread(fullUncappedTokens, opts.budgetTokens),
    latestCoveredRunId: latestRunTurn?.runId ?? null,
  };
}
