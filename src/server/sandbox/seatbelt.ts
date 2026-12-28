import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ProviderId } from '../../shared/types.js';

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
  provider: ProviderId;
  sandboxDir: string;
  appDataDir: string;
  /** Grok's isolated home when it lives outside `appDataDir`. */
  grokHomeDir?: string;
  repoDir: string;
  providerWriteDir: string;
  providerAuthDir?: string;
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

export interface SeatbeltParams {
  HOME_DIR: string;
  SANDBOX_DIR: string;
  TMP_DIR: string;
  PROVIDER_WRITE_DIR: string;
  PROVIDER_AUTH_DIR: string;
  APP_DATA_DIR: string;
  REPO_DIR: string;
  DENY_SIBLING_1: string;
  DENY_SIBLING_2: string;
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
 * Canonicalizes a filesystem path via `fs.realpathSync`.
 * If the leaf path does not yet exist (e.g. a sibling provider config dir),
 * canonicalizes the deepest existing ancestor and joins the remaining segments.
 */
export function canonicalizePath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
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
      const realAncestor = fs.realpathSync(cursor);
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

  const realCwd = fs.realpathSync(process.cwd());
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

  const realDir = fs.realpathSync(absPath);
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

/**
 * Probes whether macOS Seatbelt (`/usr/bin/sandbox-exec`) is available and
 * not blocked by a nested sandbox (exit code 71 / sandbox_apply error).
 */
export async function probeSeatbelt(): Promise<SeatbeltProbeResult> {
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
      ['-p', '(version 1)(allow default)', '/usr/bin/true'],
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
  provider: ProviderId,
  realAppDataDir: string,
  grokDir: string,
): [string, string] {
  const claudeDir = canonicalizePath(path.join(realAppDataDir, 'claude-home'));
  const antigravityDir = canonicalizePath(path.join(realAppDataDir, 'antigravity-home'));

  switch (provider) {
    case 'claude':
      return [grokDir, antigravityDir];
    case 'grok':
      return [claudeDir, antigravityDir];
    case 'antigravity':
      return [claudeDir, grokDir];
    case 'codex':
      return [claudeDir, grokDir];
  }
}

function defaultProviderAuthDir(provider: ProviderId, realHomeDir: string, grokDir: string): string {
  switch (provider) {
    case 'claude':
      return canonicalizePath(path.join(realHomeDir, '.claude'));
    case 'antigravity':
      return canonicalizePath(path.join(realHomeDir, '.antigravity'));
    case 'grok':
      return grokDir;
    case 'codex':
      return canonicalizePath(path.join(realHomeDir, '.codex'));
  }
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
  return fs.realpathSync(absDir);
}

/**
 * Builds canonicalized Seatbelt `-D` parameter values for a given provider.
 */
export function buildSeatbeltParams(opts: {
  provider: ProviderId;
  sandboxDir: string;
  appDataDir: string;
  grokHomeDir?: string;
  repoDir: string;
  providerWriteDir: string;
  providerAuthDir?: string;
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

  const [sibling1, sibling2] = resolveSiblingDenyDirs(opts.provider, realAppDataDir, realGrokHomeDir);

  return {
    HOME_DIR: realHomeDir,
    SANDBOX_DIR: realSandboxDir,
    TMP_DIR: realTmpDir,
    PROVIDER_WRITE_DIR: realProviderWriteDir,
    PROVIDER_AUTH_DIR: realProviderAuthDir,
    APP_DATA_DIR: realAppDataDir,
    REPO_DIR: realRepoDir,
    DENY_SIBLING_1: assertSafeParamValue('DENY_SIBLING_1', sibling1),
    DENY_SIBLING_2: assertSafeParamValue('DENY_SIBLING_2', sibling2),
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

  const resolvedProfile = assertSafeParamValue('PROFILE_PATH', fs.realpathSync(rawProfilePath));
  const params = buildSeatbeltParams({
    provider: opts.provider,
    sandboxDir: opts.sandboxDir,
    appDataDir: opts.appDataDir,
    grokHomeDir: opts.grokHomeDir,
    repoDir: opts.repoDir,
    providerWriteDir: opts.providerWriteDir,
    providerAuthDir: opts.providerAuthDir,
    homeDir: opts.homeDir,
    tmpDir: opts.tmpDir,
  });

  const args: string[] = [
    '-f',
    resolvedProfile,
    '-D',
    `HOME_DIR=${params.HOME_DIR}`,
    '-D',
    `SANDBOX_DIR=${params.SANDBOX_DIR}`,
    '-D',
    `TMP_DIR=${params.TMP_DIR}`,
    '-D',
    `PROVIDER_WRITE_DIR=${params.PROVIDER_WRITE_DIR}`,
    '-D',
    `PROVIDER_AUTH_DIR=${params.PROVIDER_AUTH_DIR}`,
    '-D',
    `APP_DATA_DIR=${params.APP_DATA_DIR}`,
    '-D',
    `REPO_DIR=${params.REPO_DIR}`,
    '-D',
    `DENY_SIBLING_1=${params.DENY_SIBLING_1}`,
    '-D',
    `DENY_SIBLING_2=${params.DENY_SIBLING_2}`,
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
