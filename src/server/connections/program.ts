import type { DbClient } from '../db/client.js';
import { programDirs, removeFolder, type ProgramConfig } from './program-files.js';
import { endProgram, programOf, type ProgramDeps, type RunningProgram } from './program-run.js';
import { ServiceError, type ConnectionRecord, type JsonObject, type RawTool, type ServiceClient } from './types.js';

export { keyAmong, programProblem, type ProgramTarget } from './program-files.js';
export { installProgram, resolvePackage, type PackageFacts } from './program-install.js';
export { endProgram, stopPrograms, type ProgramDeps } from './program-run.js';

type ToolList = Awaited<ReturnType<ServiceClient['listTools']>>;

/** Lets a caller go when it no longer waits. The program itself goes on for the others. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(new ServiceError('away', 'The call was stopped.'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** One user of a program. Several share it, and it may be started anew between two calls. */
class ProgramClient implements ServiceClient {
  private last: RunningProgram | null = null;
  private listed = new Map<string, string>();

  constructor(
    private readonly connection: ConnectionRecord,
    private readonly deps: ProgramDeps,
  ) {}

  async listTools(signal: AbortSignal): Promise<ToolList> {
    const program = programOf(this.connection, this.deps);
    await orAborted(program.session, signal);
    const list = await program.use((session) => session.listTools(signal), signal);
    this.last = program;
    this.listed = new Map(list.tools.map((tool: RawTool) => [tool.name, JSON.stringify(tool)]));
    return list;
  }

  async call(tool: string, args: JsonObject, o: { signal: AbortSignal; onSent(): void }): Promise<{ text: string; isError: boolean }> {
    const program = programOf(this.connection, this.deps);
    await orAborted(program.session, o.signal);
    if (this.last && this.last !== program) await this.compare(tool, o.signal);
    return program.use((session) => session.call(tool, args, o), o.signal);
  }

  /** After a new start the program may offer something else under the same name. Then nothing is sent. */
  private async compare(tool: string, signal: AbortSignal): Promise<void> {
    const before = this.listed.get(tool);
    await this.listTools(signal);
    if (before === undefined || this.listed.get(tool) !== before) {
      throw new ServiceError('away', 'The program began anew, and this tool is not the same any more.');
    }
  }

  /** The program ends by itself when nobody has used it for a while. */
  async close(): Promise<void> {}
}

/** `OpenService` for programs on this Mac. Starts the program when it does not run yet. */
export async function openProgram(connection: ConnectionRecord, signal: AbortSignal, deps: ProgramDeps): Promise<ServiceClient> {
  if (!('package' in connection.target)) throw new ServiceError('refused', 'This connection is not a program.');
  const client = new ProgramClient(connection, deps);
  await orAborted(programOf(connection, deps).use(async () => {}), signal);
  return client;
}

/** Ends the program and deletes its code and everything it stored. */
export async function removeProgram(id: string, o: { config: ProgramConfig; db: DbClient }): Promise<void> {
  await endProgram(id, o.db);
  removeFolder(programDirs(o.config, id).all);
}
