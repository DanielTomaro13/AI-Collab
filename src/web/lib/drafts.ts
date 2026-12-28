const DRAFT_PREFIX = 'ai_collab_draft_';
const BRIEF_PREFIX = 'ai_collab_brief_';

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

export function clearAllDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(DRAFT_PREFIX) || key.startsWith(BRIEF_PREFIX)) localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}
