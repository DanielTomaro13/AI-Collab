import fs from 'node:fs';
import path from 'node:path';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import type { AgentAccess } from '../src/shared/access.js';
import type { MessageRecord, ProviderId, ThreadRecord } from '../src/shared/types.js';
import { bootEngine, type Call } from './engine-harness.js';
import { watchChanges } from './watched-changes.js';

export const SHOP: Record<string, string> = {
  'src/cart.js': 'export const cart = [];\n// CART_TEXT\n',
  'src/total.js': 'export const total = 0;\n// TOTAL_TEXT\n',
  'README.md': '# Shop\nREADME_TEXT\n',
};

/** The mark that this call was told to write in front of every line of a block. */
export const markOf = (call: Call): string => /@@\w{6}/.exec(call.system)?.[0] ?? '@@absent';

export function change(call: Call, file: string, old: string, text: string): string {
  const mark = markOf(call);
  return `${mark} ABOUT ${file}: ABOUT_TEXT\n${mark} CHANGE ${file}\n${old}\n${mark} TO\n${text}\n${mark} END`;
}

export function newFile(call: Call, file: string, text: string): string {
  const mark = markOf(call);
  return `${mark} NEW ${file}\n${text}\n${mark} END`;
}

export const ask = (call: Call, file: string): string => `${markOf(call)} OPEN ${file}`;

/** The engine on mock agents, with a project folder that is open for changes and with the real service for changes. */
export async function bootChanges(opts: Parameters<typeof bootEngine>[0] = {}) {
  const t = await bootEngine(opts);
  for (const [file, text] of Object.entries(SHOP)) {
    fs.mkdirSync(path.dirname(path.join(t.projectDir, file)), { recursive: true });
    fs.writeFileSync(path.join(t.projectDir, file), text);
  }
  const { repo, adapters } = t.server;
  const service = watchChanges(t.server.changes, t.server.db);
  const project = repo.createProject({ name: 'Corner shop', path: t.projectDir });
  repo.setProjectChanges(project.id, true);
  const limit = (agent: ProviderId, access: Partial<AgentAccess> = {}): void =>
    repo.setAccessLimit(agent, { web: false, files: true, changes: true, ...access });
  for (const agent of ['antigravity', 'claude', 'grok', 'codex'] as const) limit(agent);
  return {
    ...t,
    service,
    copiesDir: copiesDirFor(t.server.config.sandboxDir),
    /** Hears of an event at the moment when it is announced. */
    listen(threadId: string, heard: (type: string) => void): void {
      const { eventBus } = t.server;
      const publish = eventBus.publish.bind(eventBus);
      eventBus.publish = (event) => {
        if (event.threadId === threadId) heard(event.type);
        return publish(event);
      };
    },
    project,
    limit,
    /** This agent has no file tools, so the app sends it texts. */
    withoutTools(agent: ProviderId): void {
      Object.assign(adapters.getCapabilities(agent).access!, { files: false });
    },
    conversation: (input: Parameters<typeof repo.createThread>[0] = {}): ThreadRecord =>
      repo.createThread({ title: 'Changes test', workspaceId: project.id, changeFiles: true, ...input }),
    answers: (runId: string): MessageRecord[] => t.messages(runId).filter((m) => m.role === 'assistant'),
    notices: (runId: string): string[] => t.events(runId, 'run.notice').map((e) => String(e.payload.message)),
    /** Everything that a page, the log of events or a lock screen could show. */
    shown: (threadId: string): string =>
      JSON.stringify([
        repo.listMessages(threadId),
        repo.listRuns(threadId).map((run) => [run, repo.listEventsForRun(run.id)]),
        t.pushes,
      ]),
  };
}
export type Changes = Awaited<ReturnType<typeof bootChanges>>;
