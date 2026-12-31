import type { Locator } from '@playwright/test';
import type { MessageRecord, RunRecord, ThreadRecord } from '../../src/shared/types.js';
import { fakeMessage, fakeRun, fakeThread, type FakeConversation } from './fakes.js';

const RECORDS = { isRecord: true, retentionDays: 14, storesNothing: false };
/** What a question was allowed, as its run keeps it. */
export const allowed = (more: Record<string, unknown> = {}): Record<string, unknown> => ({ access: { web: false, projectId: null, projectName: null, ...RECORDS, ...more } });

/** Claude alone was asked, with the workspace of the conversation, and is through. */
export function askedInWorkspace(
  { message, run, thread }: { message?: Partial<MessageRecord>; run?: Partial<RunRecord>; thread?: Partial<ThreadRecord> } = {},
): FakeConversation {
  return {
    thread: fakeThread({ title: 'A price list as a PDF', defaultAgents: ['claude'], defaultMode: 'parallel', ...thread }),
    runs: [
      fakeRun({
        mode: 'parallel', quality: 'fast', status: 'completed', selectedAgents: ['claude'], moderatorAgent: null, finishedAt: Date.now(),
        configSnapshot: allowed({ machine: { knowsYou: false } }), ...run,
      }),
    ],
    rounds: [],
    messages: [
      fakeMessage({
        id: 'prompt', role: 'user', kind: 'prompt', agentId: null, createdAt: Date.now() - 45_000,
        content: 'Make a PDF of three pages out of these prices, with a page for each country.',
      }),
      fakeMessage({
        id: 'draft-s1', content: 'The price list is ready: one page each for Austria, Germany and Italy. The prices are with tax.', ...message,
      }),
    ],
    workItems: [],
  };
}

/** The same, while Claude still writes. */
export const workingInWorkspace = (message: Partial<MessageRecord> = {}): FakeConversation =>
  askedInWorkspace({ message: { status: 'streaming', content: '', ...message }, run: { status: 'running', finishedAt: null } });

/** What in this part of the page sticks out at the side, or is too small for a finger. */
export const misfitsIn = (part: Locator): Promise<string[]> =>
  part.evaluate((root) => {
    const { right } = root.getBoundingClientRect();
    const say = (el: Element, what: string) => `${what}: ${el.className} ${el.textContent!.trim().slice(0, 40)}`;
    const all = [root, ...root.querySelectorAll('*')].filter((el) => el.checkVisibility() && !el.closest('.hidden-file-input'));
    return [
      ...all.filter((el) => el.getBoundingClientRect().right > Math.max(right, 0) + 1 && !el.closest('pre')).map((el) => say(el, 'sticks out')),
      ...all.filter((el) => el.matches('button, summary') && el.getBoundingClientRect().height < 43.5).map((el) => say(el, 'too small')),
    ];
  });
