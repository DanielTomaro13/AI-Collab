import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { swapFiles, takeBack } from '../src/server/changes/swap.js';
import type { SwapJob } from '../src/server/changes/types.js';

/**
 * Started by `file-changes-swap.test.ts` as a program of its own. Does one job and kills itself
 * before the step with the number `killAt`; when that step writes a text, after half of it.
 */
export interface ChildTask {
  job: SwapJob;
  what: 'swap' | 'takeBack';
  killAt: number;
  hardLinks: boolean;
  /** Written when the job says that the disk has no hard links. */
  plainDiskFile: string;
}

const task = JSON.parse(process.argv[2]!) as ChildTask;
let steps = 0;

function die(): never {
  process.kill(process.pid, 'SIGKILL');
  for (;;) {
    // The signal ends this.
  }
}

/** Counts the calls of these functions as steps. */
function count(owner: object, names: readonly string[]): void {
  const functions = owner as Record<string, (...args: unknown[]) => unknown>;
  for (const name of names) {
    const original = functions[name]!;
    functions[name] = function (this: unknown, ...args: unknown[]) {
      steps += 1;
      if (steps === task.killAt) die();
      return original.apply(this, args);
    };
  }
}

const { open } = fsp;
fsp.open = async (...args) => {
  const handle = await open(...args);
  const { writeFile } = handle;
  handle.writeFile = (async (text: string) => {
    steps += 1;
    if (steps === task.killAt) {
      await writeFile.call(handle, text.slice(0, text.length / 2));
      die();
    }
    return writeFile.call(handle, text);
  }) as typeof handle.writeFile;
  count(handle, ['chmod', 'sync']);
  return handle;
};
const { writeFileSync } = fs;
fs.writeFileSync = ((fd: number, text: string) => {
  steps += 1;
  if (steps === task.killAt) {
    writeFileSync(fd, text.slice(0, text.length / 2));
    die();
  }
  writeFileSync(fd, text);
}) as typeof fs.writeFileSync;
if (!task.hardLinks) {
  fs.linkSync = () => {
    throw Object.assign(new Error('No hard links here.'), { code: 'ENOTSUP' });
  };
}
count(fsp, ['open', 'mkdir', 'chmod', 'rm', 'rmdir', 'unlink', 'rename']);
count(fs, ['openSync', 'fchmodSync', 'fsyncSync', 'linkSync', 'renameSync', 'unlinkSync']);

if (task.what === 'swap') await swapFiles(task.job, () => writeFileSync(task.plainDiskFile, ''));
else await takeBack(task.job);
process.stdout.write(String(steps));
