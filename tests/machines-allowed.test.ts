import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ALLOWED_URL, AllowedVersions, isOlder } from '../src/server/machines/allowed.js';
import { MSB_VERSION } from '../src/server/machines/prepare.js';
import { makeFolder, vmFolder } from '../src/server/machines/vm-folder.js';
import { npm, shortDir, vmHere } from './vm-harness.js';

const DAY = 24 * 60 * 60_000;
const from = (version: string): string => JSON.stringify({ microsandbox: { from: version } });

function versions(read?: () => Promise<string>, version = '0.8.7') {
  const folder = vmFolder(path.join(shortDir(), 'vm'));
  makeFolder(folder);
  const clock = { now: 1_000 * DAY };
  const make = () => new AllowedVersions({ folder, version, read, now: () => clock.now });
  return { clock, make, one: make(), file: path.join(folder.dir, 'allowed.json') };
}

describe('from which version on', () => {
  it('stands in a small file of this repository, and today it allows the version that the app loads', () => {
    const file = JSON.parse(fs.readFileSync('workspace-program.json', 'utf8')) as { microsandbox: { from: string } };
    expect(Object.keys(file)).toEqual(['microsandbox']);
    expect(isOlder(MSB_VERSION, file.microsandbox.from)).toBe(false);
    expect(new URL(ALLOWED_URL).pathname).toMatch(/\/main\/workspace-program\.json$/);
  });

  it('compares by numbers and not by letters', () => {
    expect(isOlder('0.8.7', '0.8.10')).toBe(true);
    expect(isOlder('0.8.10', '0.9.0')).toBe(true);
    expect(isOlder('0.8.7', '0.8.7')).toBe(false);
    expect(isOlder('1.0.0', '0.99.99')).toBe(false);
  });

  it('closes what is too old, and keeps it closed when nobody can be reached afterwards', async () => {
    let answer = async (): Promise<string> => from('0.8.8');
    const { one, make, clock } = versions(() => answer());
    expect(await one.look()).toEqual({ isAllowed: false, lookedAt: clock.now });
    answer = () => Promise.reject(new Error('not online'));
    clock.now += 3 * DAY;
    // Also after the app was started again.
    expect(await make().look()).toEqual({ isAllowed: false, lookedAt: clock.now - 3 * DAY });
    answer = async () => from('0.8.7');
    expect(await one.look()).toEqual({ isAllowed: true, lookedAt: clock.now });
  });

  it('goes on when nobody can be reached, and tells the day of the last look', async () => {
    let answer = (): Promise<string> => Promise.reject(new Error('not online'));
    const { one, clock } = versions(() => answer());
    expect(await one.look()).toEqual({ isAllowed: true, lookedAt: null });
    answer = async () => from('0.8.7');
    const day = clock.now;
    await one.look();
    for (const text of ['', '{}', 'null', '<html>', from('latest'), from('0.8'), '{"microsandbox":{"from":9}}']) {
      answer = async () => text;
      clock.now += DAY;
      expect(await one.look(), text).toEqual({ isAllowed: true, lookedAt: day });
    }
  });

  it('is asked for at each start, but not twice within some minutes', async () => {
    const read = vi.fn(async () => from('0.8.7'));
    const { one, clock, file } = versions(read);
    await one.look();
    clock.now += 60_000;
    await one.look();
    expect(read).toHaveBeenCalledTimes(1);
    clock.now += 5 * 60_000;
    await one.look();
    expect(read).toHaveBeenCalledTimes(2);
    // A clock that was set back, and a file that somebody has broken.
    clock.now -= DAY;
    await one.look();
    fs.writeFileSync(file, 'x');
    await one.look();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('is asked for once a day when nothing is started, however often somebody looks', async () => {
    const read = vi.fn(async () => from('0.8.7'));
    const { one, clock } = versions(read);
    await one.look();
    clock.now += DAY - 1;
    expect(await one.lookDaily()).toEqual({ isAllowed: true, lookedAt: 1_000 * DAY });
    expect(read).toHaveBeenCalledTimes(1);
    clock.now += 1;
    expect(await one.lookDaily()).toEqual({ isAllowed: true, lookedAt: clock.now });
    await one.look();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is only read, and nothing is said about this computer', async () => {
    const seen: http.IncomingMessage[] = [];
    const { asked } = await npm((request, response) => (seen.push(request), response.end(from('9.0.0'))));
    expect(await versions().one.look()).toMatchObject({ isAllowed: false });
    expect(asked).toEqual([ALLOWED_URL]);
    expect(seen[0]!.method).toBe('GET');
    expect(Object.keys(seen[0]!.headers).sort()).toEqual(['connection', 'host']);
  });

  it.each([
    ['another answer', (response: http.ServerResponse) => ((response.statusCode = 404), response.end(from('9.0.0')))],
    ['far too much', (response: http.ServerResponse) => response.end(from('9.0.0').padEnd(10_000))],
    ['half of it', (response: http.ServerResponse) => (response.writeHead(200, { 'content-length': 100 }), response.write('{'), setTimeout(() => response.destroy(), 20))],
  ])('takes %s for not reachable', async (_what, answer) => {
    await npm((_request, response) => void answer(response));
    expect(await versions().one.look()).toEqual({ isAllowed: true, lookedAt: null });
  });

  it('nothing is made or started with a version that is too old', async () => {
    await npm();
    let version = '0.8.7';
    const vm = vmHere({ read: async () => from(version) });
    await vm.place.prepare();
    const ref = await vm.place.make({ id: 'a1', size: { processors: 2, memoryMb: 2_048, diskGb: 5 } });
    version = '0.8.8';
    expect(await vm.place.mayStart(null)).toEqual({ words: 'The program that runs the workspace needs an update first. On your Mac: `npm run workspaces`', wall: null });
    await expect(vm.place.wake(ref)).rejects.toMatchObject({ why: 'old_program' });
    await expect(vm.place.make({ id: 'b2', size: { processors: 2, memoryMb: 2_048, diskGb: 5 } })).rejects.toMatchObject({ why: 'old_program' });
    // Off and away with it still works.
    await vm.place.off(ref);
    await vm.place.remove(ref);
    expect(await vm.place.list()).toEqual([]);
  });

  it('nobody looks before workspaces are set up', async () => {
    const read = vi.fn(async () => from('0.8.7'));
    const vm = vmHere({ read });
    await vm.place.mayStart(null);
    expect(await vm.place.lookAtVersion()).toEqual({ isAllowed: true, lookedAt: null });
    expect(read).not.toHaveBeenCalled();
    await npm();
    await vm.place.prepare();
    expect(await vm.place.lookAtVersion()).toEqual({ isAllowed: true, lookedAt: expect.any(Number) });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
