import { describe, expect, it } from 'vitest';
import { NO_MACHINES } from '../src/server/machines/types.js';
import { isLockFile } from '../src/shared/changes.js';
import { projectMissingWords, type ProjectMissing } from '../src/shared/machines.js';
import { endOf } from '../src/web/lib/machines.js';

it('a file that tools write is known by its name, wherever it lies', () => {
  for (const name of ['package-lock.json', 'web/yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'app/Gemfile.lock', 'go.sum']) expect(isLockFile(name), name).toBe(true);
  for (const name of ['package.json', 'src/lock.ts', 'my-package-lock.json', 'yarn.lock/readme.md', 'yarnXlock', 'go.sum.bak']) expect(isLockFile(name), name).toBe(false);
});

describe('a project that is not in the workspace', () => {
  it('ends the answer in words by which the screen knows it, whatever the folder is called', () => {
    const all: Record<ProjectMissing, string> = {
      lost: 'The workspace is new, so “shop” is not in it any more. Nothing was asked.',
      too_many_files: '“shop” did not go in. It has more than 20,000 files now. Nothing was asked.',
      too_much_data: '“shop” did not go in. It has more than 200 MB now. Nothing was asked.',
      gone: '“shop” was not found on your Mac, so it did not go in. Nothing was asked.',
      full: 'The workspace is full, so “shop” did not go in. Nothing was asked.',
      failed: '“shop” could not be put in. Nothing was asked.',
    };
    for (const [why, words] of Object.entries(all) as [ProjectMissing, string][]) {
      expect(projectMissingWords('shop', why)).toBe(words);
      for (const name of ['shop', 'My. folder', 'stays closed']) expect(endOf(projectMissingWords(name, why)), `${why} ${name}`).toBe('project');
    }
  });

  it('is none where no workspace was set up, and nobody may choose or go back there', async () => {
    const { project, goBack } = NO_MACHINES;
    expect(project.of('t')).toBeNull();
    expect(project.mayWorkThere('t', 'antigravity')).toBe(true);
    await project.takeOut('t');
    const none = 'There is no project in the workspace.';
    await expect(project.offer({ threadId: null, project: 'p', signal: AbortSignal.timeout(1_000) })).rejects.toThrow(none);
    await expect(project.choose('t', { project: 'p', media: false, suggests: false })).rejects.toThrow(none);
    await expect(project.change('t', { suggests: true })).rejects.toThrow(none);
    await expect(project.lookNow('t')).rejects.toThrow(none);
    await expect(goBack('m', { undo: true })).rejects.toThrow('Set up a workspace on your Mac first');
  });
});
