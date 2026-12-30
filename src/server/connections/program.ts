import type { DbClient } from '../db/client.js';
import { programDirs, removeFolder, type ProgramConfig } from './program-files.js';
import { stopInstalling } from './program-install.js';
import { endProgram, programOf, type ProgramDeps, type RunningProgram } from './program-run.js';
import { ServiceError, type ConnectionRecord, type JsonObject, type ServiceClient } from './types.js';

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

const byName = (list: ToolList): Map<string, string> => new Map(list.tools.map((tool) => [tool.name, JSON.stringify(tool)]));

/** One user of a program. Several share it, and it may be started anew between two calls. */
class ProgramClient implements ServiceClient {
  /** The tools as the caller of this client saw them last, and the program that had them. */
  private shown: { by: RunningProgram; tools: Map<string, string> } | null = null;
  /** The tools of a program that was started after that, which the caller has not seen. */
  private offered: typeof this.shown = null;

  constructor(
    private readonly connection: ConnectionRecord,
    private readonly deps: ProgramDeps,
  ) {}

  async listTools(signal: AbortSignal): Promise<ToolList> {
    const program = await this.program(signal);
    const list = await program.use((session) => session.listTools(signal), signal);
    this.shown = { by: program, tools: byName(list) };
    return list;
  }

  async call(tool: string, args: JsonObject, o: { signal: AbortSignal; onSent(): void }): Promise<{ text: string; isError: boolean }> {
    const program = await this.program(o.signal);
    await this.checkUnchanged(tool, program, o.signal);
    return program.use((session) => session.call(tool, args, o), o.signal);
  }

  private async program(signal: AbortSignal): Promise<RunningProgram> {
    const program = programOf(this.connection, this.deps);
    await orAborted(program.session, signal);
    return program;
  }

  /**
   * After a new start the program may offer something else under the same name. Until the caller has listed the tools
   * again, only what is as it was shown is called.
   */
  private async checkUnchanged(tool: string, program: RunningProgram, signal: AbortSignal): Promise<void> {
    const { shown } = this;
    if (!shown || shown.by === program) return;
    if (this.offered?.by !== program) {
      this.offered = { by: program, tools: byName(await program.use((session) => session.listTools(signal), signal)) };
    }
    const before = shown.tools.get(tool);
    if (before === undefined || this.offered.tools.get(tool) !== before) {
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

/** Ends the program, also while it is being installed, and deletes its code and everything it stored. */
export async function removeProgram(id: string, o: { config: ProgramConfig; db: DbClient }): Promise<void> {
  await stopInstalling(id);
  await endProgram(id, o.db);
  removeFolder(programDirs(o.config, id).all);
}
