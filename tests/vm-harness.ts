import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { vi } from 'vitest';
import type { NpmPackage } from '../src/server/machines/npm-package.js';
import { vmPlace, type VmOptions, type VmPlace, type VmTestOptions } from '../src/server/machines/places/vm.js';
import { LINUX_IMAGES, type Computer } from '../src/server/machines/prepare.js';
import { makeFolder, vmFolder } from '../src/server/machines/vm-folder.js';
import type { NetworkNow } from '../src/server/machines/wall-check.js';
import { later } from './machines-harness.js';

/** A package as npm makes one, with these files in it. */
export function packed(files: Record<string, string | Buffer>): Buffer {
  const blocks = Object.entries(files).flatMap(([name, content]) => {
    const body = Buffer.from(content);
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write('0000755\0', 100);
    head.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    head.write('        ', 148);
    head.write('0', 156);
    head.write('ustar\x0000', 257);
    head.write(`${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    return [head, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const STAND_IN = path.resolve('tests/msb-stand-in.mjs');
/** The stand-in for the program, in a package like the real one. */
const PROGRAM = `#!/bin/sh\nexec '${process.execPath}' '${STAND_IN}' "$0" "$@"\n`;
const LIBRARY = Buffer.alloc(3_000, 'library');
export const ARCHIVE = packed({
  'package/package.json': '{"scripts":{"postinstall":"touch ran"}}',
  'package/microsandbox.node': Buffer.alloc(70_000, 1),
  'package/bin/msb': PROGRAM,
  'package/lib/libkrunfw.so': LIBRARY,
});
const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');
export const PACKAGE: NpmPackage = {
  url: 'https://registry.npmjs.org/program.tgz',
  bytes: ARCHIVE.length,
  sha512: createHash('sha512').update(ARCHIVE).digest('base64'),
  files: [
    { from: 'package/bin/msb', to: 'bin/msb', bytes: PROGRAM.length, sha256: sha256(PROGRAM), isProgram: true },
    { from: 'package/lib/libkrunfw.so', to: 'lib/libkrunfw.so', bytes: LIBRARY.length, sha256: sha256(LIBRARY) },
  ],
};

/** Takes the place of npm. Everything that is asked of the internet comes here. */
export async function npm(answer: http.RequestListener = (_request, response) => response.end(ARCHIVE)): Promise<{ asked: string[] }> {
  const asked: string[] = [];
  const server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const spy = vi.spyOn(https, 'get').mockImplementation(((url: string, { signal, timeout }: https.RequestOptions, then: (response: http.IncomingMessage) => void) => {
    asked.push(url);
    return http.get(`http://127.0.0.1:${port}/`, { signal, timeout }, then);
  }) as typeof https.get);
  later(() => {
    spy.mockRestore();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { asked };
}

export const COMPUTER: Computer = {
  platform: 'linux', chip: process.arch === 'arm64' ? 'arm64' : 'x64', macos: '', hasGlibc: true, virtualization: 'on',
};
export const GB = 1024 ** 3;

/** Short, because the real program takes only short paths, and a Mac has long ones for what is temporary. */
export function shortDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/aic-'));
  later(() => {
    const locked = path.join(dir, 'vm', 'home');
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

export type Fault = Partial<Record<'hang' | 'half' | 'refuse' | 'nothing' | 'other' | 'silent' | 'late' | 'full', number | true>> & { deaf?: true | 'very'; only?: string; slowly?: number };

export interface VmHere {
  place: VmPlace;
  root: string;
  dir: string;
  /** How the program goes wrong from now on. */
  goesWrong(faults: Record<string, Fault | 'closed'>): void;
  /** What it was called with. */
  calls(): { args: string[]; env: Record<string, string>; cwd: string; umask: number }[];
  another(tests?: VmTestOptions): VmPlace;
}

export const NETWORK: NetworkNow = { own: [], router: null, home: null, vpn: null, device: 'router', sign: 'home' };

/** The real driver with the stand-in for its program. Nothing of it is left after the test. */
export function vmHere(tests: VmTestOptions = {}, options: Partial<VmOptions> = {}): VmHere {
  const root = shortDir();
  const dir = path.join(root, 'vm');
  const another = (more: VmTestOptions = {}): VmPlace => ({
    ...vmPlace({
      machinesDir: dir, appDataDir: path.join(root, 'data'), repoDir: path.resolve('.'), ...options,
      tests: {
        program: PACKAGE, images: LINUX_IMAGES, computer: COMPUTER, hasLock: false, freeBytes: () => 100 * GB, networkNow: async () => NETWORK,
        read: async () => '{"microsandbox":{"from":"0.8.7"}}', mail: [], waitMs: 1_000, ...tests, ...more,
      },
    }),
    // The helper of the stand-in runs on this computer, where only root could make the folders of a real machine.
    folders: () => ({ work: path.join(root, 'work'), outputs: path.join(root, 'outputs') }),
  });
  const place = another();
  later(() => place.removeAll());
  const file = (name: string): string => path.join(dir, 'm', name);
  return {
    place, root, dir, another,
    goesWrong: (faults) => {
      if (!fs.existsSync(dir)) makeFolder(vmFolder(dir));
      fs.writeFileSync(file('faults.json'), JSON.stringify(faults), { mode: 0o600 });
    },
    calls: () => (fs.existsSync(file('calls.jsonl')) ? fs.readFileSync(file('calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []),
  };
}
