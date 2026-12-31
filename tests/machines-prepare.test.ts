import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { LINUX, LINUX_IMAGES, MSB_VERSION, PROGRAMS, systemOf, whatIsMissing, whyNotHere, type Computer } from '../src/server/machines/prepare.js';
import type { MakeStep } from '../src/server/machines/places/types.js';
import { countersOf, folderProblem, vmFolder } from '../src/server/machines/vm-folder.js';
import { isAlive } from './machines-harness.js';
import { ARCHIVE, COMPUTER, GB, npm, PACKAGE, packed, shortDir, vmHere, type VmHere } from './vm-harness.js';

const everythingIn = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort() : []);
const tried = (vm: VmHere): string[] => vm.calls().map(({ args }) => args[0]!);

describe('what is loaded', () => {
  it('is one version of the program from npm, for each system it can run on', () => {
    expect(Object.keys(PROGRAMS)).toEqual(['darwin-arm64', 'linux-x64', 'linux-arm64']);
    for (const { url, sha512, files } of Object.values(PROGRAMS)) {
      expect(new URL(url).origin).toBe('https://registry.npmjs.org');
      expect(url).toMatch(new RegExp(`-${MSB_VERSION.replaceAll('.', '\\.')}\\.tgz$`));
      expect(Buffer.from(sha512, 'base64')).toHaveLength(64);
      expect(files.map(({ to }) => to)).toEqual(['bin/msb', expect.stringMatching(/^lib\/libkrunfw\.[\w.]+$/)]);
      expect(files.map(({ isProgram }) => isProgram)).toEqual([true, undefined]);
      for (const { sha256 } of files) expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const image of LINUX_IMAGES) expect(image).toMatch(new RegExp(`^[a-z./-]+@${LINUX.digest}$`));
  });
});

describe('prepare', () => {
  it('brings the program and Linux, tries both, and says how far it is', async () => {
    const { asked } = await npm();
    const vm = vmHere();
    vm.goesWrong({ pull: { slowly: 150 } });
    const steps: MakeStep[] = [];
    const prepared = await vm.place.prepare((step) => steps.push(step));
    expect(prepared).toEqual({ dir: vm.dir, version: '0.8.7', image: LINUX_IMAGES[0], secondLock: 'not_here', at: expect.any(Number) });
    expect(vm.place.prepared()).toEqual(prepared);
    expect(asked).toEqual([PACKAGE.url]);

    // In this order, and never backwards.
    expect([...new Set(steps.map(({ at }) => at))]).toEqual(['program', 'linux', 'start']);
    for (const at of ['program', 'linux'] as const) {
      const bytes = steps.filter((step) => step.at === at && step.bytes).map((step) => step.bytes!);
      expect(bytes.map(({ done }) => done)).toEqual(bytes.map(({ done }) => done).sort((a, b) => a - b));
      expect(bytes.at(-1)!.done).toBe(bytes.at(-1)!.all);
      // Often enough to see that it goes on, and not for each piece that comes.
      expect(bytes.length).toBeLessThan(300);
    }
    // The program says nothing about it, so this comes from the files that grow.
    expect(steps.some(({ at, bytes }) => at === 'linux' && bytes!.done > 0 && bytes!.done < bytes!.all)).toBe(true);

    // Only what is needed, nothing that the package wanted to run, and nothing for anybody else.
    expect(everythingIn(path.join(vm.dir, 'program'))).toEqual(['bin', 'bin/msb', 'lib', 'lib/libkrunfw.so']);
    expect(everythingIn(path.join(vm.dir, 'tmp'))).toEqual([]);
    const open = everythingIn(vm.dir).filter((name) => (fs.lstatSync(path.join(vm.dir, name)).mode & 0o077) !== 0);
    expect(open).toEqual([]);
    expect(fs.statSync(vm.dir).mode & 0o777).toBe(0o700);

    // A small one was made, worked, slept, woke and worked again. Nothing of it is left.
    expect(tried(vm).filter((name) => ['create', 'exec', 'stop', 'start', 'rm'].includes(name))).toEqual(['create', 'exec', 'stop', 'start', 'exec', 'stop', 'rm']);
    expect(everythingIn(path.join(vm.dir, 'm', 'sandboxes'))).toEqual([]);
  });

  it('gives the program only what it needs of this computer', async () => {
    await npm();
    const vm = vmHere({}, { network: { HTTPS_PROXY: 'http://proxy.example.com:3128' } });
    process.env.SOME_KEY = 'of the owner';
    try {
      await vm.place.prepare();
    } finally {
      delete process.env.SOME_KEY;
    }
    for (const { args, env, cwd, umask } of vm.calls()) {
      expect(umask).toBe(0o077);
      expect(cwd).toBe(path.join(vm.dir, 'm'));
      const { PWD: _, SHLVL: __, OLDPWD: ___, __CF_USER_TEXT_ENCODING: ____, ...given } = env;
      expect(given).toEqual({
        PATH: expect.any(String), LANG: 'C.UTF-8', NO_COLOR: '1', HOME: path.join(vm.dir, 'home'), TMPDIR: path.join(vm.dir, 'tmp'),
        MSB_HOME: path.join(vm.dir, 'm'), MSB_BACKEND: 'local', MSB_SECRET_STORE: 'file',
        ...(args[0] === 'pull' ? { HTTPS_PROXY: 'http://proxy.example.com:3128' } : {}),
      });
    }
    expect(everythingIn(path.join(vm.dir, 'home'))).toEqual([]);
  });

  it('done again it loads nothing twice', async () => {
    const { asked } = await npm();
    const vm = vmHere();
    await vm.place.prepare();
    await vm.another().prepare();
    expect(asked).toHaveLength(1);
    // One that somebody has changed is loaded anew.
    fs.appendFileSync(path.join(vm.dir, 'program', 'lib', 'libkrunfw.so'), 'x');
    await vm.another().prepare();
    expect(asked).toHaveLength(2);
    expect(fs.statSync(path.join(vm.dir, 'program', 'lib', 'libkrunfw.so')).size).toBe(3_000);
  });

  it('takes Linux from the second company when the first does not give it', async () => {
    await npm();
    const vm = vmHere();
    vm.goesWrong({ pull: { only: 'public.ecr.aws' } });
    expect((await vm.place.prepare()).image).toBe(LINUX_IMAGES[1]);
    // From then on every workspace is made from that one.
    const ref = await vm.place.make({ id: 'a1', size: { processors: 2, memoryMb: 2_048, diskGb: 20 } });
    expect((await vm.place.settings(ref)).image).toBe(LINUX_IMAGES[1]);
  });

  it.each([
    ['another file', Buffer.concat([packed({ 'package/bin/msb': 'something else' }), Buffer.alloc(ARCHIVE.length)]).subarray(0, ARCHIVE.length), /fingerprint/],
    ['half of it', ARCHIVE.subarray(0, ARCHIVE.length / 2), /in part/],
    ['more than it', Buffer.concat([ARCHIVE, Buffer.from('more')]), /larger/],
  ])('keeps nothing when npm gives %s', async (_what, body, why) => {
    await npm((_request, response) => response.end(body));
    const vm = vmHere();
    const failed = await vm.place.prepare().catch((error: Error) => error);
    expect(failed).toMatchObject({ why: 'download', message: expect.stringContaining('could not be loaded'), cause: { message: expect.stringMatching(why) } });
    expect(everythingIn(path.join(vm.dir, 'program'))).toEqual([]);
    expect(everythingIn(path.join(vm.dir, 'tmp'))).toEqual([]);
    expect(tried(vm)).toEqual([]);
    expect(vm.place.prepared()).toBeNull();
  });

  it('keeps nothing either when the disk is slower than npm', async () => {
    await npm((_request, response) => response.end(Buffer.alloc(ARCHIVE.length + 1)));
    const { open } = fs;
    const slowly = vi.spyOn(fs, 'open').mockImplementation(((...args: Parameters<typeof fs.open>) => void setTimeout(() => open(...args), 100)) as typeof fs.open);
    const vm = vmHere();
    await expect(vm.place.prepare()).rejects.toMatchObject({ why: 'download' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    slowly.mockRestore();
    expect(everythingIn(path.join(vm.dir, 'tmp'))).toEqual([]);
  });

  it('does not take a file whose fingerprint is not the one in the code, also when the package is the right one', async () => {
    await npm();
    const [program, library] = PACKAGE.files;
    const vm = vmHere({ program: { ...PACKAGE, files: [{ ...program!, sha256: '0'.repeat(64) }, library!] } });
    await expect(vm.place.prepare()).rejects.toMatchObject({ why: 'download', cause: { message: expect.stringContaining('fingerprint') } });
    expect(everythingIn(path.join(vm.dir, 'program'))).toEqual([]);
  });

  it.each([
    ['is another version than it says', { '--version': { other: true } }, 'program'],
    ['says that it has loaded Linux and has not', { pull: { nothing: true } }, 'download'],
    ['has loaded another Linux', { image: { other: true } }, 'download'],
    ['makes nothing', { create: { nothing: true } }, 'does_not_start'],
    ['makes something else than it was asked for', { create: { other: true } }, 'does_not_start'],
    ['stops in the middle', { create: { half: true } }, 'does_not_start'],
    ['does not wake a machine', { start: { nothing: true } }, 'does_not_start'],
  ] as const)('does not count as ready when the program %s', async (_what, faults, why) => {
    await npm();
    const vm = vmHere();
    vm.goesWrong(faults as never);
    await expect(vm.place.prepare()).rejects.toMatchObject({ why });
    expect(vm.place.prepared()).toBeNull();
    expect(everythingIn(path.join(vm.dir, 'm', 'sandboxes'))).toEqual([]);
    // The next try finds what was good and goes on from there.
    vm.goesWrong({});
    expect(await vm.place.prepare()).toMatchObject({ version: '0.8.7' });
  });

  it('stopped while it loads, it leaves nothing on this computer', async () => {
    let more: () => void = () => {};
    await npm((_request, response) => (response.write(ARCHIVE.subarray(0, ARCHIVE.length / 2)), (more = () => response.end())));
    const vm = vmHere();
    const stop = new AbortController();
    const steps: MakeStep[] = [];
    const preparing = vm.place.prepare((step) => (steps.push(step), step.bytes && stop.abort()), stop.signal);
    await expect(preparing).rejects.toThrow(/abort/i);
    expect(steps.at(-1)).toMatchObject({ at: 'program', bytes: { all: ARCHIVE.length } });
    expect(fs.existsSync(vm.dir)).toBe(false);
    more();
  });

  it('stopped while it tries the first one, it leaves nothing either, and no machine goes on', async () => {
    await npm();
    const vm = vmHere();
    vm.goesWrong({ exec: { hang: true } });
    const stop = new AbortController();
    const preparing = vm.place.prepare(undefined, stop.signal).catch((error: Error) => error.name);
    while (!tried(vm).includes('exec')) await sleep(20);
    stop.abort();
    expect(await preparing).toBe('AbortError');
    expect(fs.existsSync(vm.dir)).toBe(false);
  });

  it('stopped later, it keeps what was there before', async () => {
    await npm();
    const vm = vmHere();
    await vm.place.prepare();
    const ref = await vm.place.make({ id: 'a1', size: { processors: 2, memoryMb: 2_048, diskGb: 20 } });
    await expect(vm.place.prepare(undefined, AbortSignal.abort())).rejects.toThrow(/abort/i);
    expect(vm.place.prepared()).not.toBeNull();
    expect(await vm.place.list()).toEqual([{ ref, isOn: false }]);
  });

  it('stopped where workspaces were set up, it deletes none of them, also when nobody knows any more what was prepared', async () => {
    await npm();
    const vm = vmHere();
    await vm.place.prepare();
    const ref = await vm.place.make({ id: 'a1', size: { processors: 2, memoryMb: 2_048, diskGb: 20 } });
    fs.writeFileSync(path.join(vm.dir, 'ai-collab-0a1b2c3d.json'), '{}');
    fs.writeFileSync(path.join(vm.dir, 'prepared.json'), 'broken');
    await expect(vm.place.prepare(undefined, AbortSignal.abort())).rejects.toThrow(/abort/i);
    await vm.place.prepare();
    expect(await vm.place.list()).toEqual([{ ref, isOn: false }]);
  });
});

describe('what is missing', () => {
  const mac: Computer = { platform: 'darwin', chip: 'arm64', macos: '15.2', hasGlibc: true, virtualization: 'on' };
  const words = (computer: Computer, free = 50 * GB, dir = path.join(shortDir(), 'vm')): string | null => {
    const check = whatIsMissing(vmFolder(dir), computer, free);
    return check.isPossible ? null : whyNotHere(check);
  };

  it('is one sentence, or nothing', () => {
    expect(words(mac)).toBeNull();
    expect(words(COMPUTER)).toBeNull();
    expect(words({ ...mac, chip: 'x64' })).toBe('This Mac has an Intel chip, and that cannot do it.');
    expect(words({ ...mac, macos: '13.6' })).toBe('It needs macOS 14 or newer. This Mac has 13.6.');
    expect(words(mac, 6.5 * GB)).toBe('It needs 10 GB of free space. There are 6.');
    expect(words({ ...COMPUTER, virtualization: 'rights' })).toContain('usermod -aG kvm');
    expect(words({ ...COMPUTER, hasGlibc: false })).toContain('does not exist for this computer');
    expect(whyNotHere({ isPossible: false, why: 'virtualization', found: 'off' })).toMatch(/cannot run a computer inside itself|switched off in this computer/);
    expect([mac, COMPUTER, { ...COMPUTER, platform: 'win32' as const }, { ...COMPUTER, chip: 'riscv64' }].map(systemOf)).toEqual(['darwin-arm64', `linux-${COMPUTER.chip}`, null, null]);
  });

  it('asks this computer without making anything', async () => {
    const vm = vmHere({ computer: undefined });
    expect(await vm.place.check()).toHaveProperty('isPossible');
    expect(fs.existsSync(vm.dir)).toBe(false);
  });
});

describe('the folder', () => {
  const problem = (dir: string): string | null => folderProblem(vmFolder(dir));

  it('has to be short, and says by how much it is too long', () => {
    const root = shortDir();
    const longest = (process.platform === 'darwin' ? 51 : 55) - '/m'.length;
    const at = (length: number): string => path.join(root, 'x'.repeat(length - root.length - 1));
    expect(problem(at(longest))).toBeNull();
    expect(problem(at(longest + 1))).toMatch(/too long by 1 letter\./);
    // A letter like this one counts as two.
    expect(problem(`${at(longest - 1)}ü`)).toMatch(/too long by 1 letter\./);
  });

  it('may not lie where others can exchange it', () => {
    const root = shortDir();
    fs.mkdirSync(path.join(root, 'open'));
    fs.chmodSync(path.join(root, 'open'), 0o777);
    expect(problem(path.join(root, 'open', 'vm'))).toBe(`Other people on this computer can change “${root}/open”, and workspaces need a place that only you can change. In the Terminal: chmod go-w "${root}/open"`);
    // As /tmp is.
    fs.chmodSync(path.join(root, 'open'), 0o1777);
    expect(problem(path.join(root, 'open', 'vm'))).toBeNull();
  });

  it('may not be one in which there is something else, and then nothing of it is deleted', async () => {
    const vm = vmHere();
    fs.mkdirSync(vm.dir);
    // The mark of the set-up is ours.
    fs.writeFileSync(path.join(vm.dir, 'ai-collab-0a1b.json'), '{}');
    expect(problem(vm.dir)).toBeNull();
    fs.writeFileSync(path.join(vm.dir, 'letter.txt'), 'dear');
    expect(problem(vm.dir)).toContain('There is something else in');
    await expect(vm.place.prepare()).rejects.toMatchObject({ why: 'folder' });
    await vm.place.removeAll();
    expect(fs.readFileSync(path.join(vm.dir, 'letter.txt'), 'utf8')).toBe('dear');
  });

  it('counts only where it was prepared', async () => {
    await npm();
    const vm = vmHere();
    await vm.place.prepare();
    const moved = path.join(vm.root, 'moved');
    fs.chmodSync(path.join(vm.dir, 'home'), 0o700);
    fs.cpSync(vm.dir, moved, { recursive: true });
    const other = vmHere({}, { machinesDir: moved }).place;
    expect(other.prepared()).toBeNull();
    expect(await other.list()).toEqual([]);
    await expect(other.make({ id: 'a1', size: { processors: 2, memoryMb: 2_048, diskGb: 20 } })).rejects.toMatchObject({ why: 'not_set_up' });
  });

  it('is gone afterwards, with the machines that are on', async () => {
    await npm();
    const vm = vmHere();
    await vm.place.prepare();
    const ref = await vm.place.make({ id: 'a1', size: { processors: 2, memoryMb: 2_048, diskGb: 20 } });
    await vm.place.wake(ref);
    const { pid } = JSON.parse(fs.readFileSync(path.join(vm.dir, 'm', 'machines.json'), 'utf8'))[ref];
    const counters = `/dev/shm/${countersOf(vm.place.folder)}v3`;
    if (process.platform === 'linux') fs.writeFileSync(counters, '');
    await vm.place.removeAll();
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(fs.existsSync(counters)).toBe(false);
    expect(isAlive(pid)).toBe(false);
  });
});
