import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChangedFile, ChangeSet } from '../src/shared/changes.js';
import type { MachineAnswer, MachineNews, ProjectChoice, ProjectHere, ProjectOffer } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, type MachineEngine } from './machines-engine.js';
import { read, write, type Files } from './project-ground.js';
import { Phone } from './signed-in-phone.js';

/**
 * The real server with a project, a pretend workspace and mock agents that run the commands of a question. Everything goes through
 * the routes, as a phone would do it, and the app can end and start again on the same data.
 */

/** For example another place than pretend workspaces. What of `ShopApp` looks into their folders is not possible then. */
type MachinesOptions = NonNullable<Parameters<typeof bootMachines>[0]>['machines'];

const roots: string[] = [];
export async function closeApps(): Promise<void> {
  await closeAll();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

export interface Answered {
  runId: string;
  messageId: string;
  status: string;
  content: string;
  /** Why it could not be written. */
  problem: string | null;
  notices: string[];
  /** The system prompt of the last call for it, with how things stand in the workspace. Empty: nobody was asked. */
  told: string;
  detail: MachineAnswer | null;
}

export class ShopApp {
  /** The one that runs now. */
  t!: MachineEngine;
  projectId = '';
  threadId = '';
  private phone: Phone | null = null;
  /** After a start of the app it signs in anew. */
  private phones = 0;
  /** So many calls of agents there were before the last question. */
  private asked = 0;

  private constructor(readonly root: string, private readonly env: Record<string, string>, private readonly machines: MachinesOptions) {}

  /** The folder is on the list and open for changes, and a conversation has its workspace on. */
  static async start(files: Files, { env = {}, machines }: { env?: Record<string, string>; machines?: MachinesOptions } = {}): Promise<ShopApp> {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-way-')));
    roots.push(root);
    const app = new ShopApp(root, env, machines);
    write(app.mac(), files);
    await app.boot();
    const { repo } = app.t.server;
    ({ id: app.projectId } = repo.createProject({ name: 'shop', path: app.mac() }));
    repo.setProjectChanges(app.projectId, true);
    for (const agent of ['claude', 'grok'] as const) app.allow(agent, {});
    app.threadId = await app.t.withMachine('The shop');
    return app;
  }

  mac = (...names: string[]): string => path.join(this.root, 'folders', 'shop', ...names);
  onMac = (): Record<string, string> => read(this.mac());
  /** In the copy of the project. */
  inside = (...names: string[]): string => this.t.at(this.threadId, this.here()!.inside!, ...names);
  /** Everything in the copy. */
  copy = (): Record<string, string> => read(this.inside());
  /** What lies in the folder of the workspace. */
  names = (): string[] => fs.readdirSync(this.t.at(this.threadId)).sort();
  /** What is kept on the Mac to compare with. */
  bases = (): string => this.t.server.config.paths.basesDir;

  async boot(): Promise<void> {
    this.t = await bootMachines({ root: this.root, env: this.env, machines: this.machines });
    this.phone = null;
  }

  /** The app ends as usual, and starts again. */
  async restart(): Promise<void> {
    await this.t.close();
    await this.boot();
  }

  /** What stands on the disk at this moment, as it would be found when everything ends now. Whatever goes on after this counts for nothing. */
  freeze(): void {
    const kept = `${this.root}-now`;
    if (fs.existsSync(kept)) return;
    // The index of the log is made anew from the log.
    fs.cpSync(this.root, kept, { recursive: true, verbatimSymlinks: true, filter: (from) => !from.endsWith('-shm') });
    roots.push(kept);
  }
  /** The app starts with what was on the disk at that moment. */
  async startFrozen(): Promise<void> {
    const kept = `${this.root}-now`;
    if (!fs.existsSync(kept)) throw new Error('It never came to this moment.');
    await this.t.close();
    fs.rmSync(this.root, { recursive: true, force: true });
    fs.renameSync(kept, this.root);
    await this.boot();
  }

  allow(agent: ProviderId, access: { files?: boolean; changes?: boolean }): void {
    this.t.server.repo.setAccessLimit(agent, { web: true, files: true, changes: true, ...access });
  }

  async onPhone(): Promise<Phone> {
    return (this.phone ??= await new Phone(this.t, `My phone ${(this.phones += 1)}`).setUp());
  }
  async look(project = this.projectId, thread: string | null = this.threadId): Promise<ProjectOffer> {
    const { status, body } = await (await this.onPhone()).ask<ProjectOffer>(`${this.route(thread)}/look?project=${project}`);
    if (status !== 200) throw new Error(JSON.stringify(body));
    return body;
  }
  /** As the screen does it: look, sign what stands there, send. */
  async choose(o: Partial<ProjectChoice> = {}, thread: string | null = this.threadId): Promise<number> {
    const choice = { project: this.projectId, media: false, suggests: true, ...o };
    const { challenges } = await this.look(choice.project, thread);
    const phone = await this.onPhone();
    const proof = phone.device.says(choice.media ? challenges!.media : challenges!.text);
    return (await phone.ask(this.route(thread), 'POST', { ...choice, proof })).status;
  }
  private route = (thread: string | null): string => (thread === null ? '/api/new-thread/project' : `/api/threads/${thread}/project`);
  change = async (body: object): Promise<number> => (await this.t.api(this.route(this.threadId), 'PATCH', body)).status;
  takeOut = async (): Promise<number> => (await this.t.api(this.route(this.threadId), 'DELETE')).status;
  find = async () => this.t.api<{ isNew?: boolean; error?: { message: string } }>(`${this.route(this.threadId)}/find`, 'POST', {});

  async begin(content: string, agent: ProviderId = 'claude'): Promise<string> {
    this.asked = this.t.calls.length;
    return (await this.t.start(this.threadId, 'parallel', { selectedAgents: [agent], content })).id;
  }
  async answered(runId: string): Promise<Answered> {
    const { status } = await this.t.finish(runId);
    const { t } = this;
    const message = t.messages(runId).findLast(({ role }) => role === 'assistant')!;
    const call = t.calls.slice(this.asked).findLast(({ phase }) => phase === 'direct');
    return {
      runId, messageId: message.id, status, content: message.content, problem: message.errorDetail ?? null, notices: t.notices(runId),
      told: call ? `${call.system}\n${call.prompt}` : '', detail: t.server.machines.answerOf(message.id),
    };
  }
  async ask(content: string, agent?: ProviderId): Promise<Answered> {
    return this.answered(await this.begin(content, agent));
  }

  news = (): MachineNews => this.t.server.machines.newsOf(this.threadId);
  here = (): ProjectHere | undefined => this.news().project;
  /** What the open screens of the conversation were told last. */
  told(): MachineNews {
    const all = this.t.server.repo.getEventsAfter(this.threadId, 0, 100_000).filter(({ type }) => type === 'machine.updated');
    return all.at(-1)!.payload as unknown as MachineNews;
  }

  async sets(): Promise<ChangeSet[]> {
    return (await this.t.api<{ changeSets: ChangeSet[] }>(`/api/threads/${this.threadId}/changes`)).body.changeSets;
  }
  /** The changes that wait. */
  async card(): Promise<ChangeSet | undefined> {
    return (await this.sets()).find(({ status }) => status === 'open');
  }
  waiting = async (): Promise<string[]> => (await this.card())?.files.map((file) => file.path).sort() ?? [];
  file = async (name: string): Promise<ChangedFile | undefined> => (await this.card())?.files.find((file) => file.path === name);
  /** The owner looks at these, takes them and leaves out the others. */
  async apply(...names: string[]): Promise<{ status: number; id: string }> {
    const { id, files } = (await this.card())!;
    for (const { path: name, digest } of files) {
      const { status, body } = await this.t.api(`/api/changes/${id}/file`, 'POST', { path: name, digest, keep: names.length === 0 || names.includes(name) });
      if (status !== 200) throw new Error(JSON.stringify(body));
    }
    const taken = files.filter((file) => names.length === 0 || names.includes(file.path)).map((file) => ({ path: file.path, digest: file.digest }));
    return { status: (await this.t.api(`/api/changes/${id}/apply`, 'POST', { files: taken })).status, id };
  }
  undo = async (id: string): Promise<number> => (await this.t.api(`/api/changes/${id}/undo`, 'POST', {})).status;
  throwAway = async (): Promise<number> => (await this.t.api(`/api/changes/${(await this.card())!.id}`, 'DELETE')).status;
}
