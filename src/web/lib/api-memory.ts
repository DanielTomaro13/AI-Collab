import type {
  AnswerSuggestion,
  GoesAlong,
  MemoryLine,
  MemoryView,
  SaveLine,
  SavedLine,
  SuggestionAnswer,
} from '../../shared/memory.js';
import type { ProviderId } from '../../shared/types.js';
import { apiFetch } from './api.js';

const lineAt = (id: string) => `/api/memory/lines/${encodeURIComponent(id)}`;
const send = <T>(address: string, method: 'POST' | 'PUT' | 'DELETE', body: unknown = {}) =>
  apiFetch<T>(address, { method, body: JSON.stringify(body) });

export const memoryApi = {
  view(): Promise<MemoryView> {
    return apiFetch('/api/memory');
  },

  /** A new line, a changed one, or one that comes back after a delete. */
  saveLine(id: string, line: SaveLine): Promise<SavedLine> {
    return send(lineAt(id), 'PUT', line);
  },

  /** What stood there. Null when another device was faster. */
  async removeLine(id: string): Promise<MemoryLine | null> {
    return (await send<{ removed: MemoryLine | null }>(lineAt(id), 'DELETE')).removed;
  },

  forgetEverything(): Promise<MemoryView> {
    return send('/api/memory', 'DELETE');
  },

  answer(id: string, given: AnswerSuggestion): Promise<SuggestionAnswer> {
    return send(`/api/memory/suggestions/${encodeURIComponent(id)}`, 'POST', given);
  },

  setSuggests(on: boolean): Promise<MemoryView> {
    return send('/api/memory/suggests', 'PUT', { on });
  },

  /** What the owner said no to may be suggested again. */
  askAgain(): Promise<MemoryView> {
    return send('/api/memory/refusals', 'DELETE');
  },

  goesAlong(agent: ProviderId, threadId: string | null): Promise<GoesAlong> {
    return apiFetch(`/api/memory/goes-along?${new URLSearchParams({ agent, ...(threadId ? { threadId } : {}) })}`);
  },

  /** Everything that is remembered, as Markdown. */
  file(): Promise<string> {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return apiFetch(`/api/memory/file?${new URLSearchParams({ timeZone })}`);
  },
};
