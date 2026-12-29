import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from '../src/server/config.js';

/**
 * The `.env` in this folder belongs to whoever uses the app here, and a program that is started in
 * this folder reads it. A setting that is given counts more, and an empty one counts as not there.
 */
export function withoutLinesOf(envFile: string): Record<string, string> {
  const text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  return Object.fromEntries(Object.keys(parseEnvFile(text)).map((key) => [key, '']));
}

/** Goes first into the environment of every program of the app that a test starts. */
export const NO_ENV_FILE = withoutLinesOf(fileURLToPath(new URL('../.env', import.meta.url)));
