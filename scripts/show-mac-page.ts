import { spawn } from 'node:child_process';
import { loadConfig } from '../src/server/config.js';
import { openMacPage, type MacPageDeps } from '../src/server/connections/mac-page.js';
import type { DbClient } from '../src/server/db/client.js';

/** The address that works once, because everybody on this Mac can read what a program is started with. */
function openBrowser(address: string): void {
  spawn('/usr/bin/open', [address], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

/** Opens the page on this Mac, and ends when the owner is done with it. */
export async function showMacPage(db: DbClient, start?: MacPageDeps['start']): Promise<void> {
  const page = await openMacPage({ config: loadConfig(), db, ...(start ? { start } : {}) });
  // Only when somebody sits in front of it.
  const opens = process.platform === 'darwin' && process.stdout.isTTY;
  if (opens) openBrowser(page.once);
  process.stdout.write(`${opens ? 'The page opens in your browser. If it does not, open' : 'Open'} this address on your Mac:\n\n  ${page.url}\n\n`);
  process.stdout.write('Do not pass it on. Keep this window open while you use the page. To end it, press Ctrl+C.\n');
  let tidies: NodeJS.Timeout | undefined;
  const close = (): void => {
    tidies ??= setTimeout(() => process.stdout.write('\nIt takes away what it has begun. This can take half a minute.\n'), 2_500);
    void page.close();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, close);
  await page.ended;
  clearTimeout(tidies);
  process.stdout.write('\nThe page is closed.\n');
  // Work that does not listen, such as a request to a service, must not keep the window busy.
  setTimeout(() => process.exit(), 1_000).unref();
}

/** The one with this name or id, or all of them. Names on this Mac and in the Terminal may be written in different ways. */
export function findNamed<T extends { id: string; name: string }>(all: readonly T[], wanted: string, none: string, unknown: string): T[] {
  const name = wanted.normalize('NFC').toLowerCase();
  if (!name) throw new Error('Give the name of one of them, or "all".');
  const found = all.filter((one) => name === 'all' || one.id === wanted || one.name.normalize('NFC').toLowerCase() === name);
  if (found.length === 0) throw new Error(name === 'all' ? none : unknown);
  return found;
}
