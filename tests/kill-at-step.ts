import fs from 'node:fs';
import fsp from 'node:fs/promises';

/**
 * Counts what the program does to files from now on, and kills it before the step with the number
 * `killAt`; when that step writes a text, after half of it. Returns how many steps there were so far.
 * `also` holds functions of other objects that count as steps.
 */
export function countSteps(
  { killAt, hardLinks }: { killAt: number; hardLinks: boolean },
  also: ReadonlyArray<{ owner: object; names: readonly string[] }> = [],
): () => number {
  let steps = 0;

  function die(): never {
    process.kill(process.pid, 'SIGKILL');
    for (;;) {
      // The signal ends this.
    }
  }

  /** Counts the calls of these functions as steps. */
  function count(owner: object, names: readonly string[]): void {
    const functions = owner as Record<string, (...args: unknown[]) => unknown>;
    for (const name of names) {
      const original = functions[name]!;
      functions[name] = function (this: unknown, ...args: unknown[]) {
        steps += 1;
        if (steps === killAt) die();
        return original.apply(this, args);
      };
    }
  }

  const { open } = fsp;
  fsp.open = async (...args) => {
    const handle = await open(...args);
    const { writeFile } = handle;
    handle.writeFile = (async (text: string) => {
      steps += 1;
      if (steps === killAt) {
        await writeFile.call(handle, text.slice(0, text.length / 2));
        die();
      }
      return writeFile.call(handle, text);
    }) as typeof handle.writeFile;
    count(handle, ['chmod', 'sync']);
    return handle;
  };
  const { writeFileSync } = fs;
  fs.writeFileSync = ((fd: number, text: string) => {
    steps += 1;
    if (steps === killAt) {
      writeFileSync(fd, text.slice(0, text.length / 2));
      die();
    }
    writeFileSync(fd, text);
  }) as typeof fs.writeFileSync;
  if (!hardLinks) {
    fs.linkSync = () => {
      throw Object.assign(new Error('No hard links here.'), { code: 'ENOTSUP' });
    };
  }
  count(fsp, ['open', 'mkdir', 'chmod', 'rm', 'rmdir', 'unlink', 'rename']);
  count(fs, ['openSync', 'fchmodSync', 'fsyncSync', 'linkSync', 'renameSync', 'unlinkSync']);
  for (const { owner, names } of also) count(owner, names);
  return () => steps;
}
