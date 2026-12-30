import type {
  ChosenView,
  LibraryChoice,
  LibraryEntry,
  LibraryItem,
  LibraryKind,
} from '../../shared/library.js';
import { apiFetch } from './api.js';

const addressOf = (kind: LibraryKind, id: string) => `/api/library/${kind}/${encodeURIComponent(id)}`;

export interface LibraryChange {
  item?: LibraryItem;
  note?: string;
  /** `updatedAt` of the version that was changed. A newer one on the Mac is not written over. */
  basedOn?: number;
}

export const libraryApi = {
  async list(): Promise<LibraryEntry[]> {
    return (await apiFetch<{ entries: LibraryEntry[] }>('/api/library')).entries;
  },

  async save(kind: LibraryKind, id: string, change: LibraryChange): Promise<LibraryEntry> {
    const body = JSON.stringify(change);
    return (await apiFetch<{ entry: LibraryEntry }>(addressOf(kind, id), { method: 'PUT', body })).entry;
  },

  /** One of ours goes back to the original, an own one is gone. */
  async remove(kind: LibraryKind, id: string): Promise<void> {
    await apiFetch(addressOf(kind, id), { method: 'DELETE' });
  },

  /** Changes what stays on in a conversation. */
  async choose(threadId: string, choice: LibraryChoice): Promise<ChosenView> {
    const body = JSON.stringify(choice);
    const address = `/api/threads/${encodeURIComponent(threadId)}`;
    return (await apiFetch<{ library: ChosenView }>(address, { method: 'PATCH', body })).library;
  },
};
