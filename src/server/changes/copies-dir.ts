import path from 'node:path';

/**
 * Where the copies are that agents work on: next to the sandbox folder and never inside it, because
 * CLIs may write there. One folder per project, and in it one per run.
 */
export function copiesDirFor(sandboxDir: string): string {
  const sandbox = path.resolve(sandboxDir);
  return path.join(path.dirname(sandbox), `copies-${path.basename(sandbox)}`);
}
