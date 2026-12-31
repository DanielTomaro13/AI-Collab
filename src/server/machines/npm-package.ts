import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

/**
 * Loads one package from npm and takes single files out of it. npm itself is not asked, so nothing that a package brings
 * along is ever run. What comes is held against the fingerprints in the code before it is used.
 */

export interface PackageFile {
  /** Its name in the package, and where it goes to. */
  from: string;
  to: string;
  bytes: number;
  sha256: string;
  isProgram?: true;
}

export interface NpmPackage {
  url: string;
  bytes: number;
  sha512: string;
  files: readonly PackageFile[];
}

/** So long nothing may come before a download counts as broken. */
const SILENCE_MS = 30_000;
const BLOCK = 512;

/** What came is not what was asked for. */
export class WrongFingerprint extends Error {}

export interface LoadOptions {
  /** Where a company proxy is, as in the settings of a terminal. */
  network?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** How much has come so far. */
  say?: (bytes: number) => void;
}

/** Loads the package into a file. Nothing stays when it is not exactly the one that is meant. */
export async function loadPackage({ url, bytes, sha512 }: NpmPackage, to: string, { network, signal, say }: LoadOptions): Promise<void> {
  // Older versions of Node do not know `proxyEnv` and go straight out.
  const agent = new https.Agent({ proxyEnv: { ...network } } as https.AgentOptions);
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const request = https.get(url, { agent, signal, timeout: SILENCE_MS }, resolve);
      request.once('timeout', () => request.destroy(new Error('nothing came for too long')));
      request.once('error', reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`the answer was ${response.statusCode}`);
    }
    const hash = crypto.createHash('sha512');
    let come = 0;
    let told = 0;
    await pipeline(
      response,
      async function* look(chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          come += chunk.length;
          if (come > bytes) throw new WrongFingerprint('it is larger than it should be');
          hash.update(chunk);
          // Whoever shows it draws it anew each time.
          if (come - told >= bytes / 200 || come === bytes) say?.((told = come));
          yield chunk;
        }
      },
      // Opened at once. Otherwise the file could appear after it was deleted below.
      fs.createWriteStream(to, { fd: fs.openSync(to, 'w', 0o600) }),
      { signal },
    );
    if (come < bytes) throw new Error('it came only in part');
    if (hash.digest('base64') !== sha512) throw new WrongFingerprint('it has another fingerprint');
  } catch (error) {
    fs.rmSync(to, { force: true });
    throw error;
  } finally {
    agent.destroy();
  }
}

/** Whether all these files lie there as they should. */
export async function areWhole(files: readonly PackageFile[], dir: string): Promise<boolean> {
  for (const file of files) {
    const at = path.join(dir, file.to);
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== file.bytes) return false;
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(at)) hash.update(chunk as Buffer);
    if (hash.digest('hex') !== file.sha256) return false;
  }
  return true;
}

/** An archive of npm is a row of files. Each has a block that says its name and how long it is, and ends with a full block. */
function readHeader(block: Buffer): { name: string; bytes: number; isFile: boolean } | null {
  if (block.every((byte) => byte === 0)) return null;
  const text = (from: number, length: number): string => {
    const part = block.subarray(from, from + length);
    const end = part.indexOf(0);
    return part.subarray(0, end === -1 ? length : end).toString('utf8');
  };
  const octal = text(124, 12).trim();
  if (!/^[0-7]+$/.test(octal)) throw new WrongFingerprint('it is not an archive');
  const before = text(257, 5) === 'ustar' ? text(345, 155) : '';
  const kind = block[156]!;
  return { name: before ? `${before}/${text(0, 100)}` : text(0, 100), bytes: parseInt(octal, 8), isFile: kind === 0 || kind === 0x30 };
}

/** Takes these files out of an archive into an empty folder, and nothing else that is in it. */
export async function unpack(archive: string, files: readonly PackageFile[], dir: string, signal?: AbortSignal): Promise<void> {
  const missing = new Map(files.map((file) => [file.from, file]));
  await pipeline(
    fs.createReadStream(archive),
    zlib.createGunzip(),
    async (chunks: AsyncIterable<Buffer>) => {
      let block = Buffer.alloc(0);
      let skip = 0;
      let open: { handle: fs.promises.FileHandle; hash: crypto.Hash; left: number; file: PackageFile } | null = null;
      try {
        for await (const chunk of chunks) {
          let rest = chunk;
          while (rest.length > 0) {
            if (open) {
              const part = rest.subarray(0, open.left);
              await open.handle.appendFile(part);
              open.hash.update(part);
              open.left -= part.length;
              rest = rest.subarray(part.length);
              if (open.left > 0) continue;
              const { handle, hash, file } = open;
              open = null;
              await handle.sync();
              await handle.close();
              if (hash.digest('hex') !== file.sha256) throw new WrongFingerprint(`${file.from} has another fingerprint`);
              skip = (BLOCK - (file.bytes % BLOCK)) % BLOCK;
            } else if (skip > 0) {
              const part = Math.min(skip, rest.length);
              skip -= part;
              rest = rest.subarray(part);
            } else {
              const part = rest.subarray(0, BLOCK - block.length);
              block = Buffer.concat([block, part]);
              rest = rest.subarray(part.length);
              if (block.length < BLOCK) continue;
              const header = readHeader(block);
              block = Buffer.alloc(0);
              if (!header) continue;
              const file = header.isFile ? missing.get(header.name) : undefined;
              if (!file) {
                skip = Math.ceil(header.bytes / BLOCK) * BLOCK;
                continue;
              }
              if (header.bytes !== file.bytes) throw new WrongFingerprint(`${file.from} has another size`);
              missing.delete(header.name);
              const to = path.join(dir, file.to);
              fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
              const handle = await fs.promises.open(to, 'wx', file.isProgram ? 0o700 : 0o600);
              open = { handle, hash: crypto.createHash('sha256'), left: file.bytes, file };
            }
          }
        }
      } finally {
        await open?.handle.close();
      }
    },
    { signal },
  );
  if (missing.size > 0) throw new WrongFingerprint(`${[...missing.keys()].join(' and ')} is not in it`);
}
