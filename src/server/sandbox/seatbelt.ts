import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { BuiltInId, ProviderId } from '../../shared/types.js';
import { copiesDirFor } from '../changes/copies-dir.js';
import { programsDirFor } from '../connections/programs-dir.js';

export const SEATBELT_MODES = ['strict', 'auto', 'off'] as const;
export type SeatbeltMode = (typeof SEATBELT_MODES)[number];
export const SeatbeltModeSchema = z.enum(SEATBELT_MODES);

export interface SeatbeltProbeResult {
  available: boolean;
  reason?: string;
}

export interface WrapWithSeatbeltOptions {
  mode: SeatbeltMode;
  binary: string;
  argv: string[];
  provider: BuiltInId;
  sandboxDir: string;
  appDataDir: string;
  /** The isolated homes of Grok and ChatGPT when they live outside `appDataDir`. */
  grokHomeDir?: string;
  codexHomeDir?: string;
  repoDir: string;
  /** Where the machines of the agents lie, when that is not the usual place. */
  machinesDir?: string;
  providerWriteDir: string;
  providerAuthDir?: string;
  /** The one project folder this turn may read. Absent or null opens none. */
  projectDir?: string | null;
  homeDir?: string;
  tmpDir?: string;
  profilePath?: string;
  probeResult?: SeatbeltProbeResult;
}

export interface WrapWithSeatbeltResult {
  command: string;
  args: string[];
  sandboxed: boolean;
  reason?: string;
}

/** Room for this many folders above PROVIDER_WRITE_DIR. A parameter cannot hold a list. */
const PARENT_NAMES = [
  'PROVIDER_PARENT_1',
  'PROVIDER_PARENT_2',
  'PROVIDER_PARENT_3',
  'PROVIDER_PARENT_4',
  'PROVIDER_PARENT_5',
  'PROVIDER_PARENT_6',
  'PROVIDER_PARENT_7',
  'PROVIDER_PARENT_8',
] as const;

export interface SeatbeltParams extends Record<(typeof PARENT_NAMES)[number], string> {
  HOME_DIR: string;
  SANDBOX_DIR: string;
  TMP_DIR: string;
  PROVIDER_WRITE_DIR: string;
  PROVIDER_AUTH_DIR: string;
  /** A second folder the CLI may read and write. Same as PROVIDER_AUTH_DIR when it needs none. */
  PROVIDER_STATE_DIR: string;
  /** Something the CLI may read but not change. Same as PROVIDER_AUTH_DIR when it needs none. */
  PROVIDER_READ_DIR: string;
  PROVIDER_BINARY: string;
  APP_DATA_DIR: string;
  REPO_DIR: string;
  /** Copies of project folders, one per run. A turn may read at most its own, as PROJECT_DIR. */
  COPIES_DIR: string;
  /** Programs that the app starts for connections. No agent opens them. */
  PROGRAMS_DIR: string;
  /** The machines of the agents and the program that runs them. What they do in there goes through the app. */
  MACHINES_DIR: string;
  PROJECT_DIR: string;
  /** The folder around the project, whose other contents are closed. */
  PROJECT_PARENT_DIR: string;
  /** The folder directly inside the home folder that holds the project, for example Documents. */
  PROJECT_TOP_DIR: string;
  DENY_SIBLING_1: string;
  DENY_SIBLING_2: string;
  DENY_SIBLING_3: string;
}

const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';
const PROBE_TIMEOUT_MS = 3000;
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SEATBELT_PROFILE_PATH = path.resolve(THIS_DIR, 'cli-chat.sb');

function assertSafeParamValue(name: string, value: string): string {
  if (!value || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: `Invalid Seatbelt parameter value for ${name}`,
      status: 500,
      retryable: false,
    });
  }
  return value;
}

/**
 * Canonicalizes a filesystem path. The native function also returns the letter case that is on
 * the disk, which the sandbox compares and a Mac otherwise ignores.
 * If the leaf path does not yet exist (e.g. a sibling provider config dir),
 * canonicalizes the deepest existing ancestor and joins the remaining segments.
 */
export function canonicalizePath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `Failed to canonicalize path "${targetPath}": ${(err as Error).message}`,
        status: 500,
        retryable: false,
      });
    }
  }

  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = fs.realpathSync.native(cursor);
      return path.join(realAncestor, ...trailing);
    } catch {
      // Keep walking up until an existing ancestor is found.
    }
  }
}

function isPathInsideOrEqual(candidate: string, container: string): boolean {
  if (candidate === container) {
    return true;
  }
  const normalizedContainer = container.endsWith(path.sep) ? container : `${container}${path.sep}`;
  return candidate.startsWith(normalizedContainer);
}

/**
 * Returns true if `parentCandidate` is equal to OR an ancestor directory of `target`.
 */
function isEqualOrParentDir(parentCandidate: string, target: string): boolean {
  const rel = path.relative(parentCandidate, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Ensures the external CLI sandbox directory exists with 0700 permissions,
 * is NOT a symlink, and lives strictly outside `process.cwd()`.
 * Returns the canonical `fs.realpathSync` path.
 */
export function ensureExternalSandboxDir(dirPath: string): string {
  if (!dirPath || !dirPath.trim()) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: 'Sandbox directory path must be non-empty',
      status: 500,
      retryable: false,
    });
  }

  const realCwd = fs.realpathSync.native(process.cwd());
  const absPath = path.resolve(dirPath);
  const preCanonical = canonicalizePath(absPath);

  if (isPathInsideOrEqual(preCanonical, realCwd) || isPathInsideOrEqual(absPath, realCwd)) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: 'Sandbox directory must be located outside the repository working directory',
      status: 500,
      retryable: false,
    });
  }

  let existed = false;
  try {
    const stat = fs.lstatSync(absPath);
    existed = true;
    if (stat.isSymbolicLink()) {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: 'Sandbox directory must not be a symbolic link',
        status: 500,
        retryable: false,
      });
    }
    if (!stat.isDirectory()) {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: 'Sandbox path exists but is not a directory',
        status: 500,
        retryable: false,
      });
    }
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `Failed to inspect sandbox directory: ${(err as Error).message}`,
        status: 500,
        retryable: false,
      });
    }
  }

  if (!existed) {
    fs.mkdirSync(absPath, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(absPath, 0o700);

  const verifiedStat = fs.lstatSync(absPath);
  if (verifiedStat.isSymbolicLink() || !verifiedStat.isDirectory()) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: 'Sandbox directory failed post-creation symlink/directory check',
      status: 500,
      retryable: false,
    });
  }

  const realDir = fs.realpathSync.native(absPath);
  if (isPathInsideOrEqual(realDir, realCwd)) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: 'Canonical sandbox directory resolves inside the repository working directory',
      status: 500,
      retryable: false,
    });
  }

  return realDir;
}

const LEFTOVER_MS = 24 * 60 * 60 * 1000;

/** Removes files and folders that a turn left behind because the server stopped in the middle of it. */
export function removeLeftovers(sandboxDir: string, named: string | RegExp): void {
  for (const name of fs.readdirSync(sandboxDir)) {
    if (!(typeof named === 'string' ? name.startsWith(named) : named.test(name))) continue;
    const target = path.join(sandboxDir, name);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > LEFTOVER_MS) fs.rmSync(target, { recursive: true, force: true });
  }
}

/**
 * Probes whether macOS Seatbelt (`/usr/bin/sandbox-exec`) is available and
 * not blocked by a nested sandbox (exit code 71 / sandbox_apply error).
 */
export async function probeSeatbelt(
  args: readonly string[] = ['-p', '(version 1)(allow default)', '/usr/bin/true'],
): Promise<SeatbeltProbeResult> {
  if (process.platform !== 'darwin') {
    return {
      available: false,
      reason: `Seatbelt is only supported on macOS (current platform: ${process.platform})`,
    };
  }

  if (!fs.existsSync(SANDBOX_EXEC_PATH)) {
    return {
      available: false,
      reason: `${SANDBOX_EXEC_PATH} not found`,
    };
  }

  return new Promise<SeatbeltProbeResult>((resolve) => {
    let settled = false;
    let stderrText = '';

    const finish = (result: SeatbeltProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(
      SANDBOX_EXEC_PATH,
      [...args],
      {
        shell: false,
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { PATH: '/usr/bin:/bin' },
      },
    );

    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }
      }
      finish({ available: false, reason: 'Seatbelt probe timed out after 3000ms' });
    }, PROBE_TIMEOUT_MS);
    timer.unref();

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrText.length < 4096) {
        stderrText += chunk;
      }
    });

    child.on('error', (err) => {
      finish({ available: false, reason: `Failed to spawn sandbox-exec: ${err.message}` });
    });

    child.on('exit', (code, signal) => {
      if (code === 0) {
        finish({ available: true });
        return;
      }
      const trimmed = stderrText.trim();
      if (code === 71 || /sandbox_apply|Operation not permitted|already sandboxed/i.test(trimmed)) {
        finish({
          available: false,
          reason: `Seatbelt cannot nest inside an already-sandboxed process (exit ${code ?? 'unknown'})${trimmed ? `: ${trimmed}` : ''}`,
        });
        return;
      }
      finish({
        available: false,
        reason: `sandbox-exec probe failed (code=${code ?? 'null'}, signal=${signal ?? 'null'})${trimmed ? `: ${trimmed}` : ''}`,
      });
    });
  });
}

function resolveSiblingDenyDirs(
  provider: BuiltInId,
  realAppDataDir: string,
  grokDir: string,
  codexDir: string,
): [string, string, string] {
  const claudeDir = canonicalizePath(path.join(realAppDataDir, 'claude-home'));
  const antigravityDir = canonicalizePath(path.join(realAppDataDir, 'antigravity-home'));

  switch (provider) {
    case 'claude':
      return [grokDir, antigravityDir, codexDir];
    case 'grok':
      return [claudeDir, antigravityDir, codexDir];
    case 'antigravity':
      return [claudeDir, grokDir, codexDir];
    case 'codex':
      return [claudeDir, grokDir, antigravityDir];
  }
}

function defaultProviderAuthDir(provider: BuiltInId, realHomeDir: string, grokDir: string): string {
  switch (provider) {
    case 'claude':
      return canonicalizePath(path.join(realHomeDir, '.claude'));
    case 'antigravity':
      return canonicalizePath(path.join(realHomeDir, '.gemini', 'antigravity-cli'));
    case 'grok':
      return grokDir;
    case 'codex':
      return canonicalizePath(path.join(realHomeDir, '.codex'));
  }
}

/** What a CLI keeps in the home folder besides its login folder. */
function extraProviderPaths(
  provider: BuiltInId,
  realHomeDir: string,
): { stateDir?: string; readDir?: string } {
  switch (provider) {
    case 'claude':
      return { readDir: canonicalizePath(path.join(realHomeDir, '.claude.json')) };
    case 'antigravity': {
      const configDir = canonicalizePath(path.join(realHomeDir, '.gemini', 'config'));
      return { stateDir: path.join(configDir, 'projects'), readDir: configDir };
    }
    case 'grok':
    case 'codex':
      return {};
  }
}

/**
 * Makes the folder in which a CLI writes besides its login folder. In the sandbox the CLI may write in it, but it may
 * not make the folder around it. Without this, `agy` fails when it was signed in and never used in the terminal.
 */
export function ensureStateDir(provider: BuiltInId, homeDir: string = os.homedir()): void {
  const { stateDir } = extraProviderPaths(provider, canonicalizePath(homeDir));
  if (!stateDir) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch {
    // The CLI says itself what it cannot do.
  }
}

/** True for `.nvm`, `Library` and the like: CLIs and their settings live there. */
function isHiddenOrLibraryInHome(target: string, realHomeDir: string): boolean {
  const [first = ''] = path.relative(realHomeDir, target).split(path.sep);
  return isEqualOrParentDir(realHomeDir, target) && (first.startsWith('.') || first === 'Library');
}

/**
 * The folder around the project, when everything else in it can be closed without closing system
 * files or the CLI itself. Null leaves this to the CLI's own rules.
 */
function closableParentDir(
  realProjectDir: string,
  realHomeDir: string,
  programs: string[],
): string | null {
  const parent = path.dirname(realProjectDir);
  if (parent === realHomeDir) {
    // The profile recognizes hidden folders and Library only in a home folder two levels deep.
    if (!/^\/[^/]+\/[^/]+$/.test(realHomeDir)) return null;
  } else {
    const roots = [realHomeDir, path.join(path.dirname(realHomeDir), 'Shared')];
    const onOtherDisk = /^\/Volumes\/[^/]/.test(parent);
    if (!onOtherDisk && !roots.some((root) => isEqualOrParentDir(root, parent))) return null;
  }
  const closesProgram = programs.some(
    (file) => isEqualOrParentDir(parent, file) && !isHiddenOrLibraryInHome(file, realHomeDir),
  );
  return closesProgram ? null : parent;
}

function projectParams(
  opts: { projectDir?: string | null; binary?: string },
  realHomeDir: string,
  realSandboxDir: string,
): Pick<SeatbeltParams, 'PROJECT_DIR' | 'PROJECT_PARENT_DIR' | 'PROJECT_TOP_DIR'> {
  // A parameter cannot be left out, so an unused one names something that does not exist.
  const none = path.join(realSandboxDir, '.no-project');
  if (!opts.projectDir) return { PROJECT_DIR: none, PROJECT_PARENT_DIR: none, PROJECT_TOP_DIR: none };

  const realProjectDir = canonicalizePath(opts.projectDir);
  if (isEqualOrParentDir(realProjectDir, realHomeDir) || isEqualOrParentDir(realProjectDir, realSandboxDir)) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: 'This project folder holds your home folder or the work folder of AI-Collab. Choose a smaller folder.',
      status: 500,
      retryable: false,
    });
  }
  const programs = [process.execPath, ...(opts.binary ? [opts.binary] : [])];
  const parent = closableParentDir(
    realProjectDir,
    realHomeDir,
    programs.flatMap((file) => [file, canonicalizePath(file)]),
  );
  const [top = ''] = path.relative(realHomeDir, realProjectDir).split(path.sep);
  return {
    PROJECT_DIR: assertSafeParamValue('PROJECT_DIR', realProjectDir),
    PROJECT_PARENT_DIR: parent ?? none,
    PROJECT_TOP_DIR: isEqualOrParentDir(realHomeDir, realProjectDir) ? path.join(realHomeDir, top) : none,
  };
}

/** The folders above `dir`, nearest first. `dir` itself stands in for the names that are left over. */
function parentParams(dir: string): Record<(typeof PARENT_NAMES)[number], string> {
  const parents: string[] = [];
  for (let parent = path.dirname(dir); parent !== path.dirname(parent); parent = path.dirname(parent)) {
    parents.push(parent);
  }
  return Object.fromEntries(PARENT_NAMES.map((name, i) => [name, parents[i] ?? dir])) as Record<
    (typeof PARENT_NAMES)[number],
    string
  >;
}

/**
 * Ensures an isolated provider write directory exists under `data/` with 0700
 * permissions and is not a symlink. Returns the canonical path.
 */
export function ensureIsolatedProviderDir(dirPath: string, provider: ProviderId): string {
  const absDir = path.resolve(dirPath);
  try {
    const stat = fs.lstatSync(absDir);
    if (stat.isSymbolicLink()) {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `Isolated ${provider} directory must not be a symbolic link.`,
        provider,
        status: 500,
        retryable: false,
      });
    }
    if (!stat.isDirectory()) {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `Isolated ${provider} path exists but is not a directory.`,
        provider,
        status: 500,
        retryable: false,
      });
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `Failed to inspect isolated ${provider} directory: ${(err as Error).message}`,
        provider,
        status: 500,
        retryable: false,
      });
    }
    fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
  }

  fs.chmodSync(absDir, 0o700);
  return fs.realpathSync.native(absDir);
}

/**
 * Builds canonicalized Seatbelt `-D` parameter values for a given provider.
 */
export function buildSeatbeltParams(opts: {
  provider: BuiltInId;
  sandboxDir: string;
  appDataDir: string;
  grokHomeDir?: string;
  codexHomeDir?: string;
  repoDir: string;
  machinesDir?: string;
  providerWriteDir: string;
  providerAuthDir?: string;
  projectDir?: string | null;
  binary?: string;
  homeDir?: string;
  tmpDir?: string;
}): SeatbeltParams {
  const realHomeDir = assertSafeParamValue(
    'HOME_DIR',
    canonicalizePath(opts.homeDir ?? os.homedir()),
  );
  const realSandboxDir = assertSafeParamValue('SANDBOX_DIR', canonicalizePath(opts.sandboxDir));
  const realTmpDir = assertSafeParamValue('TMP_DIR', canonicalizePath(opts.tmpDir ?? os.tmpdir()));
  const realProviderWriteDir = assertSafeParamValue(
    'PROVIDER_WRITE_DIR',
    canonicalizePath(opts.providerWriteDir),
  );
  const realAppDataDir = assertSafeParamValue('APP_DATA_DIR', canonicalizePath(opts.appDataDir));
  const realRepoDir = assertSafeParamValue('REPO_DIR', canonicalizePath(opts.repoDir));
  const realGrokHomeDir = canonicalizePath(opts.grokHomeDir ?? path.join(realAppDataDir, 'grok-home'));
  const realCodexHomeDir = canonicalizePath(opts.codexHomeDir ?? path.join(realAppDataDir, 'codex-home'));

  if (
    isEqualOrParentDir(realProviderWriteDir, realAppDataDir) ||
    isEqualOrParentDir(realProviderWriteDir, realRepoDir) ||
    isEqualOrParentDir(realProviderWriteDir, realHomeDir)
  ) {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message:
        'PROVIDER_WRITE_DIR must not equal or be a parent directory of APP_DATA_DIR, REPO_DIR, or HOME_DIR',
      status: 500,
      retryable: false,
    });
  }

  const realProviderAuthDir = assertSafeParamValue(
    'PROVIDER_AUTH_DIR',
    canonicalizePath(
      opts.providerAuthDir ?? defaultProviderAuthDir(opts.provider, realHomeDir, realGrokHomeDir),
    ),
  );

  const [sibling1, sibling2, sibling3] = resolveSiblingDenyDirs(
    opts.provider,
    realAppDataDir,
    realGrokHomeDir,
    realCodexHomeDir,
  );
  const extra = extraProviderPaths(opts.provider, realHomeDir);

  return {
    HOME_DIR: realHomeDir,
    SANDBOX_DIR: realSandboxDir,
    TMP_DIR: realTmpDir,
    PROVIDER_WRITE_DIR: realProviderWriteDir,
    ...parentParams(realProviderWriteDir),
    PROVIDER_AUTH_DIR: realProviderAuthDir,
    PROVIDER_STATE_DIR: extra.stateDir ?? realProviderAuthDir,
    PROVIDER_READ_DIR: extra.readDir ?? realProviderAuthDir,
    PROVIDER_BINARY: opts.binary
      ? assertSafeParamValue('PROVIDER_BINARY', canonicalizePath(opts.binary))
      : realProviderAuthDir,
    APP_DATA_DIR: realAppDataDir,
    REPO_DIR: realRepoDir,
    COPIES_DIR: assertSafeParamValue('COPIES_DIR', canonicalizePath(copiesDirFor(realSandboxDir))),
    PROGRAMS_DIR: assertSafeParamValue('PROGRAMS_DIR', canonicalizePath(programsDirFor(realSandboxDir))),
    MACHINES_DIR: assertSafeParamValue('MACHINES_DIR', canonicalizePath(opts.machinesDir ?? path.join(realHomeDir, '.ai-collab-vm'))),
    ...projectParams(opts, realHomeDir, realSandboxDir),
    DENY_SIBLING_1: assertSafeParamValue('DENY_SIBLING_1', sibling1),
    DENY_SIBLING_2: assertSafeParamValue('DENY_SIBLING_2', sibling2),
    DENY_SIBLING_3: assertSafeParamValue('DENY_SIBLING_3', sibling3),
  };
}

/**
 * Wraps a CLI command invocation in macOS Seatbelt (`sandbox-exec -f cli-chat.sb -D ... -- <binary> ...argv`).
 * Never interpolates parameters into `-p`.
 *
 * - `mode: 'off'` bypasses Seatbelt and returns `{ command: binary, args: argv, sandboxed: false }`.
 * - `mode: 'strict'` throws `AppError(ERROR_CODES.SANDBOX_ERROR)` if Seatbelt is unavailable.
 * - `mode: 'auto'` gracefully falls back to unsandboxed execution when nested or non-macOS.
 */
export async function wrapWithSeatbelt(
  opts: WrapWithSeatbeltOptions,
): Promise<WrapWithSeatbeltResult> {
  const mode = SeatbeltModeSchema.parse(opts.mode);

  if (mode === 'off') {
    return {
      command: opts.binary,
      args: [...opts.argv],
      sandboxed: false,
      reason: 'Seatbelt disabled (mode=off)',
    };
  }

  const probe = opts.probeResult ?? (await probeSeatbelt());
  if (!probe.available) {
    if (mode === 'strict') {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: `Seatbelt strict mode requires sandbox-exec: ${probe.reason ?? 'unavailable'}`,
        provider: opts.provider,
        status: 500,
        retryable: false,
      });
    }
    return {
      command: opts.binary,
      args: [...opts.argv],
      sandboxed: false,
      reason: probe.reason ?? 'Seatbelt unavailable',
    };
  }

  const rawProfilePath = opts.profilePath ?? DEFAULT_SEATBELT_PROFILE_PATH;
  if (!fs.existsSync(rawProfilePath)) {
    const reason = `Seatbelt profile not found at ${rawProfilePath}`;
    if (mode === 'strict') {
      throw new AppError({
        code: ERROR_CODES.SANDBOX_ERROR,
        message: reason,
        provider: opts.provider,
        status: 500,
        retryable: false,
      });
    }
    return {
      command: opts.binary,
      args: [...opts.argv],
      sandboxed: false,
      reason,
    };
  }

  const resolvedProfile = assertSafeParamValue('PROFILE_PATH', fs.realpathSync.native(rawProfilePath));
  const params = buildSeatbeltParams(opts);

  const args: string[] = [
    '-f',
    resolvedProfile,
    ...Object.entries(params).flatMap(([name, value]) => ['-D', `${name}=${value}`]),
    '--',
    opts.binary,
    ...opts.argv,
  ];

  return {
    command: SANDBOX_EXEC_PATH,
    args,
    sandboxed: true,
  };
}
