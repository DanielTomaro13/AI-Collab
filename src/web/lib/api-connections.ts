import type {
  AnswerBody,
  AnswerResult,
  ConnectionsOverview,
  ConnectionView,
  LowerBody,
  OwnerProof,
  ToolCallDetail,
  ToolCallView,
} from '../../shared/connections.js';
import { ApiClientError, apiFetch } from './api.js';

const connectionAt = (id: string) => `/api/connections/${encodeURIComponent(id)}`;
const threadAt = (id: string) => `/api/threads/${encodeURIComponent(id)}`;
const callAt = (id: string) => `/api/tool-calls/${encodeURIComponent(id)}`;

/** "Already answered" and the like are answers of the Mac too, whatever their status is. */
export async function resultOf(path: string, body: unknown): Promise<AnswerResult> {
  try {
    return (await apiFetch<{ result: AnswerResult }>(path, { method: 'POST', body: JSON.stringify(body) })).result;
  } catch (err) {
    if (err instanceof ApiClientError && err.result) return err.result;
    throw err;
  }
}

export const connectionsApi = {
  /** `thread`: also what is on there. `new` stands for the next conversation that this device begins. */
  overview(thread?: string): Promise<ConnectionsOverview> {
    return apiFetch(`/api/connections${thread ? `?thread=${encodeURIComponent(thread)}` : ''}`);
  },

  /** Only takes away. To allow more takes the page on the Mac. */
  async lower(id: string, change: LowerBody): Promise<ConnectionView> {
    const body = JSON.stringify(change);
    return (await apiFetch<{ connection: ConnectionView }>(connectionAt(id), { method: 'PATCH', body })).connection;
  },

  /** `thread: null` is the next conversation that this device begins. */
  switchOn(thread: string | null, connection: string, proof: OwnerProof): Promise<AnswerResult> {
    return resultOf('/api/connections/use', { thread, connection, proof });
  },

  async switchOff(thread: string, connection: string): Promise<void> {
    await apiFetch(`${threadAt(thread)}${connectionAt(connection).slice('/api'.length)}`, { method: 'DELETE' });
  },

  /** The oldest first. */
  async calls(thread: string): Promise<ToolCallView[]> {
    return (await apiFetch<{ calls: ToolCallView[] }>(`${threadAt(thread)}/tool-calls`)).calls;
  },

  async call(id: string): Promise<ToolCallDetail> {
    return (await apiFetch<{ call: ToolCallDetail }>(callAt(id))).call;
  },

  answer(id: string, answer: AnswerBody): Promise<AnswerResult> {
    return resultOf(`${callAt(id)}/answer`, answer);
  },

  /** The owner has looked what became of a step that may have been done. A scheduled task may do the same again. */
  async looked(id: string): Promise<void> {
    await apiFetch(`${callAt(id)}/looked`, { method: 'POST', body: '{}' });
  },

  /** From then on this device may say yes. `code` are the six digits on the Mac. */
  async setYesKey(key: { code: string; credentialId: string; spki: string; alg: number }): Promise<void> {
    await apiFetch('/api/yes-key', { method: 'POST', body: JSON.stringify(key) });
  },
};
