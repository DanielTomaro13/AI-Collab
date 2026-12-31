import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkMemory } from '../scripts/check-memory.js';
import { loadConfig } from '../src/server/config.js';

let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-home-')));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

/** The way that an owner chooses the folder, or does not. */
const configWith = (sandbox?: string) =>
  loadConfig({ AI_COLLAB_DATA_DIR: path.join(home, 'data'), ...(sandbox ? { AI_COLLAB_SANDBOX_DIR: sandbox } : {}) }, { envFilePath: null, baseEnv: {} });
const nameOf = (folder: string): string => folder.replace(/[^a-zA-Z0-9]/g, '-');
function notes(name: string, file = 'MEMORY.md'): string {
  const folder = path.join(home, '.claude/projects', name, 'memory');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, file), 'WORDS_OF_CLAUDE_CODE');
  return folder;
}
const check = (sandbox?: string, hideNames = false) => checkMemory(configWith(sandbox), { homeDir: home, hideNames });

describe('notes that Claude Code keeps by itself', () => {
  const PASS = { name: 'Memory beside the app', status: 'pass', summary: 'Claude Code has no notes of its own for the folder of the app' };

  it('are looked for in the folder that really belongs to the app', () => {
    const chosen = path.join(home, 'My Stuff', 'app_1.folder');
    expect(check(chosen)).toEqual(PASS);
    // Of another project, and of the folder that the app would have without a choice.
    notes(nameOf(path.join(home, 'shop')));
    notes(nameOf(configWith().sandboxDir));
    expect(check(chosen)).toEqual(PASS);

    const folder = notes(`${nameOf(home)}-My-Stuff-app-1-folder`);
    const found = check(chosen);
    expect(found).toEqual({
      name: 'Memory beside the app',
      status: 'warn',
      summary: 'Claude Code has notes of its own for the folder of the app',
      detail: `${folder}. Delete them, or they may reach Claude's answers.`,
    });
    expect(JSON.stringify(found)).not.toContain('WORDS_OF_CLAUDE_CODE');
    expect(check()).toMatchObject({ status: 'warn' });
  });

  it('are found behind a link, where the program really runs', () => {
    const [real, link] = [path.join(home, 'real'), path.join(home, 'link')];
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    notes(nameOf(link));
    expect(check(link)).toEqual(PASS);
    notes(nameOf(real));
    expect(check(link)).toMatchObject({ status: 'warn' });
  });

  it('are none when the folder for them is empty', () => {
    const sandbox = path.join(home, 'app');
    fs.rmSync(path.join(notes(nameOf(sandbox)), 'MEMORY.md'));
    expect(check(sandbox)).toEqual(PASS);
    notes(nameOf(sandbox), '.DS_Store');
    expect(check(sandbox)).toEqual(PASS);
    // Every kind of note counts, not only the first page.
    notes(nameOf(sandbox), 'prices.md');
    expect(check(sandbox)).toMatchObject({ status: 'warn' });
  });

  it('count for a whole project when the folder is part of one', () => {
    const sandbox = path.join(home, 'work/tools/app');
    fs.mkdirSync(path.join(home, 'work/.git'), { recursive: true });
    const folder = notes(nameOf(path.join(home, 'work')));
    notes(nameOf(path.join(home, 'work/tools')));
    expect(check(sandbox)).toMatchObject({
      status: 'warn',
      summary: 'the folder of the app is part of a project, and Claude Code has notes of its own for that',
      detail: expect.stringMatching(new RegExp(`^${folder}\\. .*AI_COLLAB_SANDBOX_DIR`)),
    });
  });

  it('are found for a path that is too long for a name', () => {
    const sandbox = path.join(home, 'a'.repeat(120), 'b'.repeat(120));
    const start = nameOf(sandbox).slice(0, 200);
    notes(start.slice(0, 199));
    expect(check(sandbox)).toEqual(PASS);
    const folder = notes(`${start}-1x2y3z`);
    expect(check(sandbox)).toMatchObject({ status: 'warn', detail: expect.stringContaining(folder) });
  });

  it('are not named in a report that is shown to others', () => {
    const sandbox = path.join(home, 'app');
    notes(nameOf(sandbox));
    const found = check(sandbox, true);
    expect(found).toMatchObject({ status: 'warn', detail: "To see where: npm run doctor. Delete them, or they may reach Claude's answers." });
    expect(JSON.stringify(found)).not.toContain(path.basename(home));
  });
});
