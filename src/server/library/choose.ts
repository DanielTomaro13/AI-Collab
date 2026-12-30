import {
  chosenTexts,
  isTooLongTogether,
  LIBRARY_LIMITS,
  type ChosenTexts,
  type LibraryChoice,
  type TurnText,
} from '../../shared/library.js';
import { refusal } from './refuse.js';
import type { Library } from './types.js';

type LibraryText = TurnText & { id: string };

function take(library: Library, kind: 'role' | 'skill', id: string): LibraryText {
  const text = library.textOf(kind, id);
  if (!text) throw refusal('gone', 404);
  return text;
}

function assertFits(chosen: ChosenTexts): void {
  if (isTooLongTogether(chosenTexts(chosen))) throw refusal('too_long_together', 422, { title: chosen.role?.name });
}

/** What is chosen in the conversation after this change, as copies. Null when the change says nothing. */
export function changeChoice(library: Library, now: ChosenTexts | null, change: LibraryChoice): ChosenTexts | null {
  const { role: roleId, keepSkill = [], dropSkill } = change;
  const keep = [keepSkill].flat();
  if (roleId === undefined && keep.length === 0 && !dropSkill) return null;
  let { role, skills = [] } = now ?? {};
  if (roleId !== undefined) {
    // The skills that came along with a role go with it.
    const cameAlong = role ? (library.get('role', role.id)?.item.skills ?? []) : [];
    skills = skills.filter(({ id }) => !cameAlong.includes(id));
    role = roleId === null ? undefined : take(library, 'role', roleId);
    const comeAlong = role ? (library.get('role', role.id)?.item.skills ?? []) : [];
    for (const id of comeAlong) {
      const skill = skills.some((one) => one.id === id) ? undefined : library.textOf('skill', id);
      if (skill) skills = [...skills, skill];
    }
  }
  if (dropSkill) skills = skills.filter(({ id }) => id !== dropSkill);
  for (const id of keep) {
    if (skills.some((one) => one.id === id)) continue;
    if (skills.length >= LIBRARY_LIMITS.skills) throw refusal('too_many_skills', 422);
    skills = [...skills, take(library, 'skill', id)];
  }
  const chosen = { ...(role ? { role } : {}), skills };
  assertFits(chosen);
  return chosen;
}

/** All texts for one message: what stays on in the conversation, then the skills it was given itself. */
export function textsForMessage(library: Library, chosen: ChosenTexts | null, skills: readonly string[]): TurnText[] {
  const kept = chosen?.skills ?? [];
  const isKept = (id: string) => kept.some((one) => one.id === id);
  const added = [...new Set(skills)].filter((id) => !isKept(id)).map((id) => take(library, 'skill', id));
  const all = { ...chosen, skills: [...kept, ...added] };
  assertFits(all);
  return chosenTexts(all);
}
