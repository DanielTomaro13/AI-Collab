import type { ChosenTexts } from '../../shared/library.js';
import type { DbClient } from './client.js';

/** What is chosen from the library in a conversation, as it was then. */
export function readChosenTexts(db: DbClient, threadId: string): ChosenTexts | null {
  const row = db.get<{ library_json: string | null }>('SELECT library_json FROM threads WHERE id = ?', threadId);
  return row?.library_json ? (JSON.parse(row.library_json) as ChosenTexts) : null;
}

export function writeChosenTexts(db: DbClient, threadId: string, { role, skills = [] }: ChosenTexts): void {
  const chosen: ChosenTexts = { ...(role ? { role } : {}), ...(skills.length > 0 ? { skills } : {}) };
  db.run(
    'UPDATE threads SET library_json = ? WHERE id = ?',
    Object.keys(chosen).length > 0 ? JSON.stringify(chosen) : null,
    threadId,
  );
}
