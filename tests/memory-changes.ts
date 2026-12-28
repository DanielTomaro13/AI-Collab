import fs from 'node:fs';
import path from 'node:path';
import { changeRulesFor, createBlockFilter, newMark, parseBlocks } from '../src/server/changes/blocks.js';
import { diffText, digestOf } from '../src/server/changes/lines.js';
import { buildFollowUp, buildMaterial, canTryAgain } from '../src/server/changes/material.js';
import { NO_CHANGES } from '../src/server/changes/none.js';
import { placeBlocks } from '../src/server/changes/place.js';
import { pathProblem, textProblem } from '../src/server/changes/rules.js';
import type {
  Block,
  ChangedSoFar,
  ChangeResult,
  ChangeRun,
  ChangeService,
  CopyProblem,
} from '../src/server/changes/types.js';
import type { ChangeSet, FileProblem, FileRef } from '../src/shared/changes.js';
import { CHANGE_LIMITS } from '../src/shared/changes.js';

interface Change {
  before: string | null;
  after: string | null;
  by: ChangedSoFar['by'];
  /** With the version that the problem was found in. */
  findings: Array<ChangedSoFar['findings'][number] & { digest: string | undefined }>;
}

type Check = Parameters<ChangeRun['recordCheck']>[0];

/** File changes without a database: the copy is a real folder, what waits is kept in memory. */
export class MemoryChanges implements ChangeService {
  /** By conversation and path. */
  readonly waiting = new Map<string, Map<string, Change>>();
  /** What happened, in order. */
  readonly log: string[] = [];
  readonly checks: Check[] = [];
  openCopies = 0;
  /** The next copies cannot be made. */
  problem: CopyProblem | null = null;
  /** Awaited before a copy is ready. */
  beforeOpen: () => Promise<void> | void = () => {};
  beforeCommit: () => Promise<void> | void = () => {};
  /** Thrown away changes of the next answers. */
  refuse: ChangeResult['problem'] = null;

  constructor(private readonly copiesDir: string) {}

  textOf(threadId: string, file: string): string | null | undefined {
    return this.waiting.get(threadId)?.get(file)?.after;
  }

  async openRun(o: Parameters<ChangeService['openRun']>[0]): Promise<ChangeRun> {
    this.log.push('open');
    await this.beforeOpen();
    o.signal.throwIfAborted();
    const { problem } = this;
    const dir = problem ? null : path.join(this.copiesDir, o.runId, String(this.log.length));
    const changes = this.waiting.get(o.threadId) ?? new Map<string, Change>();
    this.waiting.set(o.threadId, changes);
    if (dir) {
      this.openCopies += 1;
      fs.cpSync(o.project.path, dir, { recursive: true });
      for (const [file, { after }] of changes) write(dir, file, after);
    }
    return this.runIn(dir, problem, changes);
  }

  private runIn(dir: string | null, problem: CopyProblem | null, changes: Map<string, Change>): ChangeRun {
    const read = (file: string): string | null => {
      if (!dir || pathProblem(file, { files: new Map(), notCopied: [] })) return null;
      try {
        return fs.readFileSync(path.join(dir, file), 'utf8');
      } catch {
        return null;
      }
    };
    const all = () => [...changes].map(([file, change]) => ({ path: file, kind: kindOf(change), ...change }));
    const digest = (file: string) => {
      const change = changes.get(file);
      return change && digestOf(file, change.before, change.after);
    };
    let open = dir !== null;
    return {
      dir,
      problem,
      changed: () => all().map(({ before: _before, after: _after, findings, ...change }) => ({
          ...change,
          findings: findings.map(({ agent, problem: what }) => ({ agent, problem: what })),
        })),
      material: (o) =>
        buildMaterial({ ...o, changed: all(), files: dir ? listFiles(dir) : [], read, diffText, digestOf }),
      recordCheck: (check) => {
        this.checks.push(check);
        for (const { path: file, problem: what } of check.found) {
          changes.get(file)?.findings.push({ agent: check.agent, problem: what, digest: digest(file) });
        }
        // Only an agent that got a later version whole, and did not write it, can say that it is good.
        for (const file of check.solved) {
          const change = changes.get(file);
          if (!change || change.by.some(({ agent }) => agent === check.agent)) continue;
          if (!check.whole.some((ref) => isSame(ref, file, digest(file)))) continue;
          change.findings = change.findings.filter((finding) => finding.digest === digest(file));
        }
      },
      close: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (!open) return;
        open = false;
        this.openCopies -= 1;
        this.log.push('close');
        fs.rmSync(dir!, { recursive: true, force: true });
      },
      startTurn: ({ messageId, agent, changes: mayChange, asText, may }) => {
        const mark = newMark();
        let filter = createBlockFilter(mark);
        const placed = new Map<string, { before: string | null; after: string | null }>();
        let failed: FileProblem[] = [];
        let opened = false;
        let tried = false;
        let tooMany = false;
        const now = (file: string) => (placed.has(file) ? placed.get(file)!.after : read(file));
        return {
          rules: changeRulesFor({ mark, changes: mayChange, asText }),
          show: (delta) => filter.push(delta),
          take: (text) => {
            filter = createBlockFilter(mark);
            const parsed = parseBlocks(text, { mark, copyDir: dir ?? '' });
            tooMany ||= parsed.tooMany;
            const result = placeBlocks(mayChange ? parsed.blocks : [], {
              read: (file) => {
                const found = now(file);
                return found === null ? null : { path: file, text: found };
              },
              problemOf: (file, after) =>
                pathProblem(file, { files: new Map(dir ? listFiles(dir).map((f) => [f, { mode: 0o644 }]) : []), notCopied: [] }) ??
                (after === null ? null : textProblem(after, this.copiesDir)),
              changedSince: () => false,
            });
            const wrong: Array<FileProblem & { block: Block | null }> = [
              ...result.failed,
              ...(mayChange ? parsed.broken.map((problem_) => ({ ...problem_, block: null })) : []),
            ];
            for (const { path: file, before, after } of result.files) {
              placed.set(file, { before: placed.get(file)?.before ?? before, after });
            }
            const fixed = new Set(result.files.map((file) => file.path));
            failed = [...failed.filter((f) => !fixed.has(f.path) && !wrong.some((w) => w.path === f.path)), ...wrong];
            const opens = asText && !opened ? parsed.opens : [];
            const again = !tried && canTryAgain(wrong);
            opened ||= opens.length > 0;
            tried ||= again;
            if (!again && opens.length === 0) return { shown: parsed.shown, followUp: null };
            const followUp = buildFollowUp({
              mark,
              asText,
              answer: text,
              failed: again ? wrong : [],
              opens,
              read: now,
              maxChars: CHANGE_LIMITS.materialChars,
            });
            return { shown: parsed.shown, followUp };
          },
          commit: async () => {
            await this.beforeCommit();
            const nothing = (why: ChangeResult['problem']): ChangeResult => ({
              changed: [],
              failed: [],
              activity: [],
              problem: why,
            });
            if (placed.size > 0 && !may()) return nothing('not_allowed');
            if (tooMany) return nothing('too_many');
            if (this.refuse) return nothing(this.refuse);
            for (const [file, { before, after }] of placed) {
              const known = changes.get(file);
              const by = [...(known?.by ?? []), { agent, messageId }];
              changes.set(file, { before: known ? known.before : before, after, by, findings: known?.findings ?? [] });
              if (dir) write(dir, file, after);
            }
            if (placed.size > 0) this.log.push(`commit ${agent}`);
            const problems = failed.map(({ path: file, why }) => ({ path: file, why }));
            return {
              changed: [...placed.keys()],
              failed: problems,
              activity: [
                ...problems.map((p) => ({ kind: 'change_file' as const, detail: p.path, outcome: 'failed' as const })),
                ...[...placed.keys()].map((detail) => ({
                  kind: 'change_file' as const,
                  detail,
                  outcome: 'used' as const,
                })),
              ],
              problem: null,
            };
          },
        };
      },
    };
  }

  list(threadId: string): ChangeSet[] {
    const files = [...(this.waiting.get(threadId)?.keys() ?? [])];
    return files.length > 0 ? [{ status: 'open', files } as unknown as ChangeSet] : [];
  }

  assertMayUse: ChangeService['assertMayUse'] = () => {};
  assertMayDelete = NO_CHANGES.assertMayDelete;
  listApplied = NO_CHANGES.listApplied;
  rows = NO_CHANGES.rows;
  look = NO_CHANGES.look;
  apply = NO_CHANGES.apply;
  undo = NO_CHANGES.undo;
  discard = NO_CHANGES.discard;
  recover = NO_CHANGES.recover;
  giveUp = NO_CHANGES.giveUp;
}

const isSame = (ref: FileRef, file: string, digest: string | undefined): boolean =>
  ref.path === file && ref.digest === digest;

const kindOf = ({ before, after }: Pick<Change, 'before' | 'after'>): ChangedSoFar['kind'] =>
  before === null ? 'new' : after === null ? 'deleted' : 'changed';

function write(dir: string, file: string, text: string | null): void {
  const target = path.join(dir, file);
  if (text === null) return fs.rmSync(target, { force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

const listFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
