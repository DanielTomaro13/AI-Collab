import { exportFileName } from '../../shared/file-name.js';
import { api } from './api.js';

/**
 * Saves a conversation as a text file. A phone offers where to put it, because a download from an
 * app on the Home Screen is hard to find again. True when it went to the downloads.
 */
export async function saveConversation(threadId: string, title: string): Promise<boolean> {
  const text = await api.exportThreadMarkdown(threadId);
  const file = new File([text], exportFileName(title), { type: 'text/markdown' });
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
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  // Safari starts the download only after this function has ended.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
