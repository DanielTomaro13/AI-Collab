import type {
  ChosenView,
  LibraryChoice,
  LibraryEntry,
  LibraryItem,
  LibraryKind,
} from '../../shared/library.js';
import { ApiClientError, apiFetch } from './api.js';

const addressOf = (kind: LibraryKind, id: string) => `/api/library/${kind}/${encodeURIComponent(id)}`;

export interface LibraryChange {
  item?: LibraryItem;
  note?: string;
  /** `updatedAt` of the version that was changed. A newer one on the Mac is not written over. */
  basedOn?: number;
}

export const libraryApi = {
  /** Null when nothing has changed since the version that is known here. */
  async list(known = ''): Promise<{ entries: LibraryEntry[]; version: string } | null> {
    try {
      return await apiFetch('/api/library', known ? { headers: { 'If-None-Match': known } } : {});
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 304) return null;
      throw err;
    }
  },

  async save(kind: LibraryKind, id: string, change: LibraryChange): Promise<LibraryEntry> {
    const body = JSON.stringify(change);
    return (await apiFetch<{ entry: LibraryEntry }>(addressOf(kind, id), { method: 'PUT', body })).entry;
  },

  /** One of ours goes back to the original, which is `entry`. An own one is gone. `removed` is what stood there. */
  remove(kind: LibraryKind, id: string): Promise<{ entry: LibraryEntry | null; removed?: LibraryEntry | null }> {
    return apiFetch(addressOf(kind, id), { method: 'DELETE' });
  },

  /** Changes what stays on in a conversation. */
  async choose(threadId: string, choice: LibraryChoice): Promise<ChosenView> {
    const body = JSON.stringify(choice);
    const address = `/api/threads/${encodeURIComponent(threadId)}`;
    return (await apiFetch<{ library: ChosenView }>(address, { method: 'PATCH', body })).library;
  },
};
