import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { LibraryItem, LibraryKind } from '../../shared/library.js';
import { readItem } from './read-item.js';

/** Something that comes with the app. */
export interface Original {
  item: LibraryItem;
  /** Changes with the words that an agent gets, and with nothing else. */
  digest: string;
}

const FOLDERS: ReadonlyArray<[LibraryKind, folder: string]> = [
  ['role', 'agents'],
  ['skill', 'skills'],
  ['workflow', 'workflows'],
  ['schedule', 'schedules'],
];

const digestOf = ({ text, steps, files }: LibraryItem): string =>
  createHash('sha256').update(JSON.stringify([text, steps, files])).digest('hex');

/** Reads everything that comes with the app. A file that cannot be read is left out and told. */
export function readShipped(dir: string, onProblem: (file: string, problem: string) => void): Original[] {
  return FOLDERS.flatMap(([kind, folder]) =>
    listFiles(path.join(dir, folder), kind).flatMap(({ id, file }) => {
      try {
        const { item } = readItem(kind, id, fs.readFileSync(file, 'utf8'));
        return [{ item, digest: digestOf(item) }];
      } catch (err) {
        onProblem(path.relative(dir, file), err instanceof Error ? err.message : String(err));
        return [];
      }
    }),
  );
}

function listFiles(folder: string, kind: LibraryKind): { id: string; file: string }[] {
  if (!fs.existsSync(folder)) return [];
  const names = fs.readdirSync(folder).sort();
  if (kind !== 'skill') {
    return names
      .filter((name) => name.endsWith('.md'))
      .map((name) => ({ id: name.slice(0, -'.md'.length), file: path.join(folder, name) }));
  }
  return names
    .map((id) => ({ id, file: path.join(folder, id, 'SKILL.md') }))
    .filter(({ file }) => fs.existsSync(file));
}
