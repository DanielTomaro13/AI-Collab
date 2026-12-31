import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { z } from 'zod';
import { replaceFile, type VmFolder } from './vm-folder.js';

/**
 * The program that runs the workspaces is young. When a hole is found in it, a file in the public repository of this app
 * says from which version on it may go on, and older ones stay closed. The app only reads it: it says nothing about itself.
 * Nobody reads it unless workspaces are set up.
 */

export const ALLOWED_URL = 'https://raw.githubusercontent.com/DanielTomaro13/AI-Collab/main/workspace-program.json';
const LIMIT_MS = 4_000;
const MAX_BYTES = 4_096;
/** Two starts right after each other look once. */
const FRESH_MS = 5 * 60_000;
/** While nothing is started, once a day is enough. */
const DAY_MS = 24 * 60 * 60_000;

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const FileSchema = z.object({ microsandbox: z.object({ from: z.string().regex(VERSION) }) });
const SeenSchema = z.strictObject({ from: z.string().regex(VERSION), at: z.number() });
type Seen = z.infer<typeof SeenSchema>;

export interface Allowed {
  isAllowed: boolean;
  /** The last day on which somebody could look. Null: it was never possible. */
  lookedAt: number | null;
}

/** Whether `one` is older than `other`. */
export function isOlder(one: string, other: string): boolean {
  const [a, b] = [one, other].map((version) => version.split('.').map(Number)) as [number[], number[]];
  const at = a.findIndex((part, i) => part !== b[i]);
  return at !== -1 && a[at]! < b[at]!;
}

export interface AllowedOptions {
  folder: VmFolder;
  version: string;
  /** Gives the text of the file. Tests bring their own. */
  read?: () => Promise<string>;
  /** Where a company proxy is. */
  network?: Readonly<Record<string, string>>;
  now?: () => number;
}

export class AllowedVersions {
  private readonly file: string;
  private readonly now: () => number;
  /** What came out while there is no folder yet that could keep it. */
  private inMind: Seen | null = null;

  constructor(private readonly o: AllowedOptions) {
    this.file = path.join(o.folder.dir, 'allowed.json');
    this.now = o.now ?? Date.now;
  }

  /** What the last look said, without a new one. */
  known(): Allowed {
    const seen = this.seen();
    return { isAllowed: seen === null || !isOlder(this.o.version, seen.from), lookedAt: seen?.at ?? null };
  }

  /** Belongs before each start. Whoever cannot be reached changes nothing. */
  look = (): Promise<Allowed> => this.lookAfter(FRESH_MS);

  /** Asks only when nobody has asked for a day, however often this is called. */
  lookDaily = (): Promise<Allowed> => this.lookAfter(DAY_MS);

  private async lookAfter(ms: number): Promise<Allowed> {
    const seen = this.seen();
    const age = seen ? this.now() - seen.at : Infinity;
    if (age >= 0 && age < ms) return this.known();
    try {
      const { microsandbox } = FileSchema.parse(JSON.parse(await (this.o.read ?? (() => readPublic(this.o.network)))()));
      this.inMind = { from: microsandbox.from, at: this.now() };
      replaceFile(this.file, JSON.stringify(this.inMind));
    } catch {
      // Not online, or not a file that this version of the app understands. What was known before still counts.
    }
    return this.known();
  }

  private seen(): Seen | null {
    if (!fs.existsSync(this.file)) return this.inMind;
    try {
      return SeenSchema.parse(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      return null;
    }
  }
}

function readPublic(network: AllowedOptions['network']): Promise<string> {
  const signal = AbortSignal.timeout(LIMIT_MS);
  const agent = new https.Agent({ proxyEnv: { ...network } } as https.AgentOptions);
  return new Promise<string>((resolve, reject) => {
    https.get(ALLOWED_URL, { agent, signal }, (answer) => {
      const parts: Buffer[] = [];
      let bytes = 0;
      if (answer.statusCode !== 200) return void answer.destroy(new Error(`the answer was ${answer.statusCode}`)).once('error', reject);
      answer.on('data', (part: Buffer) => {
        bytes += part.length;
        if (bytes > MAX_BYTES) answer.destroy(new Error('it is too long'));
        else parts.push(part);
      });
      answer.once('error', reject);
      answer.once('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    }).once('error', reject);
  }).finally(() => agent.destroy());
}
