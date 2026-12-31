import fs from 'node:fs';
import path from 'node:path';
import type { BackHere, BackTo, GoBack, MachineAnswer, MachineDetail, MachineNews, WentBack } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { loadConfig } from '../src/server/config.js';
import { pretendPlace } from '../src/server/machines/places/pretend.js';
import type { Place } from '../src/server/machines/places/types.js';
import { run, type MachineEngine } from './machines-engine.js';
import { read } from './project-ground.js';

/** Questions, answers and going back, as a phone does it with the real server and a pretend workspace. */

export type Refused = { error: { message: string; problem?: string } };

/** What a command writes into the file by which a test sees which moment this is. */
export const note = (text: string): string => run(`printf ${text} > note.txt`);

export class Talk {
  constructor(readonly t: MachineEngine, readonly threadId: string) {}

  static async in(t: MachineEngine, title = 'Price list'): Promise<Talk> {
    return new Talk(t, await t.withMachine(title));
  }

  get id(): string {
    return this.t.store.ofThread(this.threadId)!.id;
  }

  /** Gives the message of the answer. */
  async ask(content: string, agent: ProviderId = 'claude', more: object = {}): Promise<string> {
    const { id } = await this.t.start(this.threadId, 'parallel', { selectedAgents: [agent], content, ...more });
    await this.t.finish(id);
    return this.t.messages(id).findLast(({ role }) => role === 'assistant')!.id;
  }

  back = (body: GoBack | object, id = this.id) => this.t.api<WentBack & Refused>(`/api/machines/${id}/back`, 'POST', body);
  answer = async (messageId: string): Promise<MachineAnswer> => (await this.t.api<MachineAnswer>(`/api/messages/${messageId}/steps`)).body;
  detail = async (): Promise<MachineDetail> => (await this.t.api<{ machine: MachineDetail }>(`/api/machines/${this.id}`)).body.machine;
  news = (): MachineNews => this.t.server.machines.newsOf(this.threadId);

  /** What stands in the file of `note`. Null: there is no such file, or no workspace. */
  noted(): string | null {
    const ref = this.t.store.ofThread(this.threadId)?.ref;
    const at = ref && path.join(this.t.home, ref, 'work', 'note.txt');
    return at && fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null;
  }

  /** All that a refusal must not change: the rows, and everything that lies there. */
  now(): string {
    const { db } = this.t.server.repo;
    const tables = ['machine_states', 'machine_answers', 'machine_files', 'machine_results', 'machine_projects', 'machine_project_files'];
    const machines = db.all('SELECT id, ref, made_at, same_state, undo_state, went_back_at, last_answer FROM machines ORDER BY id');
    return JSON.stringify([machines, tables.map((table) => db.all(`SELECT * FROM ${table}`)), read(this.t.home)]);
  }
}

export const isWay = (back: BackHere | undefined): (BackTo & { canTryAgain: boolean }) | null => (back && 'at' in back ? back : null);

/** Like the one that an app with this root would have, but nobody can go back there. */
export function placeWithoutStates(root: string): Place {
  // Without this setting its folder would be in the home of whoever runs the tests.
  const env = { AI_COLLAB_PRETEND_WORKSPACES: 'true', AI_COLLAB_DEFAULT_TRANSPORT: 'mock', AI_COLLAB_DATA_DIR: path.join(root, 'app/data') };
  const config = loadConfig(env, { envFilePath: null, baseEnv: {} });
  if (!config.paths.machinesDir.startsWith(root)) throw new Error('This would be outside of the folder of the test.');
  const { states: _none, ...place } = pretendPlace({ dir: config.paths.machinesDir, config });
  return place;
}
