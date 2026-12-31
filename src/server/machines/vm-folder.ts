import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { canonicalizePath } from '../sandbox/seatbelt.js';

/**
 * The folder of the workspaces: the program that runs them, what it keeps, and what "Prepare" found out. Everything about
 * them on this Mac is in it, so deleting it leaves nothing behind. The program writes its own path into its files, so the
 * folder can never move.
 */
export interface VmFolder {
  dir: string;
  /** The program, as it came from npm. */
  program: string;
  /** What it keeps: Linux, the machines, its logs. */
  state: string;
  tmp: string;
  /** Its home folder. Empty, and nobody can write into it. */
  empty: string;
}

/** The names of its sockets are made of this path, and a system takes only so many bytes for them. Measured on Linux. */
const LONGEST_STATE = process.platform === 'darwin' ? 51 : 55;
const MARK = 'prepared.json';

export function vmFolder(machinesDir: string): VmFolder {
  const dir = canonicalizePath(machinesDir);
  const at = (name: string): string => path.join(dir, name);
  return { dir, program: at('program'), state: at('m'), tmp: at('tmp'), empty: at('home') };
}

export const programFile = (folder: VmFolder): string => path.join(folder.program, 'bin', 'msb');
/** What belongs to one machine. */
export const machineDir = (folder: VmFolder, name: string): string => path.join(folder.state, 'sandboxes', name);

const PreparedSchema = z.strictObject({
  dir: z.string(),
  version: z.string(),
  /** Where Linux came from, with its fingerprint. */
  image: z.string(),
  /** `on`: macOS closes everything else to the program. `missing`: it did not start in there. `not_here`: this is no Mac. */
  secondLock: z.enum(['on', 'missing', 'not_here']),
  /** What was said when it did not start. For `npm run doctor`. */
  said: z.string().optional(),
  at: z.number(),
});
export type Prepared = z.infer<typeof PreparedSchema>;

/** What "Prepare" wrote down, or null when it has never come to its end in this folder. */
export function readPrepared(folder: VmFolder): Prepared | null {
  try {
    const read = PreparedSchema.parse(JSON.parse(fs.readFileSync(path.join(folder.dir, MARK), 'utf8')));
    return read.dir === folder.dir ? read : null;
  } catch {
    return null;
  }
}

export function writePrepared(folder: VmFolder, prepared: Prepared): void {
  replaceFile(path.join(folder.dir, MARK), JSON.stringify(prepared));
}

/** All of the text or none of it, also when the power goes. */
export function replaceFile(file: string, text: string): void {
  const fresh = `${file}.new`;
  fs.writeFileSync(fresh, text, { mode: 0o600, flush: true });
  fs.renameSync(fresh, file);
}

/** Each set-up leaves a file with this name in the folder. */
const SETUP_MARK = /^ai-collab-[\w-]+\.json$/;

/** Whether workspaces were ever set up here, by whichever app. Then there can be some that somebody still wants. */
export const isSetUp = ({ dir }: VmFolder): boolean => fs.existsSync(dir) && fs.readdirSync(dir).some((name) => SETUP_MARK.test(name));

/** Why the workspaces cannot live in this folder, in words for the owner, or null. */
export function folderProblem(folder: VmFolder): string | null {
  const { dir, state } = folder;
  const tooLong = Buffer.byteLength(state) - LONGEST_STATE;
  if (tooLong > 0) {
    return `The path “${dir}” is too long by ${tooLong} ${tooLong === 1 ? 'letter' : 'letters'}. Choose a shorter one: AI_COLLAB_WORKSPACES_DIR in .env.`;
  }
  const own = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (own && !own.isDirectory()) return `“${dir}” is not a folder.`;
  if (own && !fs.existsSync(path.join(dir, OURS)) && fs.readdirSync(dir).some((name) => !SETUP_MARK.test(name))) {
    return `There is something else in “${dir}”. Choose a folder that is empty or does not exist: AI_COLLAB_WORKSPACES_DIR in .env.`;
  }
  for (let above = path.dirname(dir); ; above = path.dirname(above)) {
    const stat = fs.statSync(above, { throwIfNoEntry: false });
    if (stat && stat.uid !== 0 && stat.uid !== process.getuid?.()) {
      return `“${above}” belongs to somebody else on this computer, and workspaces need a place that only you can change. Choose another one: AI_COLLAB_WORKSPACES_DIR in .env.`;
    }
    // In a folder like /tmp others may write, but they cannot exchange what is not theirs.
    if (stat && (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) {
      return `Other people on this computer can change “${above}”, and workspaces need a place that only you can change. In the Terminal: chmod go-w "${above}"`;
    }
    if (above === path.dirname(above)) return null;
  }
}

/** Says that this folder is ours and may be deleted. */
const OURS = 'AI-Collab workspaces.txt';
export const isOurs = ({ dir }: VmFolder): boolean => fs.existsSync(path.join(dir, OURS));

/** Makes what is missing of it. The caller has asked `folderProblem` before. */
export function makeFolder(folder: VmFolder): void {
  fs.mkdirSync(folder.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(folder.dir, 0o700);
  fs.writeFileSync(path.join(folder.dir, OURS), 'AI-Collab keeps its workspaces in this folder. It cannot be moved. Delete it with: npm run workspaces\n', { mode: 0o600 });
  for (const part of [folder.state, folder.tmp, folder.empty]) fs.mkdirSync(part, { recursive: true, mode: 0o700 });
  fs.chmodSync(folder.empty, 0o500);
}

/** Deletes everything about the workspaces, and nothing where the folder is not ours. Whoever calls it has deleted the machines. */
export async function removeFolder(folder: VmFolder): Promise<void> {
  if (!isOurs(folder)) return;
  // Without this nobody can delete what is in it. The mark goes last, so that a second try can go on.
  if (fs.existsSync(folder.empty)) fs.chmodSync(folder.empty, 0o700);
  for (const name of await fs.promises.readdir(folder.dir)) {
    if (name !== OURS) await removeTree(path.join(folder.dir, name));
  }
  for (const name of process.platform === 'linux' ? await fs.promises.readdir('/dev/shm').catch(() => []) : []) {
    if (name.startsWith(countersOf(folder))) await fs.promises.rm(path.join('/dev/shm', name), { force: true });
  }
  await fs.promises.rm(folder.dir, { recursive: true, force: true, maxRetries: 3 });
}

/** Whether this is there, and no link leads to it. Behind one lies something that is not ours. */
export const isItself = (at: string): boolean => fs.existsSync(at) && fs.realpathSync(at) === at;

/** Bytes. Only what the program and the system can go down to without trouble, with a folder in each of them. */
const DEEPEST = 120;

/**
 * In a machine folders can be made that lie so deep in each other that no path reaches the last one, and then nobody deletes
 * them. This moves whatever lies too deep up into `top`.
 */
export async function bringUp(top: string): Promise<void> {
  if (!isItself(top)) return;
  const longest = Buffer.byteLength(top) + DEEPEST;
  for (const folders = [top]; folders.length > 0; ) {
    const folder = folders.pop()!;
    const entries = await fs.promises.opendir(folder).catch(() => null);
    for await (const entry of entries ?? []) {
      if (!entry.isDirectory()) continue;
      let at = path.join(folder, entry.name);
      if (Buffer.byteLength(at) > longest) {
        // Never the name of one that an earlier try has left.
        const up = path.join(top, `up-${randomUUID()}`);
        await fs.promises.rename(at, up);
        at = up;
      }
      folders.push(at);
    }
  }
}

/** A folder with everything in it. */
export async function removeTree(top: string): Promise<void> {
  const remove = (): Promise<void> => fs.promises.rm(top, { recursive: true, force: true, maxRetries: 3 });
  await remove().catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENAMETOOLONG') throw error;
    await bringUp(top);
    await remove();
  });
}

/**
 * The program keeps its counters in a piece of memory that has a name, and never takes it away. Linux shows it as a file.
 * On a Mac it goes with the next restart. The name comes from the path of the folder.
 */
export function countersOf({ state }: VmFolder): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(state)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return `msb-met-${hash.toString(16).padStart(16, '0')}-`;
}

/** What everything in a folder takes on the disk. A file full of holes counts only with what is written in it. */
export async function bytesOnDisk(dir: string): Promise<number> {
  let bytes = 0;
  // One folder after the other and piece by piece, because there can be very many files. Something may go away meanwhile.
  for (const folders = [dir]; folders.length > 0; ) {
    const folder = folders.pop()!;
    const entries = await fs.promises.opendir(folder).catch(() => null);
    for await (const entry of entries ?? []) {
      const at = path.join(folder, entry.name);
      if (entry.isDirectory()) folders.push(at);
      else bytes += await fs.promises.lstat(at).then((stat) => stat.blocks * 512, () => 0);
    }
  }
  return bytes;
}
