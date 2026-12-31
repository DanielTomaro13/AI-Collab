import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileReason } from '../../shared/changes.js';
import { nameProblem, pathProblem } from './rules.js';

/**
 * What is beside a new file and beside the folders on the way to it, as names from the project folder
 * on. The folders of the way itself are left out.
 */
async function neighbours(folder: string, file: string, lists: Map<string, Promise<string[]>>): Promise<string[]> {
  const parts = file.split('/');
  const beside: string[] = [];
  for (let depth = 0; depth < parts.length; depth += 1) {
    const above = parts.slice(0, depth).join('/');
    const list = lists.get(above) ?? fsp.readdir(path.join(folder, above)).catch(() => []);
    lists.set(above, list);
    for (const name of await list) if (name !== parts[depth]) beside.push(above ? `${above}/${name}` : name);
  }
  return beside;
}

/**
 * Why agents may not write at this place of a real folder, as it is now. `lists` holds the folders that were opened, for the
 * next name. No folder is opened for a name that is refused by itself.
 */
export async function placeProblem(
  folder: string,
  name: string,
  isNew: boolean,
  lists: Map<string, Promise<string[]>>,
): Promise<FileReason | null> {
  const byName = nameProblem(name);
  if (byName) return byName;
  const beside = isNew ? await neighbours(folder, name, lists) : [name];
  return pathProblem(name, { files: new Map(beside.map((other) => [other, { mode: 0 }])), notCopied: [] });
}
