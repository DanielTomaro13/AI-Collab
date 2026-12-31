import fs from 'node:fs';

const HELPER = new URL('./helper.mjs', import.meta.url);

let args: readonly string[] | undefined;

/**
 * What a place gives to Node inside the machine. The text of the helper goes along each time, so it always fits to this app.
 * It is written so that no shell on the way changes it, as long as it stands in single quotes.
 */
export function helperArgs(): readonly string[] {
  args ??= ['-e', `import("data:text/javascript;base64,${fs.readFileSync(HELPER, 'base64')}")`];
  return args;
}
