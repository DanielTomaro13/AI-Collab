import type { AttachmentInput, ProviderId } from '../../shared/types.js';
import type { WorkflowView } from '../../shared/workflows.js';
import { apiFetch } from './api.js';

export interface BeginWorkflow {
  /** Chosen by the device, so the same tap sent twice begins one workflow. */
  id: string;
  workflowId: string;
  question: string;
  attachments?: AttachmentInput[];
  /** In the order in which they were shown. */
  agents: ProviderId[];
}

export type WorkflowAct = { do: 'stop' } | { do: 'from'; part: number; agent?: ProviderId };

/** Pictures take their time on a phone connection. */
const WITH_FILES_TIMEOUT_MS = 60_000;

export const workflowsApi = {
  async begin(threadId: string, input: BeginWorkflow): Promise<WorkflowView> {
    const res = await apiFetch<{ workflow: WorkflowView }>(`/api/threads/${encodeURIComponent(threadId)}/workflows`, {
      method: 'POST',
      body: JSON.stringify(input),
      ...(input.attachments?.length ? { timeoutMs: WITH_FILES_TIMEOUT_MS } : {}),
    });
    return res.workflow;
  },

  async act(id: string, what: WorkflowAct): Promise<WorkflowView> {
    const res = await apiFetch<{ workflow: WorkflowView }>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(what),
    });
    return res.workflow;
  },
};
