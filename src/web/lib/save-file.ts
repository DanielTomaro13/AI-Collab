import { exportFileName } from '../../shared/file-name.js';
import { api } from './api.js';

/** Saves a conversation as a text file. True when it went to the downloads. */
export async function saveConversation(threadId: string, title: string): Promise<boolean> {
  return saveText(exportFileName(title), await api.exportThreadMarkdown(threadId));
}

/** Saves Markdown as a file. True when it went to the downloads. */
export const saveText = (name: string, text: string): Promise<boolean> => saveFile(new File([text], name, { type: 'text/markdown' }));

/**
 * A phone offers where to put it, because a download from an app on the Home Screen is hard to find again. True when it
 * went to the downloads.
 */
export async function saveFile(file: File): Promise<boolean> {
  if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return false;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return false;
      // Too much time may have passed since the tap. A download needs no permission.
    }
  }
  const url = URL.createObjectURL(file);
  download(url, file.name);
  // Safari starts the download only after this function has ended.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

function download(url: string, name: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
}

/**
 * A file that the Mac sends straight out of a workspace. The browser takes it by itself, however large it is. Asked first
 * for a few bytes, so that a refusal is said here and is not saved as a file. Resolves to a sentence when it did not work.
 */
export async function saveFromAddress(url: string, name: string): Promise<string | null> {
  const stop = new AbortController();
  try {
    const res = await fetch(url, { credentials: 'same-origin', signal: stop.signal });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      return body?.error?.message ?? 'Could not save this file. Try again.';
    }
  } catch {
    return 'Your Mac is needed for that, and it cannot be reached. Try again later.';
  } finally {
    stop.abort();
  }
  download(url, name);
  return null;
}
