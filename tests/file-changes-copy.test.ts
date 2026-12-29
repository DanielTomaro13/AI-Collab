import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANGE_LIMITS, type FileReason } from '../src/shared/changes.js';
import { describeFolderFiles } from '../src/server/adapters/folder-list.js';
import { copyFolder, removeCopies, shortList } from '../src/server/changes/copy.js';
import { readRealFile } from '../src/server/changes/read.js';
import { marksOf, nameProblem, pathProblem, sameName, textProblem } from '../src/server/changes/rules.js';

/** A key that no service ever gave out, put together here so that no scanner finds it in this file. */
const KEY = ['AK', 'IA', 'Q7ZD2MWX4KRT9BNC'].join('');
const onMac = process.platform === 'darwin';

let root = '';
let project = '';
let copy = '';
const never = new AbortController().signal;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-copy-')));
  project = path.join(root, 'shop');
  copy = path.join(root, 'copies', 'p1', 'r1');
  fs.mkdirSync(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function put(files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Everything below a folder, with what would show that somebody wrote there. */
function snapshot(folder: string): string[] {
  return fs.readdirSync(folder).sort().flatMap((name) => {
    const stat = fs.lstatSync(path.join(folder, name));
    const here = [name, stat.mode, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(' ');
    return [here, ...(stat.isDirectory() ? snapshot(path.join(folder, name)) : [])];
  });
}

const make = (signal = never) => copyFolder({ from: project, to: copy, signal });

describe('names', () => {
  it('are the same when a Mac may take one for the other', () => {
    const same: Array<[string, string]> = [
      ['README.md', 'readme.MD'],
      ['caf\u00e9/a', 'cafe\u0301/A'],
      ['.\u017fsh/x', '.ssh/x'],
      ['.git/con\ufb01g', '.git/config'],
      ['\u212aey', 'key'],
      ['\u0130', 'i\u0307'],
    ];
    for (const [a, b] of same) expect(sameName(a), a).toBe(sameName(b));
    expect(sameName('a/b')).not.toBe(sameName('a-b'));
    // One sign that stands for "a/c" is still one name.
    expect(sameName('\u2100/x').split('/').at(-1)).toBe('x');
  });

  it.each<[FileReason | null, string[]]>([
    ['outside', ['', '/etc/hosts', '../x', 'a/../../x', 'a//b', './a', 'a/.', 'a/', '~/x']],
    ['bad_name', ['a\nb', 'a\u200cb', '.git\u200c/x', 'a\u2028b', 'a\\b', '%2e%2e/x', 'x/%2E/y', 'bad\ufffd', '\ud800', 'a\u202eb.js']],
    ['secret_name', ['.env', '.ENV.local', 'deep/server.pem', '.ssh/x', '.\u017fsh/x', '.git/config', 'id_rsa', '.aws/.env.example']],
    ['secret_name', ['.env-production', '.env_local', '.env~', 'config/secrets.yml', 'Secrets.json', 'secrets.toml', 'infra/terraform.tfstate', 'x.tfstate.backup', '.my.cnf', '.vault_pass', '.kube/config']],
    ['secret_name', ['passwords.txt', 'docs/Passwords.CSV', 'infra/prod.tfvars', 'prod.auto.tfvars.json', 'kubeconfig', 'client_secret_123.json', 'service-account.json', 'credentials.csv', 'blog/wp-config.php', '.zsh_history']],
    ['secret_name', ['serviceAccountKey.json', 'config/serviceaccount-prod.json', 'my-app-firebase-adminsdk-abc12-0123456789.json', 'google-credentials.json', 'application_default_credentials.json', 'credentials.json.bak', 'old/aws_credentials']],
    ['tool_folder', ['.git/HEAD', '.git', 'node_modules/a/b.js', 'Node_Modules/x', 'src/dist/a.js', '.next/x', '.venv/x', 'Pods/x', 'target/debug/x']],
    ['agent_settings', ['.claude/settings.json', '.mcp.json', 'sub/.codex/x', '.Gemini/x', '.cursorrules', '.agents/hooks.json', '.grok']],
    [null, ['a.js', 'build', 'src/target', 'docs/keys.md', '.gitignore', '.github/workflows/ci.yml', 'caf\u00e9.txt', 'with space.txt', 'AGENTS.md', '.env.example', 'src/secrets.ts', 'secrets.md', '.environment', 'src/passwords.ts', 'password-reset.html', 'wp-config-sample.php', 'client_secret.md']],
    // Names that only look similar, among them translations, templates and folders with code.
    [null, ['locales/en/auth.json', 'src/auth.json', 'credentials.json.example', 'src/credentials.ts', 'app/user_credentials/form.html', 'user_credentials', 'src/serviceAccount.ts', 'docs/service-accounts.md', 'firebase.json', '.firebaserc', 'firebase-adminsdk.md', 'google-services.json', 'credentials.schema.json']],
  ])('gives %s', (why, names) => {
    for (const name of names) expect(nameProblem(name), JSON.stringify(name)).toBe(why);
  });

  it('takes a folder with the name of a tool folder for one', () => {
    expect(nameProblem('build', 'folder')).toBe('tool_folder');
    expect(nameProblem('build', 'file')).toBeNull();
  });
});

describe('what agents may change', () => {
  const there = {
    files: new Map(['src/a.js', 'src/lib/b.js', 'caf\u00e9.txt', 'notes', 'odd\u00a0name.txt'].map((name) => [name, { mode: 0o644 }])),
    notCopied: [
      { path: 'logo.png', why: 'not_text' as const },
      { path: 'media', why: 'link' as const },
      { path: '.env.example', why: 'secret_name' as const },
    ],
  };
  const why = (name: string) => pathProblem(name, there);

  it('is every file of the copy and every new name that clashes with nothing', () => {
    for (const name of ['src/a.js', 'src/new.js', 'src/lib/deep/er/x.js', 'new/x.js', 'src/a.jsx', 'notes.md', 'odd\u00a0name.txt', 'sr/c']) {
      expect(why(name), name).toBeNull();
    }
  });

  it('is nothing that was left out of the copy', () => {
    expect(why('logo.png')).toBe('not_text');
    expect(why('media/x.js')).toBe('link');
    expect(why('.env')).toBe('secret_name');
    expect(why('node_modules/x.js')).toBe('tool_folder');
    expect(why('../x')).toBe('outside');
  });

  it('is no name that differs only in letter case or accents, in no part of the path', () => {
    for (const name of ['src/A.js', 'SRC/new.js', 'src/Lib/new.js', 'cafe\u0301.txt', 'Notes', 'Logo.png', 'Media/x', 'Media']) {
      expect(why(name), name).toBe('same_name');
    }
  });

  it('is no file where a folder is, and the other way round', () => {
    expect(why('src')).toBe('not_a_file');
    expect(why('src/lib')).toBe('not_a_file');
    expect(why('notes/x.md')).toBe('not_a_file');
  });

  it('is nothing hidden, with a few exceptions', () => {
    for (const name of [
      '.github/workflows/ci.yml', '.vscode/tasks.json', '.VSCode/tasks.json', '.husky/pre-commit', '.yarnrc.yml', '.gitmodules',
      'src/.hidden', '.config/x/y.js', '.gitignore/x', '.GitIgnore', '.gitlab-ci.yml', '.profile',
    ]) {
      expect(why(name), name).toBe('protected');
    }
    for (const name of ['.gitignore', 'src/.gitignore', '.gitattributes', '.editorconfig', '.prettierrc', '.nvmrc', '.dockerignore']) {
      expect(why(name), name).toBeNull();
    }
    expect(why('.env.example')).toBe('secret_name');
    expect(pathProblem('.env.example', { files: new Map(), notCopied: [] })).toBeNull();
  });

  it('is no new name that cannot be written or that hides something', () => {
    for (const name of ['a\u00a0b.js', 'a\u3164.js', 'a.js ', ' a.js', 'src /x.js', 'x'.repeat(256), `${'d/'.repeat(520)}x`]) {
      expect(why(name), name).toBe('bad_name');
    }
  });

  it('is found quickly in a large copy', () => {
    const files = new Map(Array.from({ length: 20_000 }, (_, i) => [`packages/part-${i % 400}/src/file-${i}.ts`, { mode: 0o644 }]));
    const started = performance.now();
    for (let i = 0; i < 100; i += 1) expect(pathProblem(`packages/part-${i}/src/new-${i}.ts`, { files, notCopied: [] })).toBeNull();
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('is no text with a key, with the path of a copy, too long, or broken', () => {
    const copies = `${path.sep}${path.join('srv', 'me', '.ai-collab', 'copies-sandbox')}`;
    expect(textProblem('fine \u{1f600}\n', copies)).toBeNull();
    expect(textProblem('', copies)).toBeNull();
    expect(textProblem(`cd ${copies}/p/r`, copies)).toBe('names_copy');
    expect(textProblem('cd ~/.ai-collab/copies-sandbox/p/r', copies)).toBe('names_copy');
    expect(textProblem(`key = ${KEY}`, copies)).toBe('secret_text');
    expect(textProblem('a\0b', copies)).toBe('not_text');
    expect(textProblem('a\ud800b', copies)).toBe('not_text');
    expect(textProblem('\u00e4'.repeat(CHANGE_LIMITS.fileBytes / 2), copies)).toBeNull();
    expect(textProblem(`${'\u00e4'.repeat(CHANGE_LIMITS.fileBytes / 2)}x`, copies)).toBe('too_big');
  });
});

describe('files to look at closely', () => {
  const marks = (name: string, after: string | null = 'x\n', before: string | null = null, mode: number | null = null) =>
    marksOf({ path: name, before, after, mode });

  it('are those that start programs', () => {
    for (const name of [
      'package.json', 'sub/Package.JSON', 'Makefile', 'Rakefile', 'Dockerfile', 'api.dockerfile', 'build.gradle.kts', 'vite.config.ts',
      'setup.py', 'conftest.py', 'go.sh', 'Start.command', 'shop.code-workspace', 'App.xcodeproj/project.pbxproj', 'docker-compose.yml',
    ]) {
      expect(marks(name), name).toEqual(['starts_programs']);
    }
    expect(marks('run', '#!/usr/bin/env node\n')).toEqual(['starts_programs']);
    expect(marks('run', 'x', 'y', 0o755)).toEqual(['starts_programs']);
    for (const name of ['src/cart.js', 'package.json.md', 'config.ts', 'README.md', 'makefile.txt']) expect(marks(name), name).toEqual([]);
  });

  it('are those that agents take as instructions', () => {
    for (const name of ['AGENTS.md', 'docs/CLAUDE.md', 'gemini.md', 'CLAUDE.local.md']) expect(marks(name), name).toEqual(['steers_agents']);
  });

  it('are those with new characters that cannot be seen', () => {
    expect(marks('a.js', '// tax\u2028run()\n')).toEqual(['hidden_characters']);
    expect(marks('a.js', 'one\u00a0two\nnew\n', 'one\u00a0two\nold\n')).toEqual([]);
    expect(marks('a.js', 'one\u00a0two!\n', 'one\u00a0two\n')).toEqual(['hidden_characters']);
    expect(marks('a.js', 'a\r\n\tb\r\n')).toEqual([]);
    expect(marks('package.json', '\u202e')).toEqual(['starts_programs', 'hidden_characters']);
    expect(marks('package.json', null, 'x')).toEqual([]);
  });
});

describe('reading a file of the project', () => {
  const why = async (name: string) => {
    const real = await readRealFile(project, name);
    return real.found === 'refused' ? real.why : real.found;
  };

  it('gives the exact text, the permissions and what tells it from a later version', async () => {
    put({ 'a.txt': '\ufeffa\r\nb\nc' });
    fs.chmodSync(path.join(project, 'a.txt'), 0o750);
    const real = await readRealFile(project, 'a.txt');
    const stat = fs.lstatSync(path.join(project, 'a.txt'), { bigint: true });
    expect(real).toEqual({
      found: 'text',
      text: '\ufeffa\r\nb\nc',
      mode: 0o750,
      stamp: { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs },
    });
    put({ empty: '' });
    expect(await readRealFile(project, 'empty')).toMatchObject({ found: 'text', text: '' });
  });

  it('refuses links in every part of the path, and what is no ordinary file', async () => {
    put({ 'real/a.txt': 'x', 'real/b/c.txt': 'x' });
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.writeFileSync(path.join(root, 'elsewhere', 'x.txt'), 'private');
    fs.symlinkSync('real/a.txt', path.join(project, 'file-link'));
    fs.symlinkSync('real', path.join(project, 'folder-link'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(project, 'away'));
    fs.symlinkSync('nowhere', path.join(project, 'dead'));
    execFileSync('mkfifo', [path.join(project, 'pipe')]);
    for (const name of ['file-link', 'folder-link/a.txt', 'folder-link/b/c.txt', 'folder-link/new.txt', 'away/x.txt', 'away/new.txt', 'dead', 'dead/x']) {
      expect(await why(name), name).toBe('link');
    }
    for (const name of ['pipe', 'real', 'real/a.txt/x']) expect(await why(name), name).toBe('not_a_file');
    expect(await why('real/a.txt')).toBe('text');
  });

  it('tells a missing file from a folder that cannot be reached', async () => {
    put({ 'real/a.txt': 'x' });
    expect(await why('real/none.txt')).toBe('nothing');
    expect(await why('none/none.txt')).toBe('nothing');
    fs.renameSync(project, `${project}-moved`);
    expect(await why('real/a.txt')).toBe('unreadable');
    fs.symlinkSync(`${project}-moved`, project);
    expect(await why('real/a.txt')).toBe('link');
    expect(await why('real/none.txt')).toBe('link');
  });

  it('refuses everything that may not be shown to agents', async () => {
    put({
      '.env': 'A=1',
      'key.txt': `x\n${KEY}\n`,
      'picture.txt': Buffer.from([0x89, 0x50, 0, 1]),
      'late-zero.txt': Buffer.concat([Buffer.alloc(20_000, 'a'), Buffer.from([0])]),
      'latin.txt': Buffer.from([0x63, 0xe9, 10]),
      'big.txt': 'x'.repeat(CHANGE_LIMITS.fileBytes + 1),
      'just-fits.txt': 'x'.repeat(CHANGE_LIMITS.fileBytes),
    });
    expect(await Promise.all(['.env', 'key.txt', 'picture.txt', 'late-zero.txt', 'latin.txt', 'big.txt', 'just-fits.txt'].map(why))).toEqual([
      'secret_name', 'secret_text', 'not_text', 'not_text', 'not_text', 'too_big', 'text',
    ]);
  });

  it('never gives half of a file that is being saved', async () => {
    put({ 'a.txt': 'old\n'.repeat(1000) });
    const file = path.join(project, 'a.txt');
    const open = fsp.open;
    let times = Infinity;
    vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (times-- > 0) {
        const close = handle.close.bind(handle);
        const read = handle.read.bind(handle);
        // An editor writes just after the first part was read.
        handle.read = (async (...given: Parameters<typeof read>) => {
          const result = await read(...given);
          fs.appendFileSync(file, 'x');
          return result;
        }) as typeof handle.read;
        handle.close = close;
      }
      return handle;
    });
    expect(await why('a.txt')).toBe('being_saved');
    times = 1;
    expect(await why('a.txt')).toBe('text');
  });

  it.runIf(!onMac)('notices a file with other letter case on a disk that tells them apart', async () => {
    put({ 'Read.me': 'x' });
    expect(await why('read.me')).toBe('nothing');
  });
});

describe('copying a project folder', () => {
  it('takes the texts and says what it leaves out and why', async () => {
    put({
      'a.js': 'a\r\n',
      'src/deep/b.js': '\ufeffb',
      '.gitignore': 'x',
      '.github/ci.yml': 'x',
      '.env': 'x',
      '.env.example': 'A=',
      '.git/HEAD': 'x',
      'node_modules/p/i.js': 'x',
      'web/node_modules/p/i.js': 'x',
      '.claude/settings.json': '{}',
      'logo.png': Buffer.from([137, 80, 0]),
      'config.js': `x = "${KEY}"`,
      'big.csv': 'x'.repeat(CHANGE_LIMITS.fileBytes + 1),
      '.ai-collab-s1-0.tmp': 'x',
    });
    fs.chmodSync(path.join(project, 'a.js'), 0o755);
    const plain = { mode: fs.statSync(path.join(project, 'src/deep/b.js')).mode & 0o777 };
    fs.mkdirSync(path.join(project, 'empty'));
    fs.symlinkSync('a.js', path.join(project, 'link.js'));
    fs.symlinkSync(root, path.join(project, 'up'));
    const before = snapshot(project);
    const result = await make();

    expect(result.problem).toBeNull();
    expect([...result.files]).toEqual([
      ['.github/ci.yml', plain],
      ['.gitignore', plain],
      ['a.js', { mode: 0o755 }],
      ['src/deep/b.js', plain],
    ]);
    expect(Object.fromEntries(result.notCopied.map(({ path: name, why }) => [name, why]))).toEqual({
      '.ai-collab-s1-0.tmp': 'tool_folder',
      '.claude': 'agent_settings',
      '.env': 'secret_name',
      '.env.example': 'secret_name',
      '.git': 'tool_folder',
      'big.csv': 'too_big',
      'config.js': 'secret_text',
      'link.js': 'link',
      'logo.png': 'not_text',
      node_modules: 'tool_folder',
      up: 'link',
      'web/node_modules': 'tool_folder',
    });
    expect((fs.readdirSync(copy, { recursive: true }) as string[]).sort()).toEqual([
      '.github', '.github/ci.yml', '.gitignore', 'a.js', 'empty', 'src', 'src/deep', 'src/deep/b.js', 'web',
    ]);
    expect(fs.readFileSync(path.join(copy, 'src/deep/b.js'), 'utf8')).toBe('\ufeffb');
    expect(fs.readFileSync(path.join(copy, 'a.js'), 'utf8')).toBe('a\r\n');
    for (const name of ['', 'src', '.']) expect(fs.statSync(path.join(copy, name)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(copy, 'a.js')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(copy, 'a.js')).nlink).toBe(1);
    // Nothing in the project was touched.
    expect(snapshot(project)).toEqual(before);
  });

  it.runIf(!onMac)('takes one of two names that would be one on a Mac', async () => {
    put({ 'README.md': '1', 'Readme.md': '2', 'src/x.js': '1', 'Src/y.js': '2', 'caf\u00e9': '1', 'cafe\u0301': '2' });
    const result = await make();
    expect([...result.files.keys()]).toEqual(['README.md', 'Src/y.js', 'cafe\u0301']);
    expect(result.notCopied).toEqual([
      { path: 'Readme.md', why: 'same_name' },
      { path: 'caf\u00e9', why: 'same_name' },
      { path: 'src', why: 'same_name' },
    ]);
  });

  it.runIf(!onMac)('leaves out names with broken bytes', async () => {
    fs.writeFileSync(Buffer.concat([Buffer.from(`${project}/bad-`), Buffer.from([0xff])]), 'x');
    expect((await make()).notCopied).toEqual([{ path: 'bad-\ufffd', why: 'bad_name' }]);
  });

  it('does not count pictures among the files of the copy', async () => {
    put({ 'a.txt': 'x', ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`p${i}.jpg`, Buffer.alloc(2000)])) });
    const result = await make();
    expect(result).toMatchObject({ problem: null, files: { size: 1 } });
    const list = shortList(result.notCopied);
    expect(list.files).toHaveLength(CHANGE_LIMITS.notCopiedListed);
    expect(list.counts).toEqual({ not_text: 300 });
  });

  it('says so when the folder is gone, or the disk is full', async () => {
    put({ 'a.txt': 'x' });
    fs.symlinkSync(project, path.join(root, 'link'));
    expect(await copyFolder({ from: path.join(root, 'none'), to: copy, signal: never })).toMatchObject({ problem: 'folder_missing' });
    expect(await copyFolder({ from: path.join(root, 'link'), to: copy, signal: never })).toMatchObject({ problem: 'folder_missing' });
    vi.spyOn(fsp, 'writeFile').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    expect(await make()).toMatchObject({ problem: 'no_space' });
    expect(fs.existsSync(copy)).toBe(false);
  });

  it('stops at once and leaves nothing when the run is stopped', async () => {
    put(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`d${i % 9}/f${i}.txt`, 'x'])));
    const stop = new AbortController();
    const copying = make(stop.signal);
    setTimeout(() => stop.abort(), 5);
    await expect(copying).rejects.toThrow(/abort/i);
    expect(fs.existsSync(copy)).toBe(false);
    await expect(make(AbortSignal.abort())).rejects.toThrow(/abort/i);
  });

  it('never fills a folder that is there already', async () => {
    put({ 'a.txt': 'x' });
    await make();
    fs.writeFileSync(path.join(copy, 'mine.txt'), 'x');
    await expect(make()).rejects.toThrow(/EEXIST/);
    expect(fs.existsSync(path.join(copy, 'mine.txt'))).toBe(true);
  });

  it('is removed for one run, for one project, or altogether', async () => {
    const copies = path.join(root, 'copies');
    const add = () => ['p1/r1', 'p1/r2', 'p2/r3'].forEach((name) => fs.mkdirSync(path.join(copies, name, 'src'), { recursive: true }));
    const left = () => (fs.existsSync(copies) ? fs.readdirSync(copies).flatMap((p) => fs.readdirSync(path.join(copies, p))) : null);
    add();
    await removeCopies(copies, 'p1', 'r1');
    await removeCopies(copies, 'p1', 'r1');
    expect(left()).toEqual(['r2', 'r3']);
    await removeCopies(copies, 'p1');
    expect(left()).toEqual(['r3']);
    await removeCopies(copies);
    expect(left()).toBeNull();
    for (const [p, r] of [['..'], ['p1', '../..'], ['p1', ''], [''], [undefined, 'r1']] as Array<[string?, string?]>) {
      await expect(removeCopies(copies, p, r)).rejects.toThrow();
    }
  });
});

it('lists the files of a folder without those that tools fill, whatever their letter case', () => {
  put({ 'a.js': 'x', 'Build/x.js': 'x', 'src/pods/y.js': 'x', 'src/z.js': 'x', '.\u017fsh': 'x', 'secret/.\u017fsh/k': 'x' });
  expect(describeFolderFiles(project).split('\n').slice(1)).toEqual(['a.js', 'src/z.js']);
});
