import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/server/config.js';
import { canonicalizePath } from '../src/server/sandbox/seatbelt.js';
import type { CliCheck } from './check-clis.js';

const NAME = 'Memory beside the app';
/** Claude Code cuts the name of a longer path here, and puts a digest behind it. */
const LONGEST_NAME = 200;

/** The project that a folder is part of: Claude Code keeps one set of notes for all of it. */
function projectAround(folder: string): string | null {
  const parent = path.dirname(folder);
  if (fs.existsSync(path.join(folder, '.git'))) return folder;
  return parent === folder ? null : projectAround(parent);
}

const namesIn = (folder: string): string[] => {
  try {
    return fs.readdirSync(folder).filter((name) => !name.startsWith('.'));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) return [];
    throw error;
  }
};

/** The folders in which Claude Code keeps notes about a project. Only a long path can have more than one. */
function notesOf(project: string, homeDir: string): string[] {
  const all = path.join(homeDir, '.claude/projects');
  const name = project.replace(/[^a-zA-Z0-9]/g, '-');
  const names = name.length <= LONGEST_NAME ? [name] : namesIn(all).filter((one) => one.startsWith(`${name.slice(0, LONGEST_NAME)}-`));
  return names.map((one) => path.join(all, one, 'memory')).filter((folder) => namesIn(folder).length > 0);
}

/**
 * Claude Code reads notes of its own at the start of every answer. In the folder in which the app starts it, there should
 * be none. Looks at names only. `hideNames`: for a report that is shown to others, because these names hold a path.
 */
export function checkMemory(config: Pick<AppConfig, 'sandboxDir'>, o: { hideNames?: boolean; homeDir?: string } = {}): CliCheck {
  const homeDir = o.homeDir ?? os.homedir();
  const warn = (summary: string, folders: string[], detail: string): CliCheck => ({
    name: NAME,
    status: 'warn',
    summary,
    detail: `${o.hideNames ? 'To see where: npm run doctor' : folders.join(', ')}. ${detail}`,
  });
  try {
    const folder = canonicalizePath(config.sandboxDir);
    const own = notesOf(folder, homeDir);
    if (own.length > 0) {
      return warn('Claude Code has notes of its own for the folder of the app', own, "Delete them, or they may reach Claude's answers.");
    }
    const project = projectAround(folder);
    const around = project && project !== folder ? notesOf(project, homeDir) : [];
    if (around.length > 0) {
      return warn(
        'the folder of the app is part of a project, and Claude Code has notes of its own for that',
        around,
        "They may reach Claude's answers. Delete them, or choose a folder outside of that project: AI_COLLAB_SANDBOX_DIR in .env.",
      );
    }
    return { name: NAME, status: 'pass', summary: 'Claude Code has no notes of its own for the folder of the app' };
  } catch {
    return { name: NAME, status: 'warn', summary: 'the notes that Claude Code keeps could not be looked at' };
  }
}
