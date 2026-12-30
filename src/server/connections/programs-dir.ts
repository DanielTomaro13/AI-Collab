import path from 'node:path';

/** Next to the sandbox folder and never inside it, because agents' programs may write there. One folder per connection. */
export function programsDirFor(sandboxDir: string): string {
  const sandbox = path.resolve(sandboxDir);
  return path.join(path.dirname(sandbox), `programs-${path.basename(sandbox)}`);
}
