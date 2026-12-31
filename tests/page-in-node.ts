import { builtinEnvironments } from 'vitest/runtime';

/**
 * A page as in a browser, in a test that also needs the database. With `@vitest-environment jsdom` modules are taken
 * the way a browser takes them, and `node:sqlite` does not exist there. Goes in before anything that draws.
 */
await builtinEnvironments.jsdom.setup(globalThis, {});
