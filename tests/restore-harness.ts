import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NO_ENV_FILE } from './no-env-file.js';

/** The commands for backups, with the data of an app that a test starts and stops. `root` is the one of `bootEngine`. */

const roots: string[] = [];

export function newRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-restore-')));
  roots.push(root);
  return root;
}

export function removeRoots(): void {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

export const dbOf = (root: string): string => path.join(root, 'app/data/ai-collab.db');

async function run(root: string, script: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', `scripts/${script}.ts`, ...args], {
    env: { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, PORT: '0', AI_COLLAB_DATA_DIR: path.dirname(dbOf(root)) },
  });
  return stdout;
}

/** Also while the app runs. */
export const backUp = (root: string, copy: string): Promise<string> => run(root, 'backup-db', [copy]);
/** While the app does not run. */
export const restore = (root: string, copy: string): Promise<string> => run(root, 'restore-db', ['--from', copy, '--yes']);
