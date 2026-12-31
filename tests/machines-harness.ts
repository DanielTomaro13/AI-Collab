import { execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach } from 'vitest';
import { MachineLine, type LineOptions } from '../src/server/machines/line.js';
import { pretendPlace } from '../src/server/machines/places/pretend.js';
import type { MachineFolders, Place } from '../src/server/machines/places/types.js';
import { MADE_UP, SIZE } from './machines-made-up.js';

const undo: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step();
});
export const later = (step: () => Promise<unknown> | unknown): void => void undo.push(step);

export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-machine-')));
  later(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export interface PretendMachine {
  place: Place;
  ref: string;
  folders: MachineFolders;
  child: ChildProcess;
  line: MachineLine;
  /** A file in the folder of the conversation. */
  at(...names: string[]): string;
}

/** A pretend machine that is on, with an open line. Nothing of it is left after the test. */
export async function openMachine(o: LineOptions & { groups?: boolean } = {}): Promise<PretendMachine> {
  const place = pretendPlace({ dir: tempDir(), config: MADE_UP, groups: o.groups });
  const ref = await place.make({ id: 'm1', size: SIZE });
  later(() => place.remove(ref));
  await place.wake(ref);
  const folders = place.folders(ref);
  const child = place.line(ref);
  const line = await MachineLine.open(child, folders, o);
  return { place, ref, folders, child, line, at: (...names) => path.join(folders.work, ...names) };
}

/** Whether this process still does something. One that has ended and waits for its parent does not. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return false;
  }
}

export async function until(what: () => boolean, limitMs = 10_000): Promise<boolean> {
  for (const end = performance.now() + limitMs; performance.now() < end; await sleep(20)) if (what()) return true;
  return what();
}

/** A program that writes down its number as `<name>.pid` and then goes on for a long time. */
export const goesOn = (name: string): string => `sh -c 'echo $$ > "$0.tmp"; mv "$0.tmp" "$0.pid"; exec sleep 600' ${name}`;

/** Ways in which programs leave whoever started them. `perl`, because macOS has no `setsid`. */
const LEAVES = `LC_ALL=C perl -MPOSIX=setsid -e 'fork and exit; setsid; exec @ARGV'`;
const LEAVES_TWICE = `LC_ALL=C perl -MPOSIX=setsid -e 'fork and exit; setsid; fork and exit; exec @ARGV'`;
export const HIDING: Record<string, string> = {
  plain: `${goesOn('plain')} &`,
  nohup: `nohup ${goesOn('nohup')} > /dev/null 2>&1 &`,
  setsid: `${LEAVES} ${goesOn('setsid')}`,
  double: `${LEAVES_TWICE} ${goesOn('double')} > /dev/null 2>&1`,
  bare: `env -i PATH="$PATH" ${goesOn('bare')} &`,
  everything: `env -i PATH="$PATH" ${LEAVES_TWICE} ${goesOn('everything')} > /dev/null 2>&1 &`,
};

/** The numbers that programs have written down in a folder. */
export async function numbersIn(folder: string, names: string[]): Promise<Record<string, number>> {
  const files = names.map((name) => path.join(folder, `${name}.pid`));
  if (!(await until(() => files.every((file) => fs.existsSync(file))))) throw new Error(`Not all of them have started: ${fs.readdirSync(folder).join(' ')}`);
  const numbers = files.map((file) => Number(fs.readFileSync(file, 'utf8')));
  // Nothing may go on after a test, also when the test fails.
  later(() => numbers.filter(isAlive).forEach((pid) => process.kill(pid, 'SIGKILL')));
  return Object.fromEntries(names.map((name, i) => [name, numbers[i]!]));
}
