import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';

export interface MacPage {
  /** With what lets the browser in, once. */
  url: string;
  /** Resolves when the owner is done or the page was not used for a while. */
  ended: Promise<void>;
  close(): Promise<void>;
}

/** The page on this Mac on which the owner connects services, chooses their tools and takes them away again. */
export async function openMacPage(_deps: { config: AppConfig; db: DbClient }): Promise<MacPage> {
  throw new Error('Services cannot be connected yet.');
}
