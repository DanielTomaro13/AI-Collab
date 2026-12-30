const DRAFT_PREFIX = 'ai_collab_draft_';
const BRIEF_PREFIX = 'ai_collab_brief_';
const PLAN_PREFIX = 'ai_collab_plan_';
const NOTES_KEY = 'ai_collab_library_notes';
const PREFIXES = [DRAFT_PREFIX, BRIEF_PREFIX, PLAN_PREFIX, NOTES_KEY];

/** Text that was written but not sent or saved yet. It stays on this device until then. */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Without storage the text only lasts as long as the page
  }
}

export function readDraft(threadId: string | null): string {
  return read(`${DRAFT_PREFIX}${threadId ?? 'new'}`) ?? '';
}

export function writeDraft(threadId: string | null, value: string): void {
  write(`${DRAFT_PREFIX}${threadId ?? 'new'}`, value || null);
}

/** An empty text counts: the owner may be about to empty the brief. */
export function readUnsavedBrief(threadId: string): string | null {
  return read(`${BRIEF_PREFIX}${threadId}`);
}

export function writeUnsavedBrief(threadId: string, value: string | null): void {
  write(`${BRIEF_PREFIX}${threadId}`, value);
}

/** What the owner has changed and typed at the team's plan of a run, as JSON. */
export function readPlanChanges(runId: string): string | null {
  return read(`${PLAN_PREFIX}${runId}`);
}

export function writePlanChanges(runId: string, value: string | null): void {
  write(`${PLAN_PREFIX}${runId}`, value);
}

/** The lines that the owner added to things of the library and that the Mac does not have yet, as JSON. */
export function readUnsavedNotes(): string | null {
  return read(NOTES_KEY);
}

export function writeUnsavedNotes(value: string | null): void {
  write(NOTES_KEY, value);
}

export function clearAllDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (PREFIXES.some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}
