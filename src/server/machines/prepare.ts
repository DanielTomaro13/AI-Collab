import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MACHINE_LIMITS, MACHINE_SIZES } from '../../shared/machines.js';
import { Msb, MsbFailed, type MsbOptions } from './msb.js';
import { areWhole, loadPackage, unpack, type NpmPackage } from './npm-package.js';
import { PlaceTrouble, type MakeStep, type PlaceCheck } from './places/types.js';
import { folderProblem, isSetUp, makeFolder, readPrepared, removeFolder, writePrepared, type Prepared, type VmFolder } from './vm-folder.js';

/**
 * Brings what the workspaces need to this computer: the program that runs them, exactly one version of it, and Linux.
 * Both have their fingerprints here, so neither npm nor a registry decides what comes. It can be stopped and done again.
 * What is there already is not loaded twice.
 */

/** A new one needs all fingerprints below anew, and the look at what is new in it. */
export const MSB_VERSION = '0.8.7';

const from = (system: string): string =>
  `https://registry.npmjs.org/@superradcompany/microsandbox-${system}/-/microsandbox-${system}-${MSB_VERSION}.tgz`;

export type VmSystem = 'darwin-arm64' | 'linux-x64' | 'linux-arm64';

export const PROGRAMS: Readonly<Record<VmSystem, NpmPackage>> = {
  'darwin-arm64': {
    url: from('darwin-arm64'),
    bytes: 54_560_872,
    sha512: 'tsbVCIAavAnK61krHx5Ayc27n1GarkvB8kU/MSNuDj/ZpXNtwxHq+65aGP2QZP2BhuX7arX037j7rD43UB358w==',
    files: [
      { from: 'package/bin/msb', to: 'bin/msb', bytes: 49_154_432, sha256: '5f2392c9ff838fb6df111d9c178592b5362c57eb29401ebdb0f04c6d58fed1ac', isProgram: true },
      { from: 'package/lib/libkrunfw.5.dylib', to: 'lib/libkrunfw.5.dylib', bytes: 24_933_536, sha256: 'ffce321daf9a1d17c4d6fe6d54104ccce45815630ae6daa81e281050d8055da7' },
    ],
  },
  'linux-x64': {
    url: from('linux-x64-gnu'),
    bytes: 56_625_717,
    sha512: 'WI8Qii0IhimMJ0Dj3BZnr77XbsSRpkekGFxTOsqTBmhvN/OPTpaXqDcCix3TVrMa9UxzWGSbjkS29V1ROl7O+g==',
    files: [
      { from: 'package/bin/msb', to: 'bin/msb', bytes: 66_124_984, sha256: 'bb2eca72f33bd845c65c7f693d4e12a2e1c0bab3d6c931aef84af6173b15fc5e', isProgram: true },
      { from: 'package/lib/libkrunfw.so.5.6.1', to: 'lib/libkrunfw.so.5.6.1', bytes: 21_628_880, sha256: '2b7ac057570c7b83ea418ddb88e5b6f1767427c3bf341837cc47123fdc83e161' },
    ],
  },
  'linux-arm64': {
    url: from('linux-arm64-gnu'),
    bytes: 58_211_923,
    sha512: 'CqY5RzgTj0MoPYcTiXIXnOTgoJznK5sxZfmpVN12FDLIgqva2gcsy9Weg+AWVNXm7dr1cjKSN65q2v96e5zqJg==',
    files: [
      { from: 'package/bin/msb', to: 'bin/msb', bytes: 54_059_760, sha256: '56130a88978547d97e783e84ac5a95670d3a574d8d954c0c52fb52ba713185f9', isProgram: true },
      { from: 'package/lib/libkrunfw.so.5.6.1', to: 'lib/libkrunfw.so.5.6.1', bytes: 24_971_248, sha256: '652f4d827cd4c86457d56bd4530a16dd2304afd6f080e12e8f4137bb83637abd' },
    ],
  },
};

/** Debian 12 with Node 24, Python, Git and compilers. */
export const LINUX = {
  digest: 'sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f',
  /** The same bytes, from two companies. The second is asked only when the first does not give them. */
  sources: ['node', 'public.ecr.aws/docker/library/node'],
  /** What the fingerprint stands for on each kind of chip, and how much is loaded for it. */
  chips: {
    x64: { digest: 'sha256:6d0f2491e51b4048eed896495be5b492622e469ccfd8f232ca01304ad639c40c', bytes: 410_410_378 },
    arm64: { digest: 'sha256:e4f49ad0dd127a272ed5999706cfe7ce502759c27bae6eb4d9e18e748368ea21', bytes: 401_395_667 },
  },
} as const;
/** What "Prepare" loads the first time. */
export const loadBytes = (system: VmSystem): number =>
  PROGRAMS[system].bytes + LINUX.chips[system === 'linux-x64' ? 'x64' : 'arm64'].bytes;
export const LINUX_IMAGES: readonly string[] = LINUX.sources.map((source) => `${source}@${LINUX.digest}`);

const PROGRAM_MS = 15 * 60_000;
const LINUX_MS = 60 * 60_000;
const LOOK_MS = 400;
const OLDEST_MACOS = 14;
const GB = 1024 ** 3;
/** What the app leaves free, and the smallest disk that a workspace gets. */
export const NEEDED_BYTES = MACHINE_LIMITS.leastFreeBytes + MACHINE_SIZES.diskGb.least * GB;

/** What there is to know about this computer. Tests bring their own. */
export interface Computer {
  platform: NodeJS.Platform;
  chip: string;
  /** Of macOS, for example `14.6.1`. Empty elsewhere. */
  macos: string;
  hasGlibc: boolean;
  /** `off`: there is no such thing. `rights`: it is there, but not for this user. */
  virtualization: 'on' | 'off' | 'rights';
}

const ask = async (command: string, ...args: string[]): Promise<string> =>
  promisify(execFile)(command, args, { timeout: 10_000 }).then(({ stdout }) => stdout.trim(), () => '');

function mayUse(device: string): Computer['virtualization'] {
  if (!fs.existsSync(device)) return 'off';
  try {
    fs.accessSync(device, fs.constants.R_OK | fs.constants.W_OK);
    return 'on';
  } catch {
    return 'rights';
  }
}

export async function thisComputer(): Promise<Computer> {
  if (process.platform !== 'darwin') {
    const { glibcVersionRuntime } = (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header;
    return { platform: process.platform, chip: process.arch, macos: '', hasGlibc: glibcVersionRuntime !== undefined, virtualization: mayUse('/dev/kvm') };
  }
  const [macos, isApple, canRun] = await Promise.all([
    ask('/usr/bin/sw_vers', '-productVersion'),
    // A Node made for Intel says Intel, also on an Apple chip.
    ask('/usr/sbin/sysctl', '-n', 'hw.optional.arm64'),
    ask('/usr/sbin/sysctl', '-n', 'kern.hv_support'),
  ]);
  return { platform: 'darwin', chip: isApple === '1' ? 'arm64' : process.arch, macos, hasGlibc: true, virtualization: canRun === '0' ? 'off' : 'on' };
}

export function systemOf({ platform, chip }: Computer): VmSystem | null {
  const name = `${platform}-${chip}`;
  return Object.hasOwn(PROGRAMS, name) ? (name as VmSystem) : null;
}

/** Free space where the folder is or will be. */
export function freeBytes({ dir }: VmFolder): number {
  let at = dir;
  while (!fs.existsSync(at)) at = path.dirname(at);
  const { bavail, bsize } = fs.statfsSync(at);
  return bavail * bsize;
}

/** Looks only. Nothing is made or loaded. */
export function whatIsMissing(folder: VmFolder, computer: Computer, free = freeBytes(folder)): PlaceCheck {
  const { platform, chip, macos, hasGlibc, virtualization } = computer;
  if (platform === 'darwin' && chip !== 'arm64') return { isPossible: false, why: 'chip', found: chip };
  if (!systemOf(computer) || !hasGlibc) return { isPossible: false, why: 'system', found: `${platform} ${chip}` };
  if (platform === 'darwin' && !(parseInt(macos, 10) >= OLDEST_MACOS)) return { isPossible: false, why: 'system', needed: `macOS ${OLDEST_MACOS}`, found: macos };
  if (virtualization !== 'on') return { isPossible: false, why: 'virtualization', found: virtualization };
  const problem = folderProblem(folder);
  if (problem) return { isPossible: false, why: 'folder', found: problem };
  if (free < NEEDED_BYTES) return { isPossible: false, why: 'space', needed: gb(NEEDED_BYTES), found: gb(free) };
  return { isPossible: true };
}
const gb = (bytes: number): string => String(Math.floor(bytes / GB));

const HERE = process.platform === 'darwin' ? 'Mac' : 'computer';

/** Read by the owner. */
export function whyNotHere(check: Exclude<PlaceCheck, { isPossible: true }>): string {
  const { why, needed, found } = check;
  switch (why) {
    case 'chip': return 'This Mac has an Intel chip, and that cannot do it.';
    case 'system': return needed ? `It needs ${needed} or newer. This Mac has ${found || 'an older one'}.` : `The program that runs the workspaces does not exist for this computer (${found}).`;
    case 'space': return `It needs ${needed} GB of free space. There are ${found}.`;
    case 'virtualization':
      if (found === 'rights') return 'You may not use the virtualization of this computer yet. In the Terminal: sudo usermod -aG kvm "$USER". Then sign out and in again.';
      return process.platform === 'darwin'
        ? 'This Mac cannot run a computer inside itself. Perhaps it is one already.'
        : 'Virtualization is switched off in this computer. Switch it on in its start-up menu (the word is VT-x, SVM or Virtualization), then press Check again.';
    case 'program': return 'The program that runs the workspaces is not there yet.';
    case 'folder': return found!;
  }
}

export interface PrepareOptions extends Omit<MsbOptions, 'lock'> {
  system: VmSystem;
  /** What the second lock needs to know. Null where there is none. */
  lock: MsbOptions['lock'];
  /**
   * Makes a small workspace with this program, lets it work, and deletes it. Throws when something of it does not work.
   * Says whether it has reached the internet.
   */
  tryOne(msb: Msb, image: string, signal?: AbortSignal): Promise<{ hasInternet: boolean }>;
  say?: (step: MakeStep) => void;
  signal?: AbortSignal;
  /** Tests bring small ones. */
  program?: NpmPackage;
  images?: readonly string[];
}

/**
 * Loads what is not there yet and tries it. Stopped before it was ever ready, it leaves nothing behind. Something that
 * was prepared before stays as it is until the new one has come.
 */
export async function prepare(o: PrepareOptions): Promise<Prepared> {
  const { folder, signal } = o;
  const problem = folderProblem(folder);
  if (problem) throw new PlaceTrouble('folder', problem);
  const wasReady = readPrepared(folder) !== null || isSetUp(folder);
  try {
    makeFolder(folder);
    await getProgram(o);
    signal?.throwIfAborted();
    const image = await getLinux(o);
    signal?.throwIfAborted();
    o.say?.({ at: 'start' });
    const { secondLock, said } = await tryIt(o, image);
    signal?.throwIfAborted();
    const prepared: Prepared = { dir: folder.dir, version: MSB_VERSION, image, secondLock, ...(said ? { said } : {}), at: Date.now() };
    writePrepared(folder, prepared);
    return prepared;
  } catch (error) {
    if (signal?.aborted && !wasReady) await removeFolder(folder);
    signal?.throwIfAborted();
    throw error;
  }
}

async function getProgram({ folder, network, say, signal, system, program = PROGRAMS[system] }: PrepareOptions): Promise<void> {
  say?.({ at: 'program' });
  if (await areWhole(program.files, folder.program)) return;
  const archive = path.join(folder.tmp, 'program.tgz');
  const fresh = path.join(folder.dir, 'program.new');
  try {
    fs.rmSync(fresh, { recursive: true, force: true });
    await loadPackage(program, archive, {
      network,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(PROGRAM_MS)]) : AbortSignal.timeout(PROGRAM_MS),
      say: (done) => say?.({ at: 'program', bytes: { done, all: program.bytes } }),
    });
    fs.mkdirSync(fresh, { mode: 0o700 });
    await unpack(archive, program.files, fresh, signal);
    fs.rmSync(folder.program, { recursive: true, force: true });
    fs.renameSync(fresh, folder.program);
  } catch (error) {
    signal?.throwIfAborted();
    fs.rmSync(fresh, { recursive: true, force: true });
    throw new PlaceTrouble('download', `The program that runs the workspaces could not be loaded. Is this ${HERE} online? Then try again.`, error);
  } finally {
    fs.rmSync(archive, { force: true });
  }
}

/** The program says nothing while it loads, so the app looks at how its files grow. One that is finished goes away. */
async function watchLoading(folder: VmFolder, say: (done: number) => void, signal: AbortSignal): Promise<void> {
  const dir = path.join(folder.state, 'cache', 'tmp');
  const most = new Map<string, number>();
  while (!signal.aborted) {
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      if (!name.endsWith('.part')) continue;
      const { size } = await fs.promises.stat(path.join(dir, name)).catch(() => ({ size: 0 }));
      most.set(name, Math.max(size, most.get(name) ?? 0));
    }
    say([...most.values()].reduce((sum, bytes) => sum + bytes, 0));
    await sleep(LOOK_MS, undefined, { signal }).catch(() => {});
  }
}

/** Loading reads only what has the right fingerprint, and it may need a proxy on this Mac. So it goes without the second lock. */
async function getLinux(o: PrepareOptions): Promise<string> {
  const { folder, network, say, signal, system, images = LINUX_IMAGES } = o;
  const { bytes: all } = LINUX.chips[system.endsWith('arm64') ? 'arm64' : 'x64'];
  const msb = new Msb({ folder, network, lock: null });
  const version = await msb.run(['--version'], { limitMs: 30_000, signal });
  signal?.throwIfAborted();
  if (version.code !== 0 || version.out.trim() !== `msb ${MSB_VERSION}`) {
    throw new PlaceTrouble('program', `The program that runs the workspaces does not start on this ${HERE}.`, new MsbFailed('--version', version.err || version.out));
  }
  const said: string[] = [];
  for (const image of images) {
    say?.({ at: 'linux', bytes: { done: 0, all } });
    const isOver = new AbortController();
    const watching = watchLoading(folder, (done) => say?.({ at: 'linux', bytes: { done: Math.min(done, all), all } }), isOver.signal);
    const { code, out, err } = await msb.run(['pull', image], { limitMs: LINUX_MS, signal, network: true });
    isOver.abort();
    await watching;
    signal?.throwIfAborted();
    // It may say that all is well and have nothing. What counts is what it has.
    if (code === 0 && (await hasLinux(msb, image, o))) {
      say?.({ at: 'linux', bytes: { done: all, all } });
      return image;
    }
    said.push(`${image.split('@')[0]}: ${err || out || 'it said nothing'}`);
  }
  throw new PlaceTrouble('download', `Linux for the workspaces could not be loaded. Is this ${HERE} online? Then try again.`, new MsbFailed('pull', said.join(' | ')));
}

async function hasLinux(msb: Msb, image: string, { signal, system }: PrepareOptions): Promise<boolean> {
  const { code, out } = await msb.run(['image', 'inspect', image, '--format', 'json'], { limitMs: 30_000, signal });
  if (code !== 0) return false;
  try {
    return (JSON.parse(out) as { digest?: unknown }).digest === LINUX.chips[system.endsWith('arm64') ? 'arm64' : 'x64'].digest;
  } catch {
    return false;
  }
}

/** Behind the second lock when it works there, and without it when it only works so. */
async function tryIt(o: PrepareOptions, image: string): Promise<Pick<Prepared, 'secondLock' | 'said'>> {
  const { folder, network, lock, signal, tryOne } = o;
  const attempt = async (msb: Msb): Promise<{ hasInternet: boolean } | { error: unknown }> => {
    try {
      return await tryOne(msb, image, signal);
    } catch (error) {
      signal?.throwIfAborted();
      return { error };
    }
  };
  const words = (error: unknown): string => (error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error));
  const locked = lock ? await attempt(new Msb({ folder, network, lock })) : undefined;
  if (locked && 'hasInternet' in locked && locked.hasInternet) return { secondLock: 'on' };

  const open = await attempt(new Msb({ folder, network, lock: null }));
  if ('error' in open) {
    // Perhaps only the second try had bad luck.
    if (locked && !('error' in locked)) return { secondLock: 'on' };
    throw new PlaceTrouble('does_not_start', `The first workspace did not start on this ${HERE}.`, open.error);
  }
  if (!locked) return { secondLock: 'not_here' };
  if ('error' in locked) return { secondLock: 'missing', said: words(locked.error).slice(0, 600) };
  // Without the internet nobody can say what the lock does to it.
  return open.hasInternet ? { secondLock: 'missing', said: 'it does not reach the internet in there' } : { secondLock: 'on' };
}

/** How big a workspace may be here: half of the processors and a quarter of the memory, within the limits. */
export function usualSize(): { processors: number; memoryMb: number; diskGb: number } {
  const { processors, memoryMb, diskGb } = MACHINE_SIZES;
  const within = (value: number, { least, most }: { least: number; most: number }): number => Math.min(Math.max(value, least), most);
  return {
    processors: within(Math.floor(os.cpus().length / 2), processors),
    memoryMb: within(Math.floor(os.totalmem() / 1024 ** 2 / 4 / 256) * 256, memoryMb),
    diskGb: diskGb.most,
  };
}
