import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lockParams, MACHINE_PROFILE_PATH, Msb } from '../src/server/machines/msb.js';
import { vmFolder } from '../src/server/machines/vm-folder.js';
import { readProfile, isAllowed, type Subject } from './seatbelt-rules.js';

const HOME = path.join('/', 'Users', 'tester');
const DIR = `${HOME}/.ai-collab-vm`;
const folder = vmFolder(DIR);
const LOCK = { homeDir: HOME, repoDir: `${HOME}/AI-Collab`, appDataDir: `${HOME}/AI-Collab/data` };
const PARAMS = lockParams(folder, LOCK);
const profile = readProfile(MACHINE_PROFILE_PATH);

const may = (operation: string, subject: Subject, params = PARAMS): boolean => isAllowed(profile, params, operation, subject);
const readable = (files: string[], params = PARAMS): string[] => files.filter((file) => may('file-read-data', file, params));
const writable = (files: string[], params = PARAMS): string[] => files.filter((file) => may('file-write-data', file, params));

const PRIVATE = [
  `${HOME}/.ssh/id_ed25519`, `${HOME}/Documents/letter.txt`, `${HOME}/Library/Keychains/login.keychain-db`, `${HOME}/.zshrc`, `${HOME}/.microsandbox/db/msb.db`,
  `${HOME}/AI-Collab/data/ai-collab.db`, `${HOME}/AI-Collab/src/server/index.ts`, `${path.join('/', 'Users')}/other/file.txt`, '/Volumes/Backup/file.txt', '/Library/Keychains/System.keychain',
  '/private/tmp/other', '/private/var/folders/xy/T/other', '/private/var/root/file',
];
const OWN = [`${DIR}/m/db/msb.db`, `${DIR}/m/sandboxes/vm-a1/logs/runtime.log`, `${DIR}/m/cache/layers/x.erofs`, `${DIR}/tmp/x`];

describe('the second lock', () => {
  it('leaves the program its own folder, and there only what it has to write', () => {
    expect(readable([...OWN, `${DIR}/program/bin/msb`, `${DIR}/program/lib/libkrunfw.5.dylib`])).toHaveLength(6);
    expect(writable(OWN)).toEqual(OWN);
    // Neither the program itself nor what the app keeps about it.
    expect(writable([`${DIR}/program/bin/msb`, `${DIR}/program/lib/libkrunfw.5.dylib`, `${DIR}/prepared.json`, `${DIR}/allowed.json`, path.join(folder.empty, 'x'), DIR])).toEqual([]);
  });

  it('closes everything of the owner, of the app and of others', () => {
    expect(readable(PRIVATE)).toEqual([]);
    expect(PRIVATE.filter((file) => may('file-read-metadata', file))).toEqual([]);
    expect(writable([...PRIVATE, '/usr/local/bin/x', '/Applications/x', '/etc/hosts', '/private/etc/hosts', '/Library/LaunchAgents/x.plist', `${HOME}/Library/LaunchAgents/x.plist`])).toEqual([]);
  });

  it('closes it also where the folders are elsewhere', () => {
    const params = lockParams(vmFolder('/opt/vm'), { homeDir: '/srv/tester', repoDir: '/opt/app', appDataDir: '/var/lib/app' });
    expect(readable(['/srv/tester/.ssh/id', '/opt/app/.env', '/var/lib/app/ai-collab.db'], params)).toEqual([]);
    expect(readable(['/opt/vm/m/db/msb.db'], params)).toHaveLength(1);
  });

  it('shows the folders above its own, and nothing in them', () => {
    expect(may('file-read-data', HOME)).toBe(true);
    expect(readable([`${HOME}/file.txt`, `${HOME}/Documents`, `${HOME}/.ai-collab-vm-other/file`])).toEqual([]);
    expect(writable([HOME, path.join('/', 'Users'), '/'])).toEqual([]);
  });

  it('lets it start nothing but itself', () => {
    expect(may('process-exec', `${DIR}/program/bin/msb`)).toBe(true);
    for (const file of ['/bin/sh', '/usr/bin/open', '/usr/bin/security', `${DIR}/m/x`, `${DIR}/program/lib/x`, '/usr/bin/osascript']) expect(may('process-exec', file), file).toBe(false);
    for (const what of ['lsopen', 'job-creation', 'appleevent-send']) expect(may(what, ''), what).toBe(false);
  });

  it('has no keychain, and the internet but nothing on this Mac', () => {
    for (const name of ['com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.secd', 'com.apple.pasteboard.1']) expect(may('mach-lookup', name), name).toBe(false);
    expect(may('network-outbound', { proto: 'tcp', host: '203.0.113.9', port: 443 })).toBe(true);
    for (const port of [22, 80, 8787]) expect(may('network-outbound', { proto: 'tcp', host: '127.0.0.1', port })).toBe(false);
  });

  it('gets every value that it asks for, and stands before every command', () => {
    const asked = new Set(JSON.stringify(profile).match(/(?<=\["param","\\")\w+/g));
    expect([...asked].sort()).toEqual(Object.keys(PARAMS).sort());
    const { spawnargs } = new Msb({ folder, lock: LOCK }).start(['ls'], 'ignore').once('error', () => {});
    expect(spawnargs.slice(0, 6)).toEqual(['/bin/sh', '-c', 'umask 077; exec "$@"', 'sh', '/usr/bin/sandbox-exec', '-f']);
    for (const [name, value] of Object.entries(PARAMS)) expect(spawnargs.join(' ')).toContain(`-D ${name}=${value} `);
    expect(spawnargs.slice(-3)).toEqual(['--', `${DIR}/program/bin/msb`, 'ls']);
    expect(() => lockParams(folder, { ...LOCK, repoDir: '/a\nb' })).toThrow('line break');
  });
});
