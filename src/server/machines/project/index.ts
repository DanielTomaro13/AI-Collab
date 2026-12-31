import fs from 'node:fs';
import path from 'node:path';
import { AppError, ERROR_CODES } from '../../../shared/errors.js';
import { MACHINE_LIMITS, type ProjectHere, type ProjectLook } from '../../../shared/machines.js';
import type { ProviderId } from '../../../shared/types.js';
import { assertMayChangeFiles, assertProjectExists, projectPathProblem } from '../../access.js';
import { shortList } from '../../changes/copy.js';
import { NO_CHANGES } from '../../changes/none.js';
import { nameProblem } from '../../changes/rules.js';
import type { ChangeResult } from '../../changes/types.js';
import type { ProjectRecord } from '../../db/repo.js';
import { LineEnded } from '../line.js';
import { afterAnEnd, bringIn } from './bring-in.js';
import { firstNames } from './compare.js';
import { deleteFolders, inTime } from './inside.js';
import { lookAtFolder, type MacChanges } from './look-at-mac.js';
import { afterGoingBack, goBackTo, markOf, once } from './moments.js';
import { OnMac } from './on-mac.js';
import { baseDirOf, bytesOfPack } from './pack.js';
import { ProjectRows, type ProjectRow, type StoredLook } from './rows.js';
import { toldOf } from './told.js';
import type { CreateProject, Project } from './types.js';
import { lookInside, whyHeld, type LookDeps } from './way-back.js';
import { putIn, type There } from './way-in.js';
import { bringingIn, broughtInWords, cannotGoIn, missing, mostGoneWords, noProject, notBroughtWords, notLookedAt, notOnMac, offListWords, olderCopyWords, puttingIn, wentInWords } from './words.js';

type Begin = Parameters<Project['begin']>[0];

/** Names of files that the Finder hides, in the question before the yes. */
const DOTTED_SHOWN = 30;
/** What is there again when the project goes in anew. */
const NOT_IN = { inside: null, put: null, wish: null, part: null, unseen: [], look: null } satisfies Partial<ProjectRow>;

export const createProject: CreateProject = (deps) => {
  const { repo, store, config, clock, logger, basesDir, changes } = deps;
  const rows = new ProjectRows(repo.db);
  const ways: LookDeps = { rows, repo, clock, logger, basesDir, changes, triedOf: deps.triedOf };
  const onMac = new OnMac({ rows, repo, clock, changed: deps.changed });

  const mayRead = (agent: ProviderId): boolean => repo.getAccessLimit(agent).files;
  /** `made_at` of the machine that is there now. Null: there is none. */
  const machineOf = (threadId: string): number | null => {
    const machine = store.ofThread(threadId);
    return machine?.ref ? machine.madeAt : null;
  };
  const isIn = (row: ProjectRow | null): row is ProjectRow => row?.state === 'in' && row.madeAt === machineOf(row.threadId);

  function folderOf(id: string): ProjectRecord {
    assertProjectExists(repo, id);
    const project = repo.getProject(id)!;
    const problem = projectPathProblem(project.path, config);
    if (problem) throw cannotGoIn(problem);
    return project;
  }
  const isThereAlready = ({ name }: ProjectRow): AppError =>
    new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message: `“${name}” is in the workspace already.`, status: 409 });
  const assertMaySuggest = (project: string): void => assertMayChangeFiles({ repo, changes: NO_CHANGES }, { workspaceId: project, changeFiles: true });

  /** What is kept on the Mac to compare with. Belongs into the transaction in which nothing needs it any more. */
  function forgetBase(threadId: string): void {
    rows.forgetBase(threadId);
    rows.set(threadId, { pack: null });
    changes.areInside(threadId, []);
    onMac.forget(threadId);
  }
  const dropFolder = (threadId: string): void => fs.rmSync(baseDirOf(basesDir, threadId), { recursive: true, force: true, maxRetries: 3 });
  /** Work with texts of the base. Whatever it wrote goes as well when nothing needs them any more by its end. */
  async function withBase<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } finally {
      if (!repo.db.isClosed && rows.get(threadId)?.pack == null) dropFolder(threadId);
    }
  }

  async function takeOut(threadId: string): Promise<void> {
    rows.transaction(() => {
      const row = rows.get(threadId);
      if (!row || row.state === 'out') return;
      forgetBase(threadId);
      rows.set(threadId, { ...NOT_IN, state: 'out', yesAt: null, leaves: once([...row.leaves, row.inside]) });
    });
    dropFolder(threadId);
    deps.changed(threadId);
  }

  /** Folders that nobody needs there. What could not be deleted stays on the list. */
  async function sweep(row: ProjectRow, there: There): Promise<void> {
    if (row.leaves.length === 0) return;
    // Those of another workspace went with it.
    const gone = row.madeAt === there.madeAt ? await deleteFolders(there.line, there.work, row.leaves, there.signal) : row.leaves;
    const now = rows.get(row.threadId);
    if (now) rows.set(row.threadId, { leaves: now.leaves.filter((leaf) => !gone.includes(leaf)) });
  }

  const look = (row: ProjectRow, there: There, o: { machineId: string; runId: string }): Promise<ChangeResult | null> =>
    withBase(row.threadId, () => inTime(MACHINE_LIMITS.filesMs, there.signal, async (signal) => {
      const now = { ...there, signal };
      await afterAnEnd(ways, now);
      return lookInside(ways, now, { ...o, row: rows.get(row.threadId) ?? row });
    }));

  const hereOf = ({ threadId }: Pick<Begin, 'threadId'>, machineId: string, woken: Begin['woken'], signal: AbortSignal): There => ({
    threadId, madeAt: store.get(machineId)!.madeAt, line: woken.line, work: woken.folders.work, signal,
  });

  async function begin(o: Begin): ReturnType<Project['begin']> {
    const { threadId, runId, messageId, agent, machineId, woken, withoutProject = false, signal, doing } = o;
    let row = rows.get(threadId);
    if (!row) return null;
    const there = hereOf(o, machineId, woken, signal);
    const now = repo.getProject(row.project);
    // Taken off the list on the Mac, which takes it out of here as well.
    const project = now?.path === row.path ? now : null;
    const isOffList = row.state === 'in' && !project;
    if (isOffList) await takeOut(threadId);
    row = rows.get(threadId)!;
    await sweep(row, there);
    if (row.state === 'out') return isOffList ? { here: { name: row.name, files: 0, notes: [offListWords(row.name)] }, told: null } : null;
    if (row.state === 'wanted' && withoutProject) return null;
    if (!project) throw missing(row.name, 'gone');
    if (row.state === 'in' && row.madeAt !== there.madeAt) {
      if (withoutProject) return null;
      throw missing(row.name, 'lost');
    }

    const notes: string[] = [];
    let broughtIn: string[] = [];
    let older: MacChanges = new Map();
    if (row.state === 'wanted') {
      doing(puttingIn(row.name));
      await withBase(threadId, () => putIn(ways, there, { row: rows.get(threadId)!, project, by: { agent, messageId } }));
      const { put } = rows.get(threadId)!;
      notes.push(wentInWords(row.name, put!.files, put!.leftOut));
    } else {
      // Beside everything else. Later than this nobody waits for it.
      const mac = row.wish ? null : inTime(MACHINE_LIMITS.lookAtMacMs, signal, (over) => onMac.look(row!, over)).catch(() => null);
      if (row.unseen.length > 0 || rows.wereOnTheWay(threadId).length > 0) {
        await look(row, there, { machineId, runId: (row.unseen.at(-1) ?? rows.lastAnswer(machineId))?.runId ?? runId }).catch((error: unknown) => {
          if (signal.aborted || error instanceof LineEnded) throw error;
          logger.warn('project_not_looked_at', { threadId, runId, error: String(error) });
        });
      }
      row = rows.get(threadId)!;
      if (row.state === 'in' && row.wish) {
        const from = { row, project, doing: (files: number) => doing(bringingIn(files)) };
        const came = await withBase(threadId, () => bringIn(ways, there, from));
        // What somebody has tapped meanwhile comes with the next question.
        if (JSON.stringify(rows.get(threadId)!.wish) === JSON.stringify(row.wish)) rows.set(threadId, { wish: null });
        broughtIn = [...came.fresh, ...came.gone];
        older = came.onMac;
        if (came.problem === 'most_gone') notes.push(mostGoneWords(row.name));
        else if (came.problem) notes.push(notBroughtWords);
        else {
          onMac.set(threadId, rows.get(threadId)!.nr, came.onMac);
          if (broughtIn.length > 0) notes.push(broughtInWords(came.fresh, came.gone));
          if (older.size > 0) notes.push(olderCopyWords(older.size));
        }
      } else {
        older = (await mac) ?? older;
        if (older.size > 0) notes.push(olderCopyWords(older.size));
      }
    }
    signal.throwIfAborted();
    row = rows.get(threadId)!;
    if (row.state !== 'in') return null;
    deps.changed(threadId);
    const suggests = whyHeld(repo, row, [{ agent, messageId }]) === null;
    const told = toldOf({ rows, changes }, { row, work: there.work, machineId, messageId, suggests }, { broughtIn, onMac: [...older.keys()] });
    return { here: { name: row.name, files: told.files, notes }, told };
  }

  async function end({ threadId, runId, machineId, woken, hadSteps }: Parameters<Project['end']>[0]): Promise<ChangeResult | null> {
    try {
      const row = rows.get(threadId);
      if (!isIn(row) || (!hadSteps && row.unseen.length === 0) || woken.line.ended) return null;
      const found = await look(row, hereOf({ threadId }, machineId, woken, new AbortController().signal), { machineId, runId });
      deps.changed(threadId);
      return found;
    } catch (error) {
      if (!repo.db.isClosed) logger.warn('project_not_looked_at', { threadId, runId, error: String(error) });
      return null;
    }
  }

  /** The card, and what was found beside it. */
  const shown = (threadId: string): string => JSON.stringify([
    changes.list(threadId).filter(({ status }) => status === 'open').map(({ files }) => files.map((file) => [file.path, file.digest])),
    lookOf(rows.get(threadId)!),
  ]);

  async function lookNow({ threadId, machineId, woken, signal }: Parameters<Project['lookNow']>[0]): ReturnType<Project['lookNow']> {
    const row = rows.get(threadId);
    if (!row || row.state === 'out') throw noProject();
    if (row.state === 'wanted') return { isNew: false };
    const { name } = row;
    if (!isIn(row)) throw missing(name, 'lost');
    // Nothing can be compared with it then, and that is not the same as nothing new.
    if (repo.getProject(row.project)?.path !== row.path || projectPathProblem(row.path, config)) throw notOnMac(name);
    const last = row.unseen.at(-1) ?? rows.lastAnswer(machineId);
    if (!last) return { isNew: false };
    const before = shown(threadId);
    try {
      await look(row, hereOf({ threadId }, machineId, woken, signal), { machineId, runId: last.runId });
    } catch (error) {
      if (signal.aborted || error instanceof LineEnded) throw error;
      logger.warn('project_not_looked_at', { threadId, error: String(error) });
      throw notLookedAt(name);
    }
    deps.changed(threadId);
    return { isNew: shown(threadId) !== before };
  }

  /** What is only in the workspace, and why. Whether somebody may suggest something can have changed since the look. */
  function heldIn(row: ProjectRow): { held: ProjectLook['held']; notTaken: number; isAllowedNow: boolean } {
    const held: ProjectLook['held'] = [];
    let [notTaken, isAllowedNow] = [0, false];
    const add = (by: Parameters<typeof whyHeld>[2], files: number): void => {
      const why = whyHeld(repo, row, by);
      if (!why) {
        isAllowedNow = true;
        return;
      }
      const same = held.find((one) => one.agent === why.agent && one.why === why.why);
      if (same) same.files += files;
      else held.push({ ...why, files });
    };
    for (const { fate, by } of rows.inside(row.threadId).values()) {
      if (fate === 'no') notTaken += 1;
      else if (fate === 'held') add(by, 1);
    }
    const more = row.look?.more;
    if (more) add([{ agent: more.agent, messageId: '' }], more.files);
    return { held, notTaken, isAllowedNow };
  }

  /** Once the owner has decided about what waits there, the rest has room. */
  function besideCard(threadId: string, { isBeside, ...tooMany }: NonNullable<StoredLook['tooMany']>): NonNullable<ProjectLook['tooMany']> {
    const waiting = isBeside ? changes.list(threadId).find(({ status }) => status === 'open')?.files.filter(({ leftOut }) => !leftOut).length : 0;
    return { ...tooMany, ...(waiting ? { waiting } : {}) };
  }

  function lookOf(row: ProjectRow): ProjectLook | undefined {
    const { stays = [], moreStay = 0, ignored = 0, tooMany, isMostGone = false } = row.look ?? {};
    const { held, notTaken } = heldIn(row);
    if (stays.length + ignored + held.length + notTaken === 0 && !tooMany && !isMostGone) return undefined;
    const listed = firstNames(stays, (one) => one.path);
    return {
      stays: listed.map(({ path: name, why, isNew }) => ({ path: name, why, isNew })),
      moreStay: moreStay + stays.length - listed.length,
      ignored, held, notTaken, ...(tooMany ? { tooMany: besideCard(row.threadId, tooMany) } : {}), isMostGone,
    };
  }

  function of(threadId: string): ProjectHere | null {
    const row = rows.get(threadId);
    if (!row) return null;
    const { project, name, suggests, wish } = row;
    const keptBytes = bytesOfPack(baseDirOf(basesDir, threadId), row.pack);
    const isHere = row.madeAt !== null && row.madeAt === machineOf(threadId);
    if (row.state === 'out') return isHere ? { project, name, state: 'out', suggests: false, isUnseen: false, keptBytes } : null;
    if (row.state === 'wanted' || !isHere) return { project, name, state: row.state === 'in' ? 'lost' : 'wanted', suggests, isUnseen: false, keptBytes };
    const there = rows.inside(threadId);
    const paths = [...onMac.of(row).keys()];
    const both = paths.filter((one) => there.has(one) || row.look?.stays.some((stay) => stay.path === one && !stay.isNew));
    const saw = new Set(row.look?.saw);
    const shownLook = lookOf(row);
    return {
      project, name, state: 'in', suggests, inside: row.inside!, keptBytes,
      putIn: { at: row.put!.at, files: rows.countBase(threadId).files },
      ...(paths.length > 0 ? { onMac: { changed: paths.length - both.length, both } } : {}),
      ...(wish ? { wish } : {}),
      isUnseen: row.unseen.some(({ messageId }) => !saw.has(messageId)) || heldIn(row).isAllowedNow,
      ...(shownLook ? { look: shownLook } : {}),
    };
  }

  return {
    async offer({ threadId, project: id, signal }) {
      const project = folderOf(id);
      if (threadId !== null) changes.assertMayUse(threadId, project);
      const { problem, texts, media, out } = await lookAtFolder(project.path, signal);
      const sum = (files: typeof texts) => ({ files: files.size, bytes: [...files.values()].reduce((all, { bytes }) => all + bytes, 0) });
      const dotted = [...texts.keys()].filter((name) => /(^|\/)\./.test(name)).sort();
      const no = problem === 'folder_missing' ? 'gone' : problem ? 'too_large' : texts.size + media.size === 0 ? 'nothing' : undefined;
      return {
        project: id, name: project.name, ...sum(texts), media: sum(media),
        leftOut: shortList([...out].map(([name, { why }]) => ({ path: name, why })).sort((a, b) => (a.path < b.path ? -1 : 1))),
        ...(dotted.length > 0 ? { dotted: { files: dotted.length, some: dotted.slice(0, DOTTED_SHOWN) } } : {}),
        without: deps.agents().filter((agent) => !mayRead(agent)), ...(no ? { no } : {}),
      };
    },

    async choose(threadId, { project: id, media, suggests }) {
      const project = folderOf(id);
      changes.assertMayUse(threadId, project);
      if (suggests) assertMaySuggest(id);
      const before = rows.get(threadId);
      // Another screen can still ask for what has its yes since. What an AI has made there is not lost by that.
      if (before?.project === id && before.path === project.path && (before.state === 'wanted' || isIn(before))) {
        if (before.media === media) {
          if (suggests && !before.suggests) rows.set(threadId, { suggests });
          deps.changed(threadId);
          return false;
        }
        if (before.state === 'in') throw isThereAlready(before);
      }
      rows.transaction(() => {
        rows.begin(threadId, project);
        const row = rows.get(threadId)!;
        forgetBase(threadId);
        rows.set(threadId, {
          ...NOT_IN, project: id, path: project.path, name: project.name, state: 'wanted', yesAt: clock.now(), media, suggests,
          leaves: once([...row.leaves, row.inside]),
        });
      });
      dropFolder(threadId);
      deps.changed(threadId);
      return true;
    },

    async change(threadId, { suggests, bring, over, part, putAgain, again }) {
      const row = rows.get(threadId);
      if (!row || row.state === 'out') throw noProject();
      if (suggests && !row.suggests) assertMaySuggest(row.project);
      const isLost = row.state === 'in' && !isIn(row);
      if (putAgain && row.state === 'in' && !isLost && !row.look?.isMostGone) {
        throw isThereAlready(row);
      }
      rows.transaction(() => {
        if (suggests !== undefined) rows.set(threadId, { suggests });
        if (row.state === 'in' && (bring !== undefined || over)) {
          const wish = { bring: bring ?? row.wish?.bring ?? false, over: over ?? row.wish?.over ?? [] };
          rows.set(threadId, { wish: wish.bring || wish.over.length > 0 ? wish : null });
        }
        if (part) {
          // Another name is no folder of the project, and nobody looks there.
          const folders = part.filter((one) => one === '' || nameProblem(one.replace(/\/$/, ''), 'folder') === null);
          rows.set(threadId, { part: folders.length > 0 ? folders : null });
        }
        if (again) rows.offerAgain(threadId);
        if (putAgain && row.state === 'in') {
          rows.set(threadId, { ...NOT_IN, put: row.put, state: 'wanted', leaves: isLost ? [] : once([...row.leaves, row.inside]) });
          changes.areInside(threadId, []);
        }
      });
      deps.changed(threadId);
    },

    takeOut,
    of,
    mayWorkThere(threadId, agent) {
      const row = rows.get(threadId);
      if (!row || (row.state === 'out' && (row.madeAt === null || row.madeAt !== machineOf(threadId)))) return true;
      return mayRead(agent);
    },
    begin,
    end,
    lookNow,

    mark: (threadId) => markOf(
      rows.get(threadId), machineOf(threadId),
      { onTheWay: rows.wereOnTheWay(threadId), there: [...rows.inside(threadId).values()], applied: rows.appliedSets(threadId) },
    ),
    backTo(threadId, mark, madeAt) {
      goBackTo({ rows, changes }, threadId, mark, { madeAt, now: clock.now() });
      onMac.forget(threadId);
    },
    after: (threadId, mark) => afterGoingBack(rows, threadId, mark),
    keep: (threadId, marks) => rows.keepOnly(
      threadId, marks.flatMap(({ nr }) => (nr === null ? [] : [nr])), marks.flatMap(({ there }) => there ?? []), marks.flatMap(({ unseen }) => unseen),
    ),
    fresh(threadId) {
      const row = rows.get(threadId);
      if (!row) return;
      rows.transaction(() => {
        forgetBase(threadId);
        if (row.yesAt === null) rows.drop(threadId);
        else rows.set(threadId, { ...NOT_IN, state: 'wanted', leaves: [], madeAt: null });
      });
      dropFolder(threadId);
    },
    gone(threadId) {
      if (rows.get(threadId)) {
        rows.transaction(() => {
          forgetBase(threadId);
          rows.drop(threadId);
        });
      }
      dropFolder(threadId);
    },
    tidy() {
      const known = new Set(rows.all());
      for (const entry of fs.existsSync(basesDir) ? fs.readdirSync(basesDir, { withFileTypes: true }) : []) {
        const dir = path.join(basesDir, entry.name);
        if (!known.has(entry.name)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        else {
          const { pack } = rows.get(entry.name)!;
          for (const name of fs.readdirSync(dir)) if (name !== pack) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
        }
      }
    },
  };
};
