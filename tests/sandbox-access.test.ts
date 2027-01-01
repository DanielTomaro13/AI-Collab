import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { programsDirFor } from '../src/server/connections/programs-dir.js';
import {
  buildSeatbeltParams,
  DEFAULT_SEATBELT_PROFILE_PATH,
  ensureStateDir,
  wrapWithSeatbelt,
  type SeatbeltParams,
} from '../src/server/sandbox/seatbelt.js';
import { SECRET_PATH_PATTERNS } from '../src/server/sandbox/secret-files.js';
import type { BuiltInId } from '../src/shared/types.js';

/**
 * `sandbox-exec` exists only on a Mac. These tests read the real profile and apply its rules the
 * way macOS does. `seatbelt-macos.test.ts` tries the most important ones with macOS itself.
 */
type Expr = string | { regex: string } | Expr[];

function parseProfile(source: string): Expr[] {
  const tokens = source.match(/;[^\n]*|#"(?:[^"])*"|"[^"]*"|[()]|[^\s()";]+/g) ?? [];
  const stack: Expr[][] = [[]];
  for (const token of tokens) {
    if (token.startsWith(';')) continue;
    if (token === '(') stack.push([]);
    else if (token === ')') {
      const done = stack.pop()!;
      stack.at(-1)!.push(done);
    } else stack.at(-1)!.push(token.startsWith('#"') ? { regex: token.slice(2, -1) } : token);
  }
  expect(stack).toHaveLength(1);
  return stack[0]!;
}

const PROFILE = parseProfile(fs.readFileSync(DEFAULT_SEATBELT_PROFILE_PATH, 'utf8'));

function text(expr: Expr, params: SeatbeltParams): string {
  if (typeof expr === 'string') return JSON.parse(expr) as string;
  if (!Array.isArray(expr)) throw new Error('not a text');
  const [head, ...rest] = expr;
  if (head === 'string-append') return rest.map((part) => text(part, params)).join('');
  if (head === 'param') {
    const value = params[text(rest[0]!, params) as keyof SeatbeltParams];
    if (value === undefined) throw new Error(`unknown parameter in ${JSON.stringify(expr)}`);
    return value;
  }
  throw new Error(`unknown text ${String(head)}`);
}

function matches(filter: Expr, file: string, params: SeatbeltParams): boolean {
  if (!Array.isArray(filter)) throw new Error('not a filter');
  const [head, ...rest] = filter;
  const inner = () => rest.map((part) => matches(part, file, params));
  switch (head) {
    case 'literal':
      return file === text(rest[0]!, params);
    case 'subpath': {
      const folder = text(rest[0]!, params);
      return file === folder || file.startsWith(`${folder}/`);
    }
    case 'regex':
      return new RegExp((rest[0] as { regex: string }).regex).test(file);
    case 'require-all':
      return inner().every(Boolean);
    case 'require-any':
      return inner().some(Boolean);
    case 'require-not':
      return !inner()[0];
    default:
      throw new Error(`unknown filter ${String(head)}`);
  }
}

type Operation = 'file-read-data' | 'file-read-metadata' | 'file-write-data';

function allowed(operation: Operation, file: string, params: SeatbeltParams): boolean {
  // macOS asks the rules that name the operation itself first. Only when none of them matches does
  // it go on to those for a whole group, such as `file-read*`, and then to the default.
  let byName: boolean | undefined;
  let byGroup: boolean | undefined;
  for (const rule of PROFILE) {
    if (!Array.isArray(rule) || (rule[0] !== 'allow' && rule[0] !== 'deny')) continue;
    const names = rule.slice(1).filter((part) => typeof part === 'string');
    const filters = rule.slice(1).filter((part) => typeof part !== 'string');
    if (filters.length > 0 && !filters.some((f) => matches(f, file, params))) continue;
    if (names.includes(operation)) byName = rule[0] === 'allow';
    if (names.some((name) => name === 'default' || (name.endsWith('*') && operation.startsWith(name.slice(0, -1))))) {
      byGroup = rule[0] === 'allow';
    }
  }
  return byName ?? byGroup ?? false;
}

const USERS = path.join('/', 'Users');
const HOME = `${USERS}/tester`;
const REPO = `${HOME}/AI-Collab`;
const DATA = `${REPO}/data`;
const WRITE_DIRS: Record<BuiltInId, string> = {
  claude: `${DATA}/claude-home`,
  antigravity: `${DATA}/antigravity-home`,
  grok: `${DATA}/grok-home`,
  codex: `${DATA}/codex-home`,
};
const CLIS = ['claude', 'antigravity', 'grok'] as const;
const ALL = [...CLIS, 'codex'] as const;

const paramsFor = (provider: BuiltInId, extra: { projectDir?: string; binary?: string; tmpDir?: string; sandboxDir?: string; appDataDir?: string; machinesDir?: string } = {}) =>
  buildSeatbeltParams({
    provider,
    homeDir: HOME,
    sandboxDir: `${HOME}/.ai-collab/sandbox`,
    appDataDir: DATA,
    repoDir: REPO,
    tmpDir: '/private/var/folders/xy/T',
    providerWriteDir: WRITE_DIRS[provider],
    binary: `${HOME}/.local/bin/${provider}`,
    ...extra,
  });

const canRead = (file: string, params: SeatbeltParams) => allowed('file-read-data', file, params);
const canStat = (file: string, params: SeatbeltParams) => allowed('file-read-metadata', file, params);
const canWrite = (file: string, params: SeatbeltParams) => allowed('file-write-data', file, params);

describe('what the macOS sandbox closes for every CLI', () => {
  const PRIVATE = [
    '.ssh/id_ed25519',
    '.aws/credentials',
    '.docker/config.json',
    '.config/gh/hosts.yml',
    '.netrc',
    '.zsh_history',
    '.zsh_sessions/a.session',
    '.bash_history',
    '.python_history',
    '.local/share/fish/fish_history',
    '.antigravity/state.json',
    '.gemini/oauth_creds.json',
    '.ollama/id_ed25519',
    '.lmstudio/conversations/1.json',
    '.cache/lm-studio/conversations/1.json',
    '.cache/huggingface/token',
    'Documents/letter.txt',
    'Desktop/notes.txt',
    'Downloads/file.zip',
    'Pictures/photo.jpg',
    'Library/Messages/chat.db',
    'Library/Mail/V10/x',
    'Library/Safari/History.db',
    'Library/Cookies/Cookies.binarycookies',
    'Library/Application Support/Google/Chrome/Default/Cookies',
    'Library/Application Support/Firefox/Profiles/x/logins.json',
    'Library/Mobile Documents/com~apple~CloudDocs/taxes.pdf',
    'Library/CloudStorage/Drive/file.txt',
    'AI-Collab/data/ai-collab.db',
    'AI-Collab/data/cli-token',
    'AI-Collab/.env',
    'AI-Collab/src/server/config.ts',
  ];

  it.each(ALL)('%s cannot read private places or write outside its own folders', (provider) => {
    const params = paramsFor(provider);
    expect(PRIVATE.filter((name) => canRead(`${HOME}/${name}`, params))).toEqual([]);
    expect(canRead(`${HOME}/Library/Keychains/login.keychain-db`, params)).toBe(true);
    expect(canRead('/usr/lib/libSystem.B.dylib', params)).toBe(true);
    expect([`${HOME}/x`, `${HOME}/.zshrc`, '/etc/hosts', `${REPO}/x`].filter((f) => canWrite(f, params))).toEqual([]);
  });

  it('gives each CLI its own login and state only', () => {
    const LOGINS: Array<[string, BuiltInId]> = [
      [`${HOME}/.claude/.credentials.json`, 'claude'],
      [`${HOME}/.claude.json`, 'claude'],
      [`${HOME}/.codex/auth.json`, 'codex'],
      [`${HOME}/.gemini/antigravity-cli/conversations/x`, 'antigravity'],
      [`${HOME}/.gemini/config/config.json`, 'antigravity'],
      ...ALL.map((id): [string, BuiltInId] => [`${WRITE_DIRS[id]}/auth.json`, id]),
    ];
    for (const provider of ALL) {
      const params = paramsFor(provider);
      expect(LOGINS.filter(([file]) => canRead(file, params)).map(([file]) => file)).toEqual(
        LOGINS.filter(([, owner]) => owner === provider).map(([file]) => file),
      );
      for (const other of ALL) {
        expect(canWrite(`${WRITE_DIRS[other]}/x`, params), `${provider} -> ${other}`).toBe(other === provider);
      }
    }
  });

  it.each([`${HOME}/AI-Collab`, `${HOME}/Documents/code/tools/AI-Collab`, '/Volumes/disk/AI-Collab'])(
    'lets each CLI look up the way to its own settings in %s and nothing more',
    (repoDir) => {
      for (const provider of ALL) {
        const params = buildSeatbeltParams({
          provider,
          homeDir: HOME,
          sandboxDir: `${HOME}/.ai-collab/sandbox`,
          appDataDir: `${repoDir}/data`,
          repoDir,
          tmpDir: '/private/var/folders/xy/T',
          providerWriteDir: `${repoDir}/data/${provider}-home`,
        });
        for (let dir = `${repoDir}/data/${provider}-home`; dir !== '/'; dir = path.dirname(dir)) {
          expect(canStat(dir, params), dir).toBe(true);
          if (dir.startsWith(repoDir) && !dir.endsWith('-home')) expect(canRead(dir, params), dir).toBe(false);
          expect(canWrite(dir, params), dir).toBe(dir.endsWith('-home'));
        }
        const others = [`${repoDir}/.env`, `${repoDir}/src`, `${repoDir}/data/ai-collab.db`, `${HOME}/Documents/x`, `${HOME}/Desktop`];
        expect(others.filter((file) => canStat(file, params) || canRead(file, params))).toEqual([]);
      }
    },
  );

  it('lets Antigravity change its state but not its shared settings', () => {
    const params = paramsFor('antigravity');
    expect(canWrite(`${HOME}/.gemini/antigravity-cli/cache/x`, params)).toBe(true);
    expect(canWrite(`${HOME}/.gemini/config/projects/default-cli-project.json`, params)).toBe(true);
    expect(canWrite(`${HOME}/.gemini/config/config.json`, params)).toBe(false);
    expect(canWrite(`${HOME}/.gemini/config/hooks.json`, params)).toBe(false);
  });

  it('has the folder for the state of Antigravity made, which it may not make itself', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'state-dir-'));
    try {
      for (const provider of ['claude', 'grok', 'codex'] as const) ensureStateDir(provider, home);
      expect(fs.readdirSync(home)).toEqual([]);

      ensureStateDir('antigravity', home);
      const dir = path.join(home, '.gemini', 'config', 'projects');
      expect(fs.readdirSync(dir)).toEqual([]);
      fs.writeFileSync(path.join(dir, 'one.json'), '{}');
      ensureStateDir('antigravity', home);
      expect(fs.readdirSync(dir)).toEqual(['one.json']);
      // Where it cannot be made, the CLI starts all the same and says so itself.
      expect(() => ensureStateDir('antigravity', path.join(dir, 'one.json'))).not.toThrow();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("lets Claude renew its login but not change the owner's own Claude Code settings", () => {
    const params = paramsFor('claude');
    for (const file of ['.credentials.json', 'sessions/1.json', 'plugins/store/x.json', 'backups/.claude.json.backup.1']) {
      expect(canWrite(`${HOME}/.claude/${file}`, params), file).toBe(true);
    }
    for (const file of [
      'settings.json', 'settings.local.json', 'CLAUDE.md', 'hooks', 'hooks/start.sh', 'commands/x.md', 'agents/x.md', 'skills/x/SKILL.md',
    ]) {
      expect(canWrite(`${HOME}/.claude/${file}`, params), file).toBe(false);
      expect(canRead(`${HOME}/.claude/${file}`, params), file).toBe(true);
    }
  });

  it('keeps the files that limit a CLI closed for writing', () => {
    const grok = paramsFor('grok');
    for (const name of ['config.toml', 'access/config.toml', 'access/guard.cjs', 'tools/config.toml', 'tools/guard.cjs']) {
      expect(canWrite(`${WRITE_DIRS.grok}/${name}`, grok), name).toBe(false);
      expect(canRead(`${WRITE_DIRS.grok}/${name}`, grok), name).toBe(true);
    }
    const codex = paramsFor('codex');
    for (const name of ['config.toml', 'environments.toml']) {
      expect(canWrite(`${WRITE_DIRS.codex}/${name}`, codex), name).toBe(false);
      expect(canRead(`${WRITE_DIRS.codex}/${name}`, codex), name).toBe(true);
    }
    // The CLI renews its sign-in and keeps its records there.
    for (const name of ['auth.json', 'state_5.sqlite', 'log/x']) {
      expect(canWrite(`${WRITE_DIRS.codex}/${name}`, codex), name).toBe(true);
    }
    for (const folder of ['access', 'tools']) expect(canWrite(`${WRITE_DIRS.grok}/${folder}/sessions/x`, grok)).toBe(true);
    const agy = paramsFor('antigravity');
    const workspace = `${agy.SANDBOX_DIR}/antigravity-0a1b2c3d4e5f`;
    const turnFolder = `${agy.SANDBOX_DIR}/antigravity-0a1b2c3d4e5f6a7b`;
    for (const file of [
      `${WRITE_DIRS.antigravity}/ai-collab-limits-0a1b2c3d4e5f.json`,
      `${WRITE_DIRS.antigravity}/ai-collab-guard.cjs`,
      `${WRITE_DIRS.antigravity}/ai-collab-guard-tools.cjs`,
      workspace,
      `${workspace}/.agents`,
      `${workspace}/.agents/hooks.json`,
      `${turnFolder}/.agents/hooks.json`,
      `${turnFolder}/.agents/plugins/ai-collab/mcp_config.json`,
    ]) {
      expect(canWrite(file, agy), file).toBe(false);
      expect(canRead(file, agy), file).toBe(true);
    }
    expect(canWrite(`${workspace}/notes.txt`, agy)).toBe(true);
  });
});

describe('the one project folder of a turn', () => {
  const PLACES: Array<[string, string]> = [
    [`${HOME}/Documents/work/app`, `${HOME}/Documents/work/other/a.txt`],
    [`${HOME}/Desktop/app`, `${HOME}/Desktop/other.txt`],
    [`${HOME}/code/app`, `${HOME}/code/other/a.txt`],
    [`${HOME}/app`, `${HOME}/other/a.txt`],
    [`${USERS}/Shared/team/app`, `${USERS}/Shared/team/other/a.txt`],
    ['/Volumes/disk/app', '/Volumes/disk/other/a.txt'],
  ];

  it.each(PLACES)('opens %s and nothing next to it', (projectDir, neighbour) => {
    for (const provider of CLIS) {
      const closed = paramsFor(provider);
      const open = paramsFor(provider, { projectDir });
      expect(canRead(`${projectDir}/src/a.ts`, open)).toBe(true);
      expect(canRead(neighbour, open)).toBe(false);
      expect(canRead(path.dirname(projectDir), open)).toBe(path.dirname(projectDir) === HOME);
      expect(canWrite(`${projectDir}/src/a.ts`, open)).toBe(false);
      // The CLIs resolve links, which needs stat() on every folder on the way.
      for (let dir = projectDir; dir !== '/'; dir = path.dirname(dir)) expect(canStat(dir, open), dir).toBe(true);
      // Hidden folders and Library hold the CLIs themselves and their logins.
      expect(canRead(`${HOME}/.local/share/${provider}/versions/1/bin`, open)).toBe(true);
      expect(canRead(`${HOME}/Library/Keychains/login.keychain-db`, open)).toBe(true);
      expect(canRead(`${HOME}/.ssh/id_rsa`, open)).toBe(false);
      if (/Documents|Desktop/.test(projectDir)) expect(canRead(`${projectDir}/src/a.ts`, closed)).toBe(false);
    }
  });

  it('keeps files with passwords or keys closed in it', () => {
    const projectDir = `${HOME}/Documents/app`;
    const params = paramsFor('claude', { projectDir });
    const secrets = [
      '.env', '.env.local', 'api/.env.production', 'server.pem', 'certs/site.key', 'id_rsa', 'keys/id_ed25519.pub',
      'deploy/production.env', 'AuthKey.p8', 'login.ppk', 'app/release.jks', 'release.keystore', 'all.kdbx',
      '.git/config', 'vendor/x/.git/config', '.npmrc', '.netrc', 'credentials.json', '.aws/credentials', '.ssh/known_hosts',
      'serviceAccountKey.json', 'shop-firebase-adminsdk-x1.json', 'google-credentials.json', 'aws_credentials',
    ];
    expect(secrets.filter((name) => canRead(`${projectDir}/${name}`, params))).toEqual([]);
    const ordinary = ['.git/HEAD', '.gitignore', 'src/environment.ts', 'docs/keys.md', 'src/credentials.ts', 'package.json', 'locales/en/auth.json', 'credentials.json.example'];
    expect(ordinary.filter((name) => !canRead(`${projectDir}/${name}`, params))).toEqual([]);
  });

  it('repeats the list in secret-files.ts exactly', () => {
    const rule = PROFILE.find(
      (r) =>
        Array.isArray(r) && r[0] === 'deny' && r[1] === 'file-read-data' && r[2] === 'file-read-xattr' &&
        Array.isArray(r[3]) && r[3][0] === 'require-all',
    ) as Expr[];
    const any = ((rule[3] as Expr[])[2] as Expr[]).slice(1) as Array<['regex', { regex: string }]>;
    expect(any.map(([, value]) => value.regex)).toEqual([...SECRET_PATH_PATTERNS]);
  });

  it('keeps the data folder closed when AI-Collab itself is the project', () => {
    for (const provider of CLIS) {
      const params = paramsFor(provider, { projectDir: REPO });
      expect(canRead(`${REPO}/src/server/config.ts`, params)).toBe(true);
      expect(canRead(`${REPO}/.env`, params)).toBe(false);
      expect(canRead(`${DATA}/ai-collab.db`, params)).toBe(false);
      expect(canWrite(`${REPO}/src/server/config.ts`, params)).toBe(false);
      for (const other of ALL) {
        expect(canRead(`${WRITE_DIRS[other]}/x`, params)).toBe(other === provider);
        expect(canWrite(`${WRITE_DIRS[other]}/x`, params)).toBe(other === provider);
      }
    }
  });

  it('is not writable in the folder for temporary files either', () => {
    const params = paramsFor('claude', { projectDir: '/private/var/folders/xy/T/app' });
    expect(canWrite('/private/var/folders/xy/T/x', params)).toBe(true);
    expect(canWrite('/private/var/folders/xy/T/app/x', params)).toBe(false);
    expect(canRead('/private/var/folders/xy/T/app/x', params)).toBe(true);
  });

  it('leaves the folder around it open when the CLI itself is installed there', () => {
    const params = paramsFor('claude', { projectDir: `${HOME}/tools/app`, binary: `${HOME}/tools/node/bin/claude` });
    expect(canRead(`${HOME}/tools/node/lib/cli.js`, params)).toBe(true);
    const system = paramsFor('claude', { projectDir: '/opt/app' });
    expect(canRead('/opt/homebrew/bin/node', system)).toBe(true);
  });

  it('refuses a folder that holds the home folder or the work folder', () => {
    for (const projectDir of [USERS, HOME, `${HOME}/.ai-collab`]) {
      expect(() => paramsFor('claude', { projectDir }), projectDir).toThrow(/smaller folder/);
    }
  });
});

describe('the copy of a project folder that agents work on', () => {
  const SANDBOXES = [`${HOME}/.ai-collab/sandbox`, '/private/var/folders/xy/T/sandbox', '/Volumes/disk/ai/sandbox'];

  it.each(SANDBOXES)('is the only copy that a turn can read when the work folder is %s', (sandboxDir) => {
    const copies = copiesDirFor(sandboxDir);
    const copy = `${copies}/shop/run1`;
    const real = `${HOME}/Documents/shop`;
    for (const provider of ALL) {
      const params = paramsFor(provider, { sandboxDir, projectDir: copy });
      expect(canRead(`${copy}/src/a.ts`, params)).toBe(true);
      expect(canRead(copy, params)).toBe(true);
      expect(canRead(`${copy}/.env`, params)).toBe(false);
      for (let dir = copy; dir !== '/'; dir = path.dirname(dir)) expect(canStat(dir, params), dir).toBe(true);
      const others = [copies, `${copies}/shop`, `${copies}/shop/run2/src/a.ts`, `${copies}/shop/run10/a.ts`, `${copies}/other/run3/a.ts`];
      expect(others.filter((file) => canRead(file, params))).toEqual([]);
      expect(canRead(`${real}/src/a.ts`, params)).toBe(false);
      const everywhere = [copies, `${copies}/shop`, copy, `${copy}/src/a.ts`, `${copy}/new.ts`, `${copies}/shop/run2/a.ts`, `${real}/a.ts`];
      expect(everywhere.filter((file) => canWrite(file, params))).toEqual([]);
      // Its own work folder is next to the copies.
      expect(canWrite(`${sandboxDir}/x`, params)).toBe(true);
      expect(canRead(`${sandboxDir}/x`, params)).toBe(true);
    }
  });

  it.each(SANDBOXES)('is closed in every other turn when the work folder is %s', (sandboxDir) => {
    const file = `${copiesDirFor(sandboxDir)}/shop/run1/src/a.ts`;
    for (const provider of ALL) {
      for (const params of [paramsFor(provider, { sandboxDir }), paramsFor(provider, { sandboxDir, projectDir: `${HOME}/Documents/shop` })]) {
        expect(canRead(file, params)).toBe(false);
        expect(canWrite(file, params)).toBe(false);
      }
    }
  });
});

describe('what belongs to connections, linked AIs and workspaces', () => {
  it.each(['/private/var/folders/xy/T/sandbox', `${HOME}/.ai-collab/sandbox`, `${HOME}/Documents/ai/sandbox`])(
    'is closed for every agent when the work folder is %s',
    (sandboxDir) => {
      const programs = programsDirFor(sandboxDir);
      const places = [programs, `${programs}/c1/code/index.js`, `${programs}/c1/state/x`, `${DATA}/connections`, `${DATA}/connections/c1.json`, `${DATA}/linked`, `${DATA}/linked/study00001.json`, `${DATA}/made`, `${DATA}/made/t1/f_1`, `${DATA}/bases`, `${DATA}/bases/t1/pack`];
      for (const provider of ALL) {
        for (const projectDir of [undefined, `${HOME}/Documents/shop`]) {
          const params = paramsFor(provider, { sandboxDir, projectDir });
          expect(places.filter((file) => canRead(file, params) || canStat(file, params))).toEqual([]);
          expect(places.filter((file) => canWrite(file, params))).toEqual([]);
        }
      }
    },
  );

  it('stays closed when the data folder is where agents may write or read', () => {
    const appDataDir = '/private/var/folders/xy/T/app/data';
    for (const [provider, more] of ALL.flatMap((id) => [[id, {}], [id, { sandboxDir: appDataDir }]] as const)) {
      const params = paramsFor(provider, { appDataDir, ...more });
      for (const file of ['connections/c1.json', 'linked/study00001.json', 'made/t1/f_1', 'bases/t1/pack']) {
        expect(canWrite(`${appDataDir}/${file}`, params)).toBe(false);
        expect(canRead(`${appDataDir}/${file}`, params)).toBe(false);
      }
    }
  });
});

describe('the workspaces of the agents', () => {
  const parts = (dir: string): string[] => [
    dir, `${dir}/state.json`, `${dir}/program/bin/msb`, `${dir}/m`, `${dir}/m/db/msb.db`, `${dir}/m/sandboxes/w-1/logs/exec.log`, `${dir}/m/cache/layers/x.erofs`,
  ];

  it.each([
    [undefined, `${HOME}/.ai-collab-vm`],
    [`${HOME}/vm`, `${HOME}/vm`],
    ['/private/var/folders/xy/T/vm', '/private/var/folders/xy/T/vm'],
    [`${HOME}/.ai-collab/sandbox/vm`, `${HOME}/.ai-collab/sandbox/vm`],
  ])('are closed for the program of every agent, wherever they lie (%s)', (machinesDir, dir) => {
    for (const provider of ALL) {
      for (const projectDir of [undefined, `${HOME}/Documents/shop`]) {
        const params = paramsFor(provider, { machinesDir, projectDir });
        expect(parts(dir).filter((file) => canRead(file, params) || canStat(file, params))).toEqual([]);
        expect([...parts(dir), `${dir}/new`].filter((file) => canWrite(file, params))).toEqual([]);
      }
    }
  });

  it('stay closed where the owner has chosen another place: everybody who starts such a program says where', () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts')).map((name) => path.join(dir, name));
    const starts = [...files('src/server'), ...files('scripts')].flatMap((file) =>
      [...fs.readFileSync(file, 'utf8').matchAll(/await wrapWithSeatbelt\(\{[\s\S]*?\n\s*\}\);/g)].map(([call]) => ({ file, call })));
    expect(starts.length).toBeGreaterThanOrEqual(7);
    expect(starts.filter(({ call }) => !/machinesDir: (this\.)?config\.paths\.machinesDir/.test(call)).map(({ file }) => file)).toEqual([]);
  });
});

it('hands every parameter that the profile uses to sandbox-exec', async () => {
  const wrapped = await wrapWithSeatbelt({
    mode: 'strict',
    binary: '/usr/bin/env',
    argv: ['x'],
    provider: 'grok',
    homeDir: HOME,
    sandboxDir: `${HOME}/.ai-collab/sandbox`,
    appDataDir: DATA,
    repoDir: REPO,
    tmpDir: '/private/var/folders/xy/T',
    providerWriteDir: WRITE_DIRS.grok,
    projectDir: `${HOME}/Documents/app`,
    probeResult: { available: true },
  });
  const given = wrapped.args.filter((_, i) => wrapped.args[i - 1] === '-D').map((v) => v.split('=')[0]);
  const used = new Set(fs.readFileSync(DEFAULT_SEATBELT_PROFILE_PATH, 'utf8').match(/(?<=\(param ")\w+/g));
  expect([...used].filter((name) => !given.includes(name))).toEqual([]);
  expect(given.filter((name) => !used.has(name!))).toEqual([]);
  expect(wrapped.args).toContain(`PROJECT_DIR=${HOME}/Documents/app`);
  expect(wrapped.args).toContain(`COPIES_DIR=${HOME}/.ai-collab/copies-sandbox`);
  expect(wrapped.args).toContain(`MACHINES_DIR=${HOME}/.ai-collab-vm`);
  expect(wrapped.args).toContain(`PROGRAMS_DIR=${HOME}/.ai-collab/programs-sandbox`);
  expect(wrapped.args).toContain(`DENY_SIBLING_3=${WRITE_DIRS.codex}`);
});
