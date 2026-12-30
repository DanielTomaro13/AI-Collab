import type { RunAccessSnapshot } from '../../shared/access.js';
import { CHANGE_LIMITS, type FileRef } from '../../shared/changes.js';
import type { MessageRecord, ProviderId, TeamReview, TokenUsage } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { createBlockFilter, parseBlocks } from '../changes/blocks.js';
import { plainPath } from '../changes/rules.js';
import type {
  ChangedSoFar,
  ChangeResult,
  ChangeRun,
  ChangeService,
  ChangeTurn,
  CopyProblem,
  Material,
  MaterialRequest,
} from '../changes/types.js';
import type { ProjectRecord } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { NO_CHANGE_KEPT } from './turn-sources.js';

/** With less time than this another round could only fail. */
export const MIN_ROUND_MS = 10_000;
const MIN_MATERIAL_CHARS = 500;
const MAX_FIT_ATTEMPTS = 5;
const MAX_FILES_NAMED = 3;

/** Stands for the folder of a copy that is not made yet, where only the rights of an agent matter. */
export const COPY_TO_COME = 'copy';

/** File texts stay out of the log, so an error is only named there. */
const nameOf = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * The copy of the project folder that the agents of one run read and suggest changes in. It is made
 * when the first of them needs it, all of them share it, and it can be made again after it was closed.
 * In a run without file changes it does nothing.
 */
export class RunCopy {
  private opening: Promise<ChangeRun | null> | null = null;
  private closing: Promise<void> | null = null;
  private run: ChangeRun | null = null;
  private ended = false;
  /** The last try brought no copy, so agents read the folder itself. */
  private failed = false;
  private readonly told = new Set<string>();

  constructor(
    private readonly deps: {
      service: ChangeService;
      runId: string;
      threadId: string;
      snapshot: RunAccessSnapshot | undefined;
      getProject: (id: string) => ProjectRecord | undefined;
      signal: AbortSignal;
      /** Tells the owner something in plain words. */
      tell: (message: string) => void;
      logger: Logger;
    },
  ) {}

  /** Changes were on in the conversation when the run began. */
  get isOn(): boolean {
    return this.deps.snapshot?.changes === true;
  }

  get isOpen(): boolean {
    return this.opening !== null || this.closing !== null;
  }

  /** The folder that agents read now, or null when there is no copy. */
  get dir(): string | null {
    return this.run?.dir ?? null;
  }

  /** The same, but taking for granted that a copy will be made when it was not tried yet. */
  get expectedDir(): string | null {
    if (this.run) return this.run.dir;
    return this.isOn && !this.failed ? COPY_TO_COME : null;
  }

  /** What waits for the owner. Empty while the copy is closed. */
  get changed(): ChangedSoFar[] {
    return this.run?.changed() ?? [];
  }

  /** Whether changed files wait for the owner, also while the copy is closed. */
  get hasChanges(): boolean {
    if (!this.isOn) return false;
    if (this.run) return this.run.changed().length > 0;
    return this.deps.service.list(this.deps.threadId).some((set) => set.status === 'open' && set.files.length > 0);
  }

  /** Never rejects. Without a copy the agents only read, and the owner is told why. */
  open(): Promise<ChangeRun | null> {
    if (this.ended && !this.opening) return Promise.resolve(null);
    this.opening ??= this.make().then((run) => {
      this.failed = run?.dir == null;
      return run;
    });
    return this.opening;
  }

  private async make(): Promise<ChangeRun | null> {
    await this.closing;
    const { service, runId, threadId, snapshot, getProject, signal, logger } = this.deps;
    const project = this.isOn && snapshot?.projectId ? getProject(snapshot.projectId) : undefined;
    if (!project || signal.aborted) return null;
    try {
      service.assertMayUse(threadId, project);
    } catch {
      this.tellOnce(`Changes to another folder still wait in this conversation, so the agents only read “${project.name}”.`);
      return null;
    }
    let problem: CopyProblem | null = 'failed';
    try {
      this.run = await service.openRun({ threadId, runId, project, signal });
      problem = this.run.problem;
    } catch (err) {
      if (signal.aborted) return null;
      logger.warn('project_copy_failed', { runId, error: nameOf(err) });
    }
    if (problem) this.tellOnce(describeCopyProblem(problem, project.name));
    return this.run;
  }

  /** Must be over before anybody hears that the run has ended or waits for the owner. */
  close(): Promise<void> {
    const { opening } = this;
    if (!opening) return this.closing ?? Promise.resolve();
    this.opening = null;
    const closing = opening
      .then((run) => {
        this.run = null;
        return run?.close();
      })
      .catch((err: unknown) =>
        this.deps.logger.warn('project_copy_not_removed', { runId: this.deps.runId, error: nameOf(err) }),
      )
      .finally(() => {
        if (this.closing === closing) this.closing = null;
      });
    this.closing = closing;
    return closing;
  }

  /** The same at the very end: an agent that is late cannot bring the copy back. */
  end(): Promise<void> {
    this.ended = true;
    return this.close();
  }

  startTurn(o: Parameters<ChangeRun['startTurn']>[0]): ChangeTurn | null {
    return this.run?.startTurn(o) ?? null;
  }

  /** What an agent is told about the files, within `maxBytes` when its CLI has a limit. */
  material(o: Omit<MaterialRequest, 'maxChars'>, maxBytes = Infinity): Material {
    let maxChars = Math.min(CHANGE_LIMITS.materialChars, maxBytes);
    try {
      for (let attempt = 0; this.run && attempt < MAX_FIT_ATTEMPTS && maxChars >= MIN_MATERIAL_CHARS; attempt += 1) {
        const material = this.run.material({ ...o, maxChars });
        const bytes = Buffer.byteLength(material.text);
        if (bytes <= maxBytes) return material;
        maxChars = Math.floor(maxChars * (maxBytes / bytes) * 0.95);
      }
    } catch (err) {
      this.deps.logger.warn('project_texts_failed', { runId: this.deps.runId, error: nameOf(err) });
    }
    return { text: '', whole: [] };
  }

  /** Places what fits. A problem never ends the answer; the owner reads about it. */
  async commit(turn: ChangeTurn, agent: ProviderId, signal: AbortSignal): Promise<ChangeResult> {
    let result: ChangeResult;
    try {
      result = await turn.commit();
    } catch (err) {
      this.deps.logger.warn('file_changes_failed', { runId: this.deps.runId, error: nameOf(err) });
      result = { changed: [], failed: [], activity: [], problem: 'failed' };
    }
    if (!result.problem) return result;
    if (!signal.aborted) this.deps.tell(describeChangeProblem(result.problem, agent));
    return { ...result, activity: [NO_CHANGE_KEPT] };
  }

  /** Keeps what a reviewer found with the files. `whole` are the versions that it was sent. */
  recordReview(agent: ProviderId, whole: readonly FileRef[], review: TeamReview): void {
    const more = [...review.gaps, ...review.patchedSections.map(({ section, patch }) => `${section}: ${patch}`)];
    const isUnexplained = review.criticalGap && more.length === 0 && !review.files?.length;
    this.run?.recordCheck({
      agent,
      whole,
      found: (review.files ?? []).map(({ path, problem }) => ({ path: plainPath(path), problem })),
      solved: (review.solvedFiles ?? []).map(plainPath),
      foundMore: isUnexplained ? [''] : more,
    });
  }

  /** The path as the changes know it, however a model wrote it down. */
  fileMeant(written: string): string {
    return this.run?.fileMeant(written) ?? plainPath(written);
  }

  private tellOnce(message: string): void {
    if (this.told.has(message)) return;
    this.told.add(message);
    this.deps.tell(message);
  }
}

function describeCopyProblem(problem: CopyProblem, folder: string): string {
  const only = 'so the agents only read this time and cannot suggest changes.';
  switch (problem) {
    case 'too_many_files':
    case 'too_much_data':
      return `“${folder}” is too big to copy, ${only}`;
    case 'folder_missing':
      return `“${folder}” cannot be found on the Mac right now, so nobody can suggest changes to it.`;
    case 'folder_closed':
      return `“${folder}” is closed for changes, ${only}`;
    case 'no_space':
      return `The Mac has no room left for a copy of “${folder}”, ${only}`;
    case 'stuck':
      return `The Mac stopped while it wrote files to “${folder}”, and that is not put right yet, ${only}`;
    case 'failed':
      return `“${folder}” could not be copied, ${only}`;
  }
}

function describeChangeProblem(problem: NonNullable<ChangeResult['problem']>, agent: ProviderId): string {
  const name = agentName(agent);
  switch (problem) {
    case 'too_many':
      return `${name} changed too much at once: ${CHANGE_LIMITS.files} files at most can wait for you. None of these changes were kept.`;
    case 'not_allowed':
      return `${name} may not change files any more, so its changes were not kept.`;
    case 'failed':
      return `The file changes of ${name} could not be kept. Try again.`;
  }
}

/** Some names, such as `__init__.py`, would be shown wrongly as Markdown. */
const shownPath = (path: string): string => (/[*_~`<>[\]\\]/.test(path) ? `\`${path.replaceAll('`', "'")}\`` : path);

function nameFiles(paths: readonly string[]): string {
  const unique = [...new Set(paths)].map(shownPath);
  const more = unique.length - MAX_FILES_NAMED;
  // One more name is not longer than saying that there is one.
  if (more <= 1) return unique.length > 1 ? `${unique.slice(0, -1).join(', ')} and ${unique.at(-1)}` : (unique[0] ?? '');
  return `${unique.slice(0, MAX_FILES_NAMED).join(', ')} and ${more} more files`;
}

/** The text of an answer that was nothing but changes. An empty one would count as no answer. */
export function describeResult({ changed, failed, problem }: ChangeResult): string {
  if (changed.length > 0) return `Changed ${nameFiles(changed)}.`;
  const named = failed.map(({ path }) => path).filter(Boolean);
  if (named.length > 0) {
    return `The ${new Set(named).size > 1 ? 'changes' : 'change'} to ${nameFiles(named)} did not fit, so nothing was changed.`;
  }
  return problem || failed.length > 0 ? 'The changes could not be used, so nothing was changed.' : '';
}

/** The answer of a further round follows the text of the ones before it. */
export function joinTexts(before: string, next: string): string {
  if (!before.trim()) return next;
  return next.trim() ? `${before.trimEnd()}\n\n${next.trimStart()}` : before;
}

/** A small model that is asked once more often begins with all that it has said before. It is not shown twice. */
export function joinRounds(before: string, next: string): string {
  const words = (text: string) => `${text.replace(/\s+/g, ' ').trim()} `;
  return words(next).startsWith(words(before)) ? next : joinTexts(before, next);
}

/** An agent may try its changes out while it thinks. They are left out there as well. */
export function withoutBlocks(rules: string): { push: (delta: string) => string; whole: (text: string) => string } {
  const mark = /@@\w+/.exec(rules)?.[0];
  if (!mark) return { push: (delta) => delta, whole: (text) => text };
  const filter = createBlockFilter(mark);
  return { push: (delta) => filter.push(delta), whole: (text) => parseBlocks(text, { mark, copyDir: '' }).shown };
}

/**
 * Which files an agent gets first: those of its part, those with an unsolved problem, and then what
 * others changed, because nobody checks their own work well.
 */
export function wantedFiles(changed: readonly ChangedSoFar[], agent: ProviderId, planned: readonly string[] = []): string[] {
  const rank = (file: ChangedSoFar): number =>
    file.findings.length > 0 ? 0 : file.by.some((by) => by.agent !== agent) ? 1 : 2;
  const inOrder = [...changed].sort((a, b) => rank(a) - rank(b));
  return [...new Set([...planned, ...inOrder.map(({ path }) => path)])];
}

/** What a later event says about the tokens replaces what an earlier one said. */
export function mergeUsage(before: TokenUsage, now: TokenUsage): TokenUsage {
  const said = Object.entries(now).filter(([, value]) => value !== undefined && value !== null);
  return { ...before, ...Object.fromEntries(said) };
}

/** Adds up what the rounds of one answer used. What no round reported stays unknown. */
export function addUsage(rounds: readonly TokenUsage[]): TokenUsage {
  const total: TokenUsage = {};
  for (const round of rounds) {
    for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'costUsd'] as const) {
      if (round[key] !== undefined) total[key] = (total[key] ?? 0) + round[key];
    }
  }
  return total;
}

/** The parts that a problem in one of `paths` goes back to: who changed the file, or whose file it was. */
export function partsOwning(
  paths: readonly string[],
  changed: readonly ChangedSoFar[],
  parts: ReadonlyArray<{ id: string; messageId: MessageRecord['id'] | null; owner: ProviderId; files: readonly string[] }>,
): Set<string> {
  const owning = new Set<string>();
  for (const path of new Set(paths.map(plainPath))) {
    const by = changed.find((file) => file.path === path)?.by ?? [];
    const wrote = parts.filter((part) => by.some((entry) => entry.messageId === part.messageId));
    const planned = parts.filter((part) => part.files.some((file) => plainPath(file) === path));
    const same = parts.filter((part) => by.some((entry) => entry.agent === part.owner));
    const [found = []] = [wrote, planned, same.slice(0, 1)].filter((list) => list.length > 0);
    for (const part of found) owning.add(part.id);
  }
  return owning;
}

/** Ends the wait when `signal` is aborted. The work itself goes on for others who wait for it. */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Error('Stopped'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
