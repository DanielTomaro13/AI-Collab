import fs from 'node:fs';
import { swapFiles, takeBack } from '../src/server/changes/swap.js';
import type { SwapJob } from '../src/server/changes/types.js';
import { countSteps } from './kill-at-step.js';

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
const write = fs.writeFileSync;
const steps = countSteps(task);

if (task.what === 'swap') await swapFiles(task.job, () => write(task.plainDiskFile, ''));
else await takeBack(task.job);
process.stdout.write(String(steps()));
