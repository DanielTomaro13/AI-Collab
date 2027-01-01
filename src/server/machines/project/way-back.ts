import { CHANGE_LIMITS, type FileReason } from '../../../shared/changes.js';
import { MACHINE_LIMITS, type ProjectLook } from '../../../shared/machines.js';
import type { ProviderId } from '../../../shared/types.js';
import { inParallel } from '../../changes/parallel.js';
import { textIn } from '../../changes/read.js';
import { TOOL_FOLDERS } from '../../changes/rules.js';
import type { BroughtFile, ChangeResult } from '../../changes/types.js';
import type { Repository } from '../../db/repo.js';
import { Refused } from '../line.js';
import { asManyAsFit, byPath, compare, firstNames, groupsOf, isInPart, isTooMuch, type Compared, type Found } from './compare.js';
import { pausing, quoted, shell, walkAll } from './inside.js';
import { isMissing, readForCopy } from './look-at-mac.js';
import { baseDirOf, digestOf, PackWriter, withPack } from './pack.js';
import type { BaseFile, ProjectRow, Stays, StoredLook, Version } from './rows.js';
import type { TriedOf, WalkEntry } from './types.js';
import type { There, WayDeps } from './way-in.js';

/**
 * Looks what has changed in the workspace, and puts it onto the card. What the workspace says is a list of what to look at. The
 * app fetches each file itself, counts its SHA-256 itself, and compares it with the base that lies on the Mac.
 */

export interface LookDeps extends WayDeps {
  repo: Repository;
  triedOf: TriedOf;
}
type By = Version['by'];

const AT_ONCE = 4;
const TRIES = 3;
/** Names that Git gave. More than that is no list that hides something, but a flood. */
const IGNORED_BYTES = 1024 * 1024;
const GIT_MS = 30_000;
/** What the Mac gives to a file that was not there. */
export const NEW_FILE_MODE = 0o644;

export const together = (...lists: readonly (readonly { agent: ProviderId; messageId: string }[] | undefined)[]): By => {
  const all: By = [];
  for (const { agent, messageId } of lists.flatMap((list) => list ?? [])) {
    if (!all.some((one) => one.agent === agent && one.messageId === messageId)) all.push({ agent, messageId });
  }
  return all;
};

/** Why this is not suggested now. Null: it is. */
export function whyHeld(
  repo: Repository, { suggests, project }: Pick<ProjectRow, 'suggests' | 'project'>, by: By,
): { why: 'off' | 'closed' | 'agent'; agent: ProviderId } | null {
  const [first] = by;
  const agent = first?.agent ?? 'claude';
  if (!suggests) return { why: 'off', agent };
  if (!repo.getProject(project)?.changes) return { why: 'closed', agent };
  const other = by.find((one) => !repo.getAccessLimit(one.agent).changes);
  return other ? { why: 'agent', agent: other.agent } : null;
}

/** What is there now, as far as somebody looked. */
interface Seen {
  compared: Compared;
  /** Not everything was looked at. */
  isCut: boolean;
  behindMs: number;
}

const EMPTY: Omit<StoredLook, 'stays' | 'saw'> = { moreStay: 0, ignored: 0, isMostGone: false, more: null };

/**
 * Rejects when it could not be done. Then nothing has changed, and the answers stay on the list of those to look at.
 * Null: nothing of it could go onto the card.
 */
export async function lookInside(deps: LookDeps, there: There, o: { row: ProjectRow; machineId: string; runId: string }): Promise<ChangeResult | null> {
  const { rows, repo, clock, changes } = deps;
  const { threadId, work, signal } = there;
  const { row, machineId } = o;
  const project = repo.getProject(row.project);
  if (project?.path !== row.path) return null;
  const answers = row.unseen;
  const saw = answers.map(({ messageId }) => messageId);
  const folder = `${work}/${row.inside}`;
  const base = rows.base(threadId);
  let { nr } = row;
  const isAsBefore = (): boolean => {
    const now = rows.get(threadId);
    return now?.state === 'in' && now.nr === nr && now.inside === row.inside && now.madeAt === row.madeAt;
  };
  const save = (look: Pick<StoredLook, 'stays'> & Partial<StoredLook>, isOver: boolean): void => {
    if (!isAsBefore()) return;
    rows.set(threadId, { look: { ...EMPTY, saw, ...look } });
    if (isOver) rows.seen(threadId, answers);
  };

  const seen = await whatIsThere(deps, there, row, base);
  if (!seen || seen.compared.isMostGone) {
    save({ stays: [], isMostGone: true }, false);
    return null;
  }
  const { compared, isCut, behindMs } = seen;
  const ignored = await ignoredBy(there, folder, compared.found);
  const found = compared.found.filter(({ path }) => !ignored.has(path));

  // Who made it, and whether it may be suggested
  const known = rows.versions(threadId, row.look === null ? answers : []);
  const now = rows.inside(threadId);
  const before = new Map(row.look?.stays.map((one) => [one.path, one]));
  const last = rows.lastAnswer(machineId);
  const fallback = together([last ?? row.put!]);
  const knownOf = new Map<string, Version[]>();
  for (const one of known) knownOf.set(one.path, [...(knownOf.get(one.path) ?? []), one]);
  const versionOf = (path: string, digest: string): Version | undefined => knownOf.get(path)?.find((one) => one.digest === digest);
  const namesFor = (path: string, digest: string): By => {
    const there = now.get(path);
    if (there?.digest === digest) return there.by;
    const by = together(versionOf(path, digest)?.by, there?.by, before.get(path)?.by, answers);
    return by.length > 0 ? by : fallback;
  };
  const fateOf = (path: string, digest: string) => versionOf(path, digest)?.fate;

  const card = changes.list(threadId).find(({ status }) => status === 'open');
  const waiting = new Set(card?.files.map(({ path }) => path));
  /** It has come onto the card before, and nobody has written there since. */
  const isOnCard = ({ path, digest }: Found): boolean => waiting.has(path) && fateOf(path, digest) === 'offered' && now.get(path)?.digest === digest;
  const pause = pausing(signal);
  const stays: Stays[] = compared.stays.map((one) => ({ ...one, by: namesFor(one.path, one.digest ?? '') }));
  const wanted: (Found & { by: By })[] = [];
  const held: typeof wanted = [];
  const notTaken: Found[] = [];
  const onCard: Found[] = [];
  for (const file of found) {
    await pause();
    const { path, digest } = file;
    const same = before.get(path);
    if (same && digest !== '' && same.digest === digest && BY_CONTENT.has(same.why)) stays.push({ ...same, isNew: file.isNew });
    else if (fateOf(path, digest) === 'no') notTaken.push(file);
    else {
      const by = namesFor(path, digest);
      if (!whyHeld(repo, row, by)) wanted.push({ ...file, by });
      else if (isOnCard(file)) onCard.push(file);
      else held.push({ ...file, by });
    }
  }

  // More than one look can hold
  const notOnCard = wanted.filter((file) => !isOnCard(file));
  const isAllOfIt = !isCut && (notOnCard.length === 0 || !isTooMuch(wanted));
  const picked = isAllOfIt ? wanted : asManyAsFit(row.part ? wanted.filter(({ path }) => isInPart(path, row.part!)) : []);
  const rest = isAllOfIt ? [] : notOnCard.filter((file) => !picked.includes(file));
  const tooMany = isAllOfIt ? undefined : { files: wanted.length, ...(await foldersFor(there, folder, rest, isCut)) };
  const isFlood = held.length > CHANGE_LIMITS.files;

  const fetched = await fetchAll(deps, there, { row, folder, files: picked, base, known });
  if (!isAsBefore()) return null;
  stays.push(...fetched.stays.map((one) => ({ ...one, by: namesFor(one.path, one.digest ?? '') })));
  const versioned = new Set(known.map(({ path }) => path));
  const nothing = [...new Set([...waiting, ...versioned])].filter(compared.isNothing);
  const same = [...compared.same, ...fetched.same, ...nothing];
  // One of those that were fetched can be a version that the owner did not want, whatever the workspace said.
  let offered: (Fetched & { by: By })[] = [];
  for (const file of fetched.files) {
    if (fateOf(file.path, file.digest) === 'no') notTaken.push(file);
    else offered.push({ ...file, by: namesFor(file.path, file.digest) });
  }
  offered.sort(byPath);
  const older = new Set<string>();
  for (const file of offered) if (!isOnCard(file) && (await isOlder(deps, project.path, base.get(file.path), { threadId, ...file }))) older.add(file.path);
  const texts = await beforeTexts(deps, threadId, row, base, offered);

  const seenAt = rows.nextSeen(threadId, clock.now());
  const files: BroughtFile[] = [];
  rows.transaction(() => {
    if (!isAsBefore()) return;
    // Thrown away while they were fetched
    for (const file of offered) if (rows.isUnwanted(threadId, file.path, file.digest)) notTaken.push(file);
    offered = offered.filter((file) => !notTaken.includes(file));
    const version = (file: Found & { by: By }, fate: Version['fate'], at: number | null): void => {
      rows.onlyVersion(threadId, file.path, file.digest);
      rows.saveVersion(threadId, { path: file.path, digest: file.digest, by: file.by, fate, bytes: file.bytes, at, seenAt });
    };
    if (!isFlood) for (const file of held) version(file, 'held', versionOf(file.path, file.digest)?.at ?? null);
    for (const file of [...notTaken, ...onCard]) rows.sawVersion(threadId, file.path, file.digest, seenAt);
    const common = offered.filter(({ path }) => older.has(path));
    rows.moveBase(threadId, common.map(({ path, digest, bytes, at, text }) => (
      { path, now: text === null ? null : { path, why: null, digest, bytes, at, mode: base.get(path)?.mode || NEW_FILE_MODE, stamp: null } }
    )));
    ({ nr } = rows.get(threadId)!);
    for (const file of offered.filter(({ path }) => !older.has(path))) {
      const text = texts.get(file.path);
      if (text === undefined) {
        stays.push({ path: file.path, why: 'unreadable', isNew: file.isNew, digest: file.digest, by: file.by });
        continue;
      }
      // Until it is on the card nobody has seen it, and what the owner decides about another one says nothing about it.
      version(file, isOnCard(file) ? 'offered' : 'held', file.at);
      const { path, digest, by, text: after, isNew } = file;
      const old = base.get(path);
      files.push({
        path, before: text, after, mode: isNew ? null : old!.mode, baseDigest: old?.digest ?? '', insideDigest: digest, by,
        ...(now.get(path)?.digest === digest ? { wasThere: true as const } : {}),
      });
    }
    for (const path of same) if (versioned.has(path)) rows.sawBase(threadId, path, base.get(path)?.digest ?? '', seenAt);
    for (const { path } of stays) if (versioned.has(path)) rows.doubtVersion(threadId, path);
  });

  const youngest = Math.max(0, ...files.filter(({ after }) => after !== null).map(({ path }) => found.find((one) => one.path === path)!.changedAt));
  const result = await changes.bringBack({
    threadId, runId: o.runId, project, files, same: same.filter((path) => waiting.has(path)), inside: folder, notCopied: row.put!.leftOut,
    tried: deps.triedOf(repo.db, {
      machineId, changedAt: youngest > 0 ? youngest + behindMs : null, hasDeleted: files.some(({ after }) => after === null),
      others: stays.length + held.length + notTaken.length + rest.length,
    }),
    signal,
    may: () => isAsBefore() && files.every(({ by }) => whyHeld(repo, rows.get(threadId)!, by) === null),
  });

  const why = result.problem;
  // They have to fit onto the card beside what waits there.
  const tooManyNow = why === 'too_many' ? { files: wanted.length, ...(await foldersFor(there, folder, notOnCard, isCut)), isBeside: true } : tooMany;
  rows.transaction(() => {
    if (!isAsBefore()) return;
    if (why) {
      // They are not on the card, so nothing may look as if they were.
      for (const { path, insideDigest } of files) {
        if (why === 'not_allowed') rows.setFate(threadId, path, insideDigest, 'held');
        else rows.dropVersion(threadId, path, insideDigest);
      }
    } else for (const { path, insideDigest } of files) rows.cameOut(threadId, path, insideDigest);
    for (const { path, why: reason } of result.failed) {
      const file = files.find((one) => one.path === path);
      if (!file) continue;
      rows.dropVersion(threadId, path, file.insideDigest);
      stays.push({ path, why: reason, isNew: file.before === null, digest: file.insideDigest, by: file.by });
    }
    const isOver = why !== 'too_many' && why !== 'failed' && isAllOfIt && !isFlood && !fetched.isLater;
    const kept = firstNames(stays, ({ path }) => path, KEPT);
    save({
      stays: kept, moreStay: stays.length - kept.length,
      ignored: ignored.size, ...(tooManyNow ? { tooMany: tooManyNow } : {}),
      more: isFlood ? { agent: whyHeld(repo, row, held[0]!.by)!.agent, files: held.length } : null,
      ...(why === 'failed' || fetched.isLater ? { saw: [] } : {}),
    }, isOver);
    if (isOver) rows.set(threadId, { part: null });
  });
  return result;
}

/**
 * After going back the workspace can have a version that the owner has applied since, and has gone on from on the Mac. That one is
 * nothing to suggest: it is what both sides have in common.
 */
async function isOlder(
  { rows }: LookDeps, folder: string, before: BaseFile | undefined, { threadId, path, digest }: { threadId: string; path: string; digest: string },
): Promise<boolean> {
  const mine = before?.digest ?? '';
  if (!rows.wasApplied(threadId, path, mine, digest)) return false;
  const real = await readForCopy(folder, path);
  if ('data' in real) return digestOf(real.data) !== mine;
  // When neither side has the file any more, one that is made there is new.
  return mine !== '' || !(await isMissing(folder, path));
}

/** So many are kept by name, with whose work they are. */
const KEPT = { count: 1_000, chars: 200_000 };
/** As long as the content is the same, so is this. */
const BY_CONTENT: ReadonlySet<FileReason> = new Set(['not_text', 'secret_text', 'names_copy']);

/** Null: there is no such folder any more. */
async function whatIsThere(deps: LookDeps, there: There, row: ProjectRow, base: ReadonlyMap<string, BaseFile>): Promise<Seen | null> {
  const { line, work, signal } = there;
  const folder = `${work}/${row.inside}`;
  const o = { skip: [...TOOL_FOLDERS], now: () => deps.clock.now(), signal };
  try {
    const first = await walkAll(line, folder, o);
    let { isAll, behindMs } = first;
    if (isAll || !row.part) return { compared: await compare(base, first.entries, { isAll, part: null, signal }), isCut: !isAll, behindMs };
    // There are too many names to look at all of them, so it begins in the folders that the owner has chosen.
    const entries = new Map<string, WalkEntry>();
    isAll = true;
    for (const part of row.part) {
      const below = part.replace(/\/$/, '');
      const isOnlyHere = part === '' || part.endsWith('/');
      const skip = isOnlyHere ? [...o.skip, ...(await foldersIn(there, below ? `${folder}/${below}` : folder))] : o.skip;
      const walked = await walkAll(line, folder, { ...o, below, skip });
      for (const [path, entry] of walked.entries) if (isInPart(path, [part])) entries.set(path, entry);
      isAll &&= walked.isAll;
      ({ behindMs } = walked);
    }
    return { compared: await compare(base, entries, { isAll, part: row.part, signal }), isCut: true, behindMs };
  } catch (error) {
    if (error instanceof Refused && ['not_found', 'link', 'not_a_file'].includes(error.code)) return null;
    throw error;
  }
}

/** Folders right in this one, as far as there are not too many. */
async function foldersIn({ line, signal }: There, folder: string): Promise<string[]> {
  const names: string[] = [];
  for (let [from, looked]: [number | null, number] = [0, 0]; from !== null && looked < MACHINE_LIMITS.filesLookedAt;) {
    const { entries, next } = await line.list(folder, from, signal);
    names.push(...entries.filter(({ kind }) => kind === 'folder').map(({ name }) => name));
    looked += entries.length;
    from = next;
  }
  return names;
}

/**
 * Out of which the owner chooses, the largest first. The others have their turn when these are through. When not everything was seen,
 * all folders at the top stand there, also those with nothing yet.
 */
async function foldersFor(
  there: There, folder: string, files: readonly Found[], isCut: boolean,
): Promise<Pick<NonNullable<ProjectLook['tooMany']>, 'groups' | 'moreGroups'>> {
  const all = groupsOf(files);
  const groups = firstNames(all, (group) => group.folder);
  const more = all.length > groups.length ? { moreGroups: all.length - groups.length } : {};
  if (!isCut) return { groups, ...more };
  const known = new Set(all.map((group) => group.folder.split('/')[0]));
  const others = (await foldersIn(there, folder)).filter((name) => !known.has(name) && !TOOL_FOLDERS.has(name.toLowerCase()) && isPlainName(name));
  return { groups: [...groups, ...firstNames(others, (name) => name, { count: CHANGE_LIMITS.files }).map((name) => ({ folder: name, files: 0 }))], ...more };
}
const isPlainName = (name: string): boolean => /^[\p{L}\p{M}\p{N}_ ()+,@-][\p{L}\p{M}\p{N}_ ().+,@-]*$/u.test(name);

/** New files that Git there does not want. It can only hide something from the owner, who is told how many. */
async function ignoredBy(there: There, folder: string, found: readonly Found[]): Promise<Set<string>> {
  const fresh = found.filter(({ isNew }) => isNew);
  if (fresh.length === 0) return new Set();
  const list = `${folder}/.git/ai-collab-ignored`;
  let names: string[] = [];
  try {
    const command = `cd ${quoted(folder)} && git ls-files -oi --exclude-standard --directory -z > .git/ai-collab-ignored`;
    if (await shell(there.line, command, { limitMs: GIT_MS, signal: there.signal })) names = (await whole(there, list, IGNORED_BYTES)).toString('utf8').split('\0').filter(Boolean);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
  }
  const files = new Set(names);
  /** Very many files can lie in one folder that is a long way down. */
  const folders = new Map<string, boolean>();
  const isIgnoredFolder = (name: string): boolean => {
    let isIt = folders.get(name);
    if (isIt === undefined) folders.set(name, (isIt = isIgnoredBelow(name) || files.has(`${name}/`)));
    return isIt;
  };
  const isIgnoredBelow = (path: string): boolean => {
    const cut = path.lastIndexOf('/');
    return cut > 0 && isIgnoredFolder(path.slice(0, cut));
  };
  const ignored = new Set<string>();
  const pause = pausing(there.signal);
  for (const { there: name, path } of files.size > 0 ? fresh : []) {
    await pause();
    if (files.has(name) || isIgnoredBelow(name)) ignored.add(path);
  }
  return ignored;
}

export async function whole({ line, signal }: There, path: string, mostBytes: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  for await (const piece of line.pieces(path, { mostBytes, signal })) pieces.push(piece);
  return Buffer.concat(pieces);
}

type Fetched = Found & { text: string | null; at: number | null };

/** Everything that somebody still has to look at, by its true content. */
async function fetchAll(
  { rows, basesDir }: LookDeps, there: There,
  { row, folder, files, base, known }: { row: ProjectRow; folder: string; files: readonly Found[]; base: ReadonlyMap<string, BaseFile>; known: readonly Version[] },
): Promise<{ files: Fetched[]; same: string[]; stays: Omit<Stays, 'by'>[]; isLater: boolean }> {
  const { threadId } = there;
  const result: Awaited<ReturnType<typeof fetchAll>> = { files: [], same: [], stays: [], isLater: false };
  if (files.length === 0 || row.pack === null) return result;
  const dir = baseDirOf(basesDir, threadId);
  const pack = await PackWriter.open(dir, row.pack, rows.places(threadId));
  const isInBase = (path: string, digest: string): boolean => {
    const before = base.get(path);
    return before?.why === null ? before.digest === digest : digest === '';
  };
  try {
    await withPack(dir, row.pack, (read) => inParallel(files, AT_ONCE, async (file) => {
      const { path, isNew } = file;
      const stay = (why: FileReason, digest: string | null): void => void result.stays.push({ path, why, isNew, digest });
      // It was fetched before, and has been judged.
      const before = known.find((one) => one.path === path && one.digest === file.digest && one.at !== null);
      const data = (before && (await read(before))) ?? (await fetchOne(there, `${folder}/${file.there}`, file.digest === ''));
      if (data === 'later') {
        stay('being_saved', null);
        result.isLater = true;
        return;
      }
      if (typeof data === 'string') return stay(data, null);
      const digest = data === null ? '' : digestOf(data);
      if (isInBase(path, digest)) return void result.same.push(path);
      if (data === null) return void result.files.push({ ...file, digest, bytes: 0, text: null, at: null });
      const text = textIn(data);
      if ('why' in text) return stay(text.why, digest);
      await pack.room();
      result.files.push({ ...file, digest, bytes: data.length, text: text.text, at: pack.add(data, digest) });
    }));
  } finally {
    await pack.close();
  }
  return result;
}

/** Null: it is truly not there. `isGone`: that is what was said, so nothing of it has to come. */
async function fetchOne(there: There, path: string, isGone: boolean): Promise<Buffer | null | 'later' | FileReason> {
  for (let nr = 1; ; nr += 1) {
    try {
      return await whole(there, path, CHANGE_LIMITS.fileBytes);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      switch (error.code) {
        case 'not_found': return isGone ? null : 'later';
        case 'being_saved':
          if (nr < TRIES) continue;
          return 'later';
        case 'too_big': return 'too_big';
        case 'link': return 'link';
        case 'is_folder': case 'not_a_file': return 'not_a_file';
        default: return 'unreadable';
      }
    }
  }
}

/** The text of the base for each of them. A text that is not what it was any more is not in there. */
async function beforeTexts(
  { basesDir }: LookDeps, threadId: string, row: ProjectRow, base: ReadonlyMap<string, BaseFile>, files: readonly Pick<Found, 'path'>[],
): Promise<Map<string, string | null>> {
  const texts = new Map<string, string | null>();
  await withPack(baseDirOf(basesDir, threadId), row.pack, async (read) => {
    for (const { path } of files) {
      const before = base.get(path);
      if (before?.why !== null) texts.set(path, null);
      else {
        const data = await read(before);
        if (data) texts.set(path, data.toString('utf8'));
      }
    }
  });
  return texts;
}
