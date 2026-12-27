import type {
  MessageRecord,
  ProfileRecord,
  RunRecord,
  ThreadRecord,
} from '../../shared/types.js';
import type { ThreadSummaryRecord } from '../db/repo.js';
import { fenceTaggedBlock, fenceWithNonce } from './prompts.js';

export const USER_PROFILE_MAX_CHARS = 2000;
export const PROJECT_BRIEF_MAX_CHARS = 4000;
export const ROOM_BRIEF_MAX_CHARS = 6000;
export const DEFAULT_PARALLEL_REPLY_MAX_CHARS = 1600;
export const DEFAULT_TURN_ITEM_MAX_CHARS = 4000;
export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.75;

/**
 * Fast, deterministic token heuristic (~4 chars per token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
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

export interface CarryoverTurn {
  runId: string | null;
  startedAt: number;
  text: string;
}

/**
 * Formats a completed run using Tier 2 Consensus Carryover rules:
 * - `council`: ONLY user prompt + Final Synthesis (+ any user interjections).
 *   If synthesis is absent (e.g., degraded 2->1 downgrade), falls back to concise completed replies.
 * - `parallel`: user prompt + starred replies (if any), else concise replies (+ interjections).
 * - `relay`: user prompt + final completed relay step (+ interjections).
 * - `collaborate`: ONLY user prompt + converged final answer (+ interjections).
 */
export function formatRunForCarryover(
  run: RunRecord,
  runMessages: readonly MessageRecord[],
): string | null {
  const promptMsg =
    runMessages.find((m) => m.id === run.triggerMsgId) ??
    runMessages.find((m) => m.role === 'user' && m.kind === 'prompt');
  const interjections = runMessages.filter(
    (m) => m.role === 'user' && m.kind === 'interjection' && m.content.trim().length > 0,
  );
  const completedAssistant = runMessages.filter(
    (m) => m.role === 'assistant' && m.status === 'completed' && m.content.trim().length > 0,
  );

  const lines: string[] = [];
  if (promptMsg && promptMsg.content.trim().length > 0) {
    lines.push(`User: ${truncateHeadTail(promptMsg.content.trim(), DEFAULT_TURN_ITEM_MAX_CHARS)}`);
  }

  for (const interj of interjections) {
    lines.push(`User (steer): ${truncateHeadTail(interj.content.trim(), 1000)}`);
  }

  if (run.mode === 'council') {
    const syntheses = completedAssistant.filter((m) => m.kind === 'synthesis');
    const latestSynthesis = syntheses[syntheses.length - 1];
    if (latestSynthesis) {
      const label = latestSynthesis.agentId ? `Council Synthesis (${latestSynthesis.agentId})` : 'Council Synthesis';
      lines.push(`${label}: ${truncateHeadTail(latestSynthesis.content.trim(), DEFAULT_TURN_ITEM_MAX_CHARS)}`);
    } else {
      // Degraded council without synthesis: include concise completed replies
      const fallbackReplies = completedAssistant.filter((m) => m.kind === 'reply');
      for (const reply of fallbackReplies) {
        const who = reply.agentId ?? 'assistant';
        lines.push(`${who}: ${truncateHeadTail(reply.content.trim(), DEFAULT_PARALLEL_REPLY_MAX_CHARS)}`);
      }
    }
  } else if (run.mode === 'collaborate') {
    const converged = completedAssistant.filter((m) => m.kind === 'team_converge' || m.kind === 'synthesis');
    const latest = converged[converged.length - 1];
    if (latest) {
      const who = latest.agentId ?? 'assistant';
      lines.push(
        `Collaborate Final (${who}): ${truncateHeadTail(latest.content.trim(), DEFAULT_TURN_ITEM_MAX_CHARS)}`,
      );
    } else if (run.artifactMd && run.artifactMd.trim().length > 0) {
      lines.push(`Collaborate Artifact: ${truncateHeadTail(run.artifactMd.trim(), DEFAULT_TURN_ITEM_MAX_CHARS)}`);
    } else {
      const fallback = completedAssistant.filter((m) => m.kind === 'reply' || m.kind === 'subtask');
      for (const reply of fallback) {
        const who = reply.agentId ?? 'assistant';
        lines.push(`${who}: ${truncateHeadTail(reply.content.trim(), DEFAULT_PARALLEL_REPLY_MAX_CHARS)}`);
      }
    }
  } else if (run.mode === 'relay') {
    const steps = completedAssistant.filter((m) => m.kind === 'relay_step');
    const finalStep = steps[steps.length - 1];
    if (finalStep) {
      const rolePart = finalStep.stepRoleLabel ? ` [${finalStep.stepRoleLabel}]` : '';
      const who = finalStep.agentId ?? 'assistant';
      lines.push(
        `Relay Final (${who}${rolePart}): ${truncateHeadTail(finalStep.content.trim(), DEFAULT_TURN_ITEM_MAX_CHARS)}`,
      );
    }
  } else {
    // parallel mode: prefer starred replies if any exist in this run, else concise replies
    const replies = completedAssistant.filter((m) => m.kind === 'reply');
    const starred = replies.filter((m) => m.starred);
    const chosen = starred.length > 0 ? starred : replies;
    for (const reply of chosen) {
      const who = reply.agentId ?? 'assistant';
      const starTag = reply.starred ? ' ★' : '';
      lines.push(
        `${who}${starTag}: ${truncateHeadTail(reply.content.trim(), DEFAULT_PARALLEL_REPLY_MAX_CHARS)}`,
      );
    }
  }

  if (lines.length === 0) return null;
  return lines.join('\n');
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

  const turns: CarryoverTurn[] = [];
  const coveredUntilTimestamp =
    startIdx > 0 && orderedRuns[startIdx - 1]
      ? orderedRuns[startIdx - 1]!.startedAt
      : -1;

  for (let i = startIdx; i < orderedRuns.length; i++) {
    const run = orderedRuns[i];
    if (!run) continue;
    if (excludeRunId && run.id === excludeRunId) continue;
    if (
      run.status !== 'completed' &&
      run.status !== 'completed_degraded' &&
      run.status !== 'aborted' &&
      run.status !== 'interrupted'
    ) {
      continue;
    }

    const runMsgs = msgsByRun.get(run.id) ?? [];
    const formatted = formatRunForCarryover(run, runMsgs);
    if (formatted) {
      turns.push({
        runId: run.id,
        startedAt: run.startedAt,
        text: formatted,
      });
    }
  }

  // Include standalone messages not attached to any run (if newer than summary cutoff)
  for (const msg of orphanMessages) {
    if (msg.createdAt <= coveredUntilTimestamp) continue;
    const label = msg.role === 'user' ? 'User' : (msg.agentId ?? 'Assistant');
    turns.push({
      runId: null,
      startedAt: msg.createdAt,
      text: `${label}: ${truncateHeadTail(msg.content.trim(), DEFAULT_PARALLEL_REPLY_MAX_CHARS)}`,
    });
  }

  turns.sort((a, b) => a.startedAt - b.startedAt);
  return turns;
}

export interface AssembleThreadContextOptions {
  thread: ThreadRecord;
  userProfile?: ProfileRecord | null;
  projectProfile?: ProfileRecord | null;
  latestSummary?: ThreadSummaryRecord | null;
  runs: readonly RunRecord[];
  messages: readonly MessageRecord[];
  currentPrompt: string;
  currentRunId?: string;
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
 *   4. `<thread_summary>` (latest persisted structured summary, if present)
 *   5. Recent turns (Tier 2 Consensus Carryover, pruned oldest-first if exceeding remaining budget)
 *   6. Current user prompt + any `<peer_output>` / volatile blocks
 */
export function assembleThreadContext(opts: AssembleThreadContextOptions): AssembledContext {
  const staticSections: string[] = [];

  // 1. <user_profile>
  if (opts.thread.useUserProfile && opts.userProfile && opts.userProfile.contentMd.trim().length > 0) {
    const capped = truncateHeadTail(opts.userProfile.contentMd.trim(), USER_PROFILE_MAX_CHARS);
    staticSections.push(fenceTaggedBlock('user_profile', capped));
  }

  // 2. <project_brief>
  if (opts.thread.profileId && opts.projectProfile && opts.projectProfile.contentMd.trim().length > 0) {
    const capped = truncateHeadTail(opts.projectProfile.contentMd.trim(), PROJECT_BRIEF_MAX_CHARS);
    staticSections.push(
      fenceTaggedBlock('project_brief', capped, { name: opts.projectProfile.name }),
    );
  }

  // 3. <room_brief> — read-only, ALWAYS preserved & exempt from rolling compaction!
  if (opts.thread.briefMd && opts.thread.briefMd.trim().length > 0) {
    const capped = truncateHeadTail(opts.thread.briefMd.trim(), ROOM_BRIEF_MAX_CHARS);
    staticSections.push(
      fenceTaggedBlock('room_brief', capped, { readonly: 'true' }),
    );
  }

  // 4. <thread_summary>
  if (opts.latestSummary && opts.latestSummary.summaryText.trim().length > 0) {
    staticSections.push(
      fenceTaggedBlock('thread_summary', opts.latestSummary.summaryText.trim()),
    );
  }

  const staticText = staticSections.join('\n\n');
  const staticTokens = estimateTokens(staticText);

  // 6. Volatile section (Current Prompt + optional peer/relay/steer blocks)
  const volatileSections: string[] = [];
  if (opts.currentPrompt.trim().length > 0) {
    volatileSections.push(
      opts.nonce
        ? fenceWithNonce('current_prompt', opts.nonce, opts.currentPrompt.trim())
        : fenceTaggedBlock('current_prompt', opts.currentPrompt.trim()),
    );
  }
  if (opts.volatileBlocks && opts.volatileBlocks.length > 0) {
    for (const block of opts.volatileBlocks) {
      if (block.trim().length > 0) {
        volatileSections.push(block.trim());
      }
    }
  }
  const volatileText = volatileSections.join('\n\n');
  const volatileTokens = estimateTokens(volatileText);

  // 5. Recent turns (Tier 2 Consensus Carryover) fitted inside remaining budget
  const allTurns = buildCarryoverTurns({
    runs: opts.runs,
    messages: opts.messages,
    coversUntilRunId: opts.latestSummary?.coversUntilRunId ?? null,
    excludeRunId: opts.currentRunId ?? null,
  });

  const remainingBudget = Math.max(0, opts.budgetTokens - staticTokens - volatileTokens);
  const selectedNewestFirst: CarryoverTurn[] = [];
  let usedHistoryTokens = 0;

  for (let i = allTurns.length - 1; i >= 0; i--) {
    const turn = allTurns[i];
    if (!turn) continue;
    const turnTokens = estimateTokens(turn.text);
    if (usedHistoryTokens + turnTokens <= remainingBudget) {
      selectedNewestFirst.push(turn);
      usedHistoryTokens += turnTokens;
    } else {
      // Stop once we cannot fit older turns (preserve contiguous recent tail)
      break;
    }
  }

  const selectedTurns = selectedNewestFirst.reverse();
  const truncatedTurnsCount = allTurns.length - selectedTurns.length;

  const finalSections: string[] = [];
  if (staticText.length > 0) {
    finalSections.push(staticText);
  }
  if (selectedTurns.length > 0) {
    const historyBody = selectedTurns.map((t) => t.text).join('\n\n---\n\n');
    finalSections.push(fenceTaggedBlock('recent_turns', historyBody));
  }
  if (volatileText.length > 0) {
    finalSections.push(volatileText);
  }

  const prompt = finalSections.join('\n\n');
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
    historyTokens: usedHistoryTokens,
    volatileTokens,
    includedTurnsCount: selectedTurns.length,
    truncatedTurnsCount,
    needsCompaction:
      truncatedTurnsCount > 0 || shouldCompactThread(fullUncappedTokens, opts.budgetTokens),
    latestCoveredRunId: latestRunTurn?.runId ?? null,
  };
}
