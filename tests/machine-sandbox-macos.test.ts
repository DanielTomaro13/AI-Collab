import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockParams, MACHINE_PROFILE_PATH } from '../src/server/machines/msb.js';
import { makeFolder, vmFolder } from '../src/server/machines/vm-folder.js';

/**
 * Runs the second lock through the real `sandbox-exec`. `machine-sandbox.test.ts` covers every rule on any system. Here
 * small programs of macOS stand in for the one that runs the workspaces. Whether that one makes a machine in there is only
 * known on a Mac that can make machines, and there "Prepare" tries it.
 */
const onMac = process.platform === 'darwin';
/** Puts harmless files into the home folder, so it only runs on throwaway machines. */
const onThrowawayMac = onMac && Boolean(process.env.CI);

const home = onMac ? fs.realpathSync(os.homedir()) : '/';
const folder = vmFolder(path.join(home, `.aic-lock-${process.pid}`));
const letter = path.join(home, 'Documents', `aic-lock-${process.pid}.txt`);
const database = path.join(home, `aic-lock-data-${process.pid}`, 'ai-collab.db');

/** As the program would be started, with another program in its place. */
function inLock(program: string, ...args: string[]) {
  const params = { ...lockParams(folder, { appDataDir: path.dirname(database), repoDir: path.resolve('.') }), PROGRAM: program };
  const all = Object.entries(params).flatMap(([name, value]) => ['-D', `${name}=${value}`]);
  return spawnSync('/usr/bin/sandbox-exec', ['-f', MACHINE_PROFILE_PATH, ...all, '--', program, ...args], { cwd: '/', encoding: 'utf8', timeout: 20_000 });
}

describe.runIf(onMac)('the second lock on a Mac', () => {
  it('is accepted by macOS', () => {
    const { status, stderr } = inLock('/usr/bin/true');
    expect(stderr).toBe('');
    expect(status).toBe(0);
  });
});

describe.runIf(onThrowawayMac)('what the program can reach in it', () => {
  const own = path.join(folder.state, 'own.txt');

  beforeAll(() => {
    makeFolder(folder);
    for (const file of [letter, database, own]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'here');
    }
    fs.mkdirSync(folder.program, { recursive: true });
  });
  afterAll(() => {
    fs.chmodSync(folder.empty, 0o700);
    for (const one of [folder.dir, letter, path.dirname(database)]) fs.rmSync(one, { recursive: true, force: true });
  });

  it('is its own folder, and nothing of the owner or of the app', () => {
    expect(inLock('/bin/cat', own).stdout).toBe('here');
    for (const file of [letter, database]) {
      expect(fs.readFileSync(file, 'utf8')).toBe('here');
      const { stdout, status } = inLock('/bin/cat', file);
      expect(stdout, file).toBe('');
      expect(status, file).not.toBe(0);
    }
    expect(inLock('/bin/ls', path.join(home, 'Documents')).status).not.toBe(0);
  });

  it('may be changed only where it keeps its things', () => {
    const fresh = path.join(folder.state, 'fresh.txt');
    expect(inLock('/usr/bin/touch', fresh).status).toBe(0);
    expect(fs.existsSync(fresh)).toBe(true);
    for (const file of [path.join(folder.program, 'x'), path.join(folder.dir, 'prepared.json'), `${letter}.new`]) {
      expect(inLock('/usr/bin/touch', file).status, file).not.toBe(0);
      expect(fs.existsSync(file), file).toBe(false);
    }
  });

  it('is no other program, and nothing that listens on this Mac', async () => {
    expect(inLock('/usr/bin/env', '/bin/ls', folder.state).status).not.toBe(0);
    let knocks = 0;
    const server = http.createServer((_request, response) => (knocks++, response.end('here')));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      // `spawnSync` holds this process, so only a connection that was refused by the lock ends at once.
      const { status, stdout } = inLock('/usr/bin/curl', '-s', '--max-time', '3', `http://127.0.0.1:${port}/`);
      expect(stdout).toBe('');
      expect(status).toBe(7);
      expect(knocks).toBe(0);
    } finally {
      server.close();
    }
  });
});
