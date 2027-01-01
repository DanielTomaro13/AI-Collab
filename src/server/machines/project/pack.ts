import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * The texts of the base and of what was found in the workspace, one behind the other in one file for each conversation. Rows
 * in the database say where each begins. It is only ever added to, so an old row stays right, and it is no part of a backup.
 */

export const digestOf = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** So much may wait for the disk. */
const WAITING_BYTES = 8 * 1024 * 1024;

/** One folder for each conversation, so that it can go with it. */
export function baseDirOf(basesDir: string, threadId: string): string {
  if (!/^[\w-]{1,80}$/.test(threadId)) throw new Error('This is no id of a conversation.');
  return path.join(basesDir, threadId);
}

export const newPackName = (): string => `${randomBytes(9).toString('hex')}.pack`;

function placeOf(dir: string, name: string): string {
  if (!/^[0-9a-f]{18}\.pack$/.test(name)) throw new Error('This is no name of a pack.');
  return path.join(dir, name);
}

const { O_WRONLY, O_RDONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;

/** Adds texts. Only one at a time may be open for a file. */
export class PackWriter {
  private waiting: Uint8Array[] = [];
  private waitingBytes = 0;
  private writing: Promise<void> = Promise.resolve();
  private failure: unknown = null;

  /** `known`: where a content is already, so that it is not written twice. */
  private constructor(private readonly file: fsp.FileHandle, private end: number, private readonly known: Map<string, number>) {}

  static async open(dir: string, name: string, known: ReadonlyMap<string, number> = new Map()): Promise<PackWriter> {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = await fsp.open(placeOf(dir, name), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    const { size } = await file.stat();
    return new PackWriter(file, size, new Map([...known].filter(([, at]) => at < size)));
  }

  /** Gives the place at which it begins. It is on the disk only after `close`. */
  add(data: Uint8Array, digest: string): number {
    const there = this.known.get(digest);
    if (there !== undefined) return there;
    const at = this.end;
    this.known.set(digest, at);
    this.end += data.length;
    this.waiting.push(data);
    this.waitingBytes += data.length;
    this.writing = this.writing.then(() => this.write());
    return at;
  }

  private async write(): Promise<void> {
    if (this.failure || this.waiting.length === 0) return;
    const [data, bytes] = [Buffer.concat(this.waiting), this.waitingBytes];
    this.waiting = [];
    try {
      await this.file.writeFile(data);
    } catch (error) {
      this.failure = error;
    }
    this.waitingBytes -= bytes;
  }

  /** Resolves when there is room for more. */
  async room(): Promise<void> {
    if (this.waitingBytes > WAITING_BYTES) await this.writing;
    if (this.failure) throw this.failure;
  }

  /** Rejects when not all of it was written. Then none of the places may be used. */
  async close(): Promise<void> {
    try {
      await this.writing;
      if (this.failure) throw this.failure;
      await this.file.sync();
    } finally {
      await this.file.close();
    }
  }
}

/** A text at its place, or null when that is not what lies there any more. */
export type ReadPack = (text: { at: number | null; bytes: number; digest: string }) => Promise<Buffer | null>;

/** Calls `work` with a way to read. A file that is not there holds nothing. */
export async function withPack<T>(dir: string, name: string | null, work: (read: ReadPack) => Promise<T>): Promise<T> {
  const file = name === null ? null : await fsp.open(placeOf(dir, name), O_RDONLY | O_NOFOLLOW).catch(() => null);
  try {
    return await work(async ({ at, bytes, digest }) => {
      if (!file || at === null) return null;
      const data = Buffer.alloc(bytes);
      for (let length = 0; length < bytes; ) {
        const { bytesRead } = await file.read(data, length, bytes - length, at + length);
        if (bytesRead === 0) return null;
        length += bytesRead;
      }
      return digestOf(data) === digest ? data : null;
    });
  } finally {
    await file?.close();
  }
}

export const bytesOfPack = (dir: string, name: string | null): number =>
  name === null ? 0 : (fs.statSync(placeOf(dir, name), { throwIfNoEntry: false })?.size ?? 0);
