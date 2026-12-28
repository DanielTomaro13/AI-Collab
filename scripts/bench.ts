import { askOnTerminal, runBench } from '../bench/cli.js';

const controller = new AbortController();
let destroyServer: (() => void) | null = null;

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (controller.signal.aborted) process.exit(130);
    process.stderr.write('\nStopping the running tasks. Press Ctrl+C again to quit at once.\n');
    controller.abort();
  });
}
// A closed terminal or pipe must not end the process before it has cleaned up.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
process.on('exit', () => destroyServer?.());

runBench(process.argv.slice(2), {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  confirm: process.stdin.isTTY ? askOnTerminal : null,
  signal: controller.signal,
  onServer: (destroy) => {
    destroyServer = destroy;
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
