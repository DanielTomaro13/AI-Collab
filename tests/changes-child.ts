import { DatabaseSync } from 'node:sqlite';
import type { FileRef } from '../src/shared/changes.js';
import { openChanges } from './changes-harness.js';
import { countSteps } from './kill-at-step.js';

/** Started by `changes-apply.test.ts` as a program of its own. Applies or undoes a set and kills itself on the way. */
export interface ChildTask {
  root: string;
  what: 'apply' | 'undo';
  setId: string;
  files: FileRef[];
  killAt: number;
  hardLinks: boolean;
}

const task = JSON.parse(process.argv[2]!) as ChildTask;
const changes = openChanges(task.root);
// Every statement of its own is a step, so that it also stops before and after each saved record.
const steps = countSteps(task, [{ owner: DatabaseSync.prototype, names: ['exec'] }]);
if (task.what === 'apply') await changes.service.apply(task.setId, task.files);
else await changes.service.undo(task.setId);
process.stdout.write(String(steps()));
process.exit(0);
