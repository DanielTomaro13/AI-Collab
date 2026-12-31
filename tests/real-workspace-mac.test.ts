import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Msb } from '../src/server/machines/msb.js';
import { flagsFor } from '../src/server/machines/places/vm.js';
import { prepare, systemOf, thisComputer } from '../src/server/machines/prepare.js';
import { removeFolder, vmFolder } from '../src/server/machines/vm-folder.js';

/**
 * The real program on a Mac, with and without the second lock. The Macs of GitHub cannot make machines, because they are
 * machines themselves. So this shows how far it gets: in the lock exactly as far as without it, to the point where macOS is
 * asked for a machine. Whether one then starts, only "Prepare" on the Mac of the owner can say.
 */
const DIR = process.env.AI_COLLAB_REAL_WORKSPACE;
const isHere = process.platform === 'darwin' && Boolean(DIR);

describe.runIf(isHere)('the real program on a Mac', { timeout: 10 * 60_000 }, () => {
  const folder = vmFolder(DIR ?? '/nowhere');
  afterAll(() => removeFolder(folder));

  it('gets as far in the second lock as without it', async () => {
    const system = systemOf(await thisComputer())!;
    expect(system).toBe('darwin-arm64');
    const said: string[] = [];
    const attempt = async (msb: Msb, image: string): Promise<{ hasInternet: boolean }> => {
      const ref = `try-${process.pid}-00000000`;
      const { code, err } = await msb.run(['create', ...flagsFor({ ref, image, size: { processors: 2, memoryMb: 1_024, diskGb: 2 } })], { limitMs: 120_000 });
      await msb.run(['stop', '--force', ref], { limitMs: 20_000 });
      await msb.run(['rm', ref], { limitMs: 20_000 });
      expect(JSON.parse((await msb.run(['ls', '--format', 'json'], { limitMs: 20_000 })).out)).toEqual([]);
      said.push(code === 0 ? 'made' : (/VmSetup\(\w+\)/.exec(err)?.[0] ?? err));
      // So that it is tried again without the lock.
      throw new Error('only how far it gets');
    };
    await expect(prepare({ folder, lock: { appDataDir: '/nowhere/data', repoDir: fs.realpathSync('.') }, system, tryOne: attempt })).rejects.toMatchObject({ why: 'does_not_start' });
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/^(?:made|VmSetup\(VmCreate\))$/);
    expect(said[0]).toBe(said[1]);
    expect(fs.readdirSync(folder.empty)).toEqual([]);
  });
});
