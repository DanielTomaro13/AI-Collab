import type { AnswerResult } from '../../shared/connections.js';
import type {
  ChangeProject, ChooseProject, GivenFile, GoBack, LowerMachines, MachineAnswer, MachineDetail, MachinesOverview, ProjectFound, ProjectOffer, WentBack,
} from '../../shared/machines.js';
import type { ThreadRecord } from '../../shared/types.js';
import { apiFetch, ApiClientError } from './api.js';
import { resultOf } from './api-connections.js';

/** What is at a path in a workspace: a folder, or a text in parts. As `InMachine` of the server. */
export type InWorkspace =
  | { kind: 'folder'; entries: WorkspaceEntry[]; next: number | null }
  | { kind: 'text'; text: string; lines: number; next: number | null; isCut: boolean };
export interface WorkspaceEntry {
  name: string;
  kind: 'file' | 'folder' | 'link' | 'other';
  bytes: number;
  changedAt: number;
}

/** Waking one, making a new one and trying its wall take a while, and the owner sees that it goes on. */
const SLOW_MS = 3 * 60_000;
/** For a file of 25 MB from a phone that is far from home. */
const FILE_MS = 15 * 60_000;

const of = (id: string) => `/api/machines/${encodeURIComponent(id)}`;
const inThread = (id: string) => `/api/threads/${encodeURIComponent(id)}/machine`;
/** The server takes nothing that has no JSON with it, so that no other site can send it. */
const post = <T>(path: string): Promise<T> => apiFetch(path, { method: 'POST', body: '{}', timeoutMs: SLOW_MS });

/** Workspaces, as the Mac has them. Nothing here makes one or allows more: that is only on the Mac. */
export const machinesApi = {
  overview: (): Promise<MachinesOverview> => apiFetch('/api/machines'),
  detail: async (id: string): Promise<MachineDetail> => (await apiFetch<{ machine: MachineDetail }>(of(id))).machine,
  lower: (body: LowerMachines): Promise<MachinesOverview> =>
    apiFetch('/api/machines', { method: 'PATCH', body: JSON.stringify(body), timeoutMs: SLOW_MS }),
  /** Tries again from inside what has to be closed. */
  check: (): Promise<MachinesOverview> => post('/api/machines/check'),
  stopAll: (): Promise<MachinesOverview> => post('/api/machines/stop'),
  stop: (id: string): Promise<MachinesOverview> => post(`${of(id)}/stop`),
  fresh: (id: string): Promise<MachinesOverview> => post(`${of(id)}/fresh`),
  wake: (id: string): Promise<MachinesOverview> => post(`${of(id)}/wake`),
  remove: (id: string): Promise<MachinesOverview> => apiFetch(of(id), { method: 'DELETE', timeoutMs: SLOW_MS }),
  /** To how it was before an answer, or to how it was before that. How it is now is kept first, which can take a while. */
  goBack: (id: string, to: GoBack): Promise<WentBack> => apiFetch(`${of(id)}/back`, { method: 'POST', body: JSON.stringify(to), timeoutMs: SLOW_MS }),

  /** A folder, or a part of a text. `from`: where the part before ended. */
  look: (id: string, path: string, from = 0): Promise<InWorkspace> =>
    apiFetch(`${of(id)}/files?${new URLSearchParams({ path, ...(from > 0 ? { from: String(from) } : {}) })}`),
  /** Straight out of the machine, for a link. */
  fileUrl: (id: string, path: string): string => `${of(id)}/file?${new URLSearchParams({ path })}`,

  switchOn: async (threadId: string, knowsYou?: boolean): Promise<ThreadRecord> =>
    (await apiFetch<{ thread: ThreadRecord }>(inThread(threadId), {
      method: 'PUT', body: JSON.stringify(knowsYou === undefined ? {} : { knowsYou }),
    })).thread,
  switchOff: async (threadId: string): Promise<ThreadRecord> =>
    (await apiFetch<{ thread: ThreadRecord }>(inThread(threadId), { method: 'DELETE', timeoutMs: SLOW_MS })).thread,

  give: (threadId: string, file: File): Promise<{ file: GivenFile; notice?: string }> =>
    apiFetch(`${inThread(threadId)}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name.replace(/\p{Cs}/gu, '_')) },
      body: file,
      timeoutMs: FILE_MS,
    }),
  /** Only before its message was sent. */
  takeBack: (threadId: string, fileId: string): Promise<unknown> =>
    apiFetch(`${inThread(threadId)}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' }),

  /** The question of this run does not wait for the workspace any more. */
  goOnWithout: (runId: string): Promise<{ ok: boolean }> => post(`/api/runs/${encodeURIComponent(runId)}/without-machine`),
  /** What an answer did there. Null: it had no workspace. */
  answer: (messageId: string): Promise<MachineAnswer | null> =>
    apiFetch<MachineAnswer>(`/api/messages/${encodeURIComponent(messageId)}/steps`).catch((err: unknown) => {
      if (err instanceof ApiClientError && err.status === 404) return null;
      throw err;
    }),
  /** A finished file that the app has copied to the Mac. */
  made: async (id: string, name: string): Promise<File> => {
    const res = await fetch(`/api/made/${encodeURIComponent(id)}`, { credentials: 'same-origin' }).catch(() => null);
    if (!res || (res.status >= 502 && res.status <= 504)) throw new Error('Your Mac cannot be reached right now. Try again later.');
    if (!res.ok) throw new Error(res.status === 404 ? 'This file is not there any more.' : 'Could not load this file. Try again.');
    const blob = await res.blob();
    return new File([blob], name, { type: typeOfFile(name) });
  },
};

/** Null: the next conversation that this device begins. */
const projectAt = (threadId: string | null) => (threadId === null ? '/api/new-thread/project' : `/api/threads/${encodeURIComponent(threadId)}/project`);

/** The copy of a project in the workspace of a conversation. */
export const projectApi = {
  /** What would go in. Nothing goes anywhere by it. */
  look: (threadId: string | null, project: string): Promise<ProjectOffer> =>
    apiFetch(`${projectAt(threadId)}/look?${new URLSearchParams({ project })}`, { timeoutMs: SLOW_MS }),
  choose: (threadId: string | null, body: ChooseProject): Promise<AnswerResult> => resultOf(projectAt(threadId), body),
  change: async (threadId: string, body: ChangeProject): Promise<void> => {
    await apiFetch(projectAt(threadId), { method: 'PATCH', body: JSON.stringify(body) });
  },
  find: (threadId: string): Promise<ProjectFound> => post(`${projectAt(threadId)}/find`),
  takeOut: async (threadId: string): Promise<void> => {
    await apiFetch(projectAt(threadId), { method: 'DELETE', timeoutMs: SLOW_MS });
  },
};

const TYPES: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv', md: 'text/markdown', txt: 'text/plain',
};
/** By its name, because the Mac says of every file only that it is one. */
export const typeOfFile = (name: string): string => TYPES[name.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream';
