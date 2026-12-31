import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { CodexCliAdapter } from '../src/server/adapters/codex.js';
import {
  buildScrubbedEnv,
  resolveBinaryOnPath,
} from '../src/server/adapters/process-runner.js';
import { DEFAULT_MIGRATIONS_DIR } from '../src/server/db/client.js';
import { redactSecrets } from '../src/server/hooks/secret-guard.js';
import { redactString } from '../src/server/logger.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { canonicalizePath, probeSeatbelt } from '../src/server/sandbox/seatbelt.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import { PROVIDER_IDS } from '../src/shared/types.js';
import { checkAccess, checkChanges, sandboxProfileProblem } from './check-access.js';
import { checkAis } from './check-ais.js';
import { checkApiModels, checkCli, checkLimits, missingFlags } from './check-clis.js';
import { checkConnections } from './check-connections.js';
import { checkFolders } from './check-folders.js';
import { checkMemory } from './check-memory.js';
import { appAnswers, checkPort, checkService, findService } from './check-service.js';
import { checkTailscale, TAILSCALE_ENV } from './check-tailscale.js';
import { checkWorkspaces } from './check-workspaces.js';

type CheckStatus = 'pass' | 'warn' | 'fail';

interface DoctorCheck {
  name: string;
  status: CheckStatus;
  summary: string;
  detail?: string;
}

interface ExecResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 16;

function parseNodeVersion(raw: string): { major: number; minor: number; patch: number } {
  const cleaned = raw.replace(/^v/, '');
  const [maj = '0', min = '0', pat = '0'] = cleaned.split('.');
  return {
    major: Number.parseInt(maj, 10) || 0,
    minor: Number.parseInt(min, 10) || 0,
    patch: Number.parseInt(pat, 10) || 0,
  };
}

function isNodeVersionSupported(raw: string): boolean {
  const v = parseNodeVersion(raw);
  if (v.major > MIN_NODE_MAJOR) return true;
  if (v.major < MIN_NODE_MAJOR) return false;
  return v.minor >= MIN_NODE_MINOR;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createRedactor(): (input: string) => string {
  const homeDir = os.homedir();
  let realHomeDir = homeDir;
  try {
    realHomeDir = fs.realpathSync(homeDir);
  } catch {
    // Keep os.homedir()
  }

  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USER ?? '';
  }

  const fullHost = os.hostname();
  const shortHost = fullHost.split('.')[0] ?? '';

  const tsNetRe = new RegExp('[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.ts\\.net', 'gi');
  // Tailscale also has accounts such as name@github.
  const emailRe = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]*[A-Za-z0-9]/g;

  const exactReplacements: Array<[RegExp, string]> = [];
  if (realHomeDir && realHomeDir !== '/') {
    exactReplacements.push([new RegExp(escapeRegExp(realHomeDir), 'g'), '<redacted-home>']);
  }
  if (homeDir && homeDir !== realHomeDir && homeDir !== '/') {
    exactReplacements.push([new RegExp(escapeRegExp(homeDir), 'g'), '<redacted-home>']);
  }
  if (fullHost && fullHost.length >= 3 && fullHost.toLowerCase() !== 'localhost') {
    exactReplacements.push([new RegExp(escapeRegExp(fullHost), 'gi'), '<redacted-host>']);
  }
  if (
    shortHost &&
    shortHost.length >= 3 &&
    shortHost !== fullHost &&
    shortHost.toLowerCase() !== 'localhost'
  ) {
    exactReplacements.push([new RegExp(`\\b${escapeRegExp(shortHost)}\\b`, 'gi'), '<redacted-host>']);
  }
  if (username && username.length >= 3) {
    exactReplacements.push([new RegExp(`\\b${escapeRegExp(username)}\\b`, 'g'), '<redacted>']);
  }

  return (input: string): string => {
    let out = redactString(redactSecrets(input).redactedText);
    out = out.replace(tsNetRe, '<redacted>');
    out = out.replace(emailRe, '<redacted-email>');
    for (const [re, replacement] of exactReplacements) {
      out = out.replace(re, replacement);
    }
    return out;
  };
}

function runCommandSafe(
  binary: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  timeoutMs = 5_000,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (res: ExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const child = spawn(binary, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildScrubbedEnv(extraEnv),
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited
      }
      finish({ ok: false, code: null, stdout, stderr, error: `Timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 16384) stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });

    child.on('error', (err) => {
      finish({ ok: false, code: null, stdout, stderr, error: err.message });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, code, stdout, stderr });
    });
  });
}

async function checkNodeAndSqlite(): Promise<DoctorCheck> {
  const version = process.version;
  const supported = isNodeVersionSupported(version);
  let sqliteVersion = 'unavailable';
  let sqliteOk = false;

  try {
    const mem = new DatabaseSync(':memory:');
    try {
      const row = mem.prepare('SELECT sqlite_version() AS v').get() as { v?: string } | undefined;
      sqliteVersion = row?.v ?? 'unknown';
      sqliteOk = true;
    } finally {
      mem.close();
    }
  } catch (err) {
    sqliteVersion = err instanceof Error ? err.message : String(err);
  }

  if (!supported) {
    return {
      name: 'Node & node:sqlite',
      status: 'fail',
      summary: `${version} (requires >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0)`,
      detail: `SQLite: ${sqliteVersion}`,
    };
  }
  if (!sqliteOk) {
    return {
      name: 'Node & node:sqlite',
      status: 'fail',
      summary: `${version}, node:sqlite failed`,
      detail: sqliteVersion,
    };
  }
  return {
    name: 'Node & node:sqlite',
    status: 'pass',
    summary: `${version} (SQLite ${sqliteVersion})`,
  };
}

/** ChatGPT is optional: not having it is never a warning. */
async function checkChatGpt(config: AppConfig): Promise<DoctorCheck> {
  const { bin, transport } = config.providers.codex;
  const name = `CLI: chatgpt (${bin}, optional)`;
  if (transport !== 'cli') return { name, status: 'pass', summary: `not checked (transport=${transport})` };

  const health = await new CodexCliAdapter(config).healthCheck();
  if (health.lastErrorCode === ERROR_CODES.CLI_NOT_FOUND) {
    return {
      name,
      status: 'pass',
      summary: 'not set up (to use ChatGPT, install the Codex CLI and run: npm run codex:login)',
    };
  }
  const found = `${health.cliVersion ?? 'found'} @ ${health.cliBinary}`;
  if (health.ready) {
    const missing = await missingFlags(config, 'codex');
    return {
      name,
      status: missing?.length ? 'warn' : 'pass',
      summary: `${found}, signed in`,
      detail: missing?.length ? `It does not list ${missing.join(', ')}, which AI-Collab uses.` : health.detail,
    };
  }
  if (health.authStatus === 'missing') {
    return { name, status: 'pass', summary: `${found}, not signed in (to use ChatGPT, run: npm run codex:login)` };
  }
  return { name, status: 'warn', summary: found, detail: health.detail };
}

async function checkSeatbelt(config: AppConfig): Promise<DoctorCheck> {
  const probe = await probeSeatbelt();
  if (probe.available) {
    const problem = config.sandboxMode === 'off' ? null : await sandboxProfileProblem(config);
    if (problem) {
      return {
        name: 'macOS Seatbelt',
        status: 'fail',
        summary: "macOS does not accept AI-Collab's sandbox profile, so no agent can answer",
        detail: problem,
      };
    }
    return {
      name: 'macOS Seatbelt',
      status: 'pass',
      summary: `available (SANDBOX_MODE=${config.sandboxMode})`,
    };
  }

  const status: CheckStatus =
    config.sandboxMode === 'strict'
      ? 'fail'
      : process.platform === 'darwin'
        ? 'warn'
        : 'pass';

  return {
    name: 'macOS Seatbelt',
    status,
    summary: `unavailable (SANDBOX_MODE=${config.sandboxMode})`,
    detail: probe.reason,
  };
}

function checkApiKeysAndTransports(config: AppConfig): DoctorCheck {
  const keyStatus = [
    `ANTHROPIC_API_KEY=${config.providers.claude.apiKey ? 'set' : 'unset'}`,
    `GEMINI_API_KEY=${config.providers.antigravity.apiKey ? 'set' : 'unset'}`,
    `XAI_API_KEY=${config.providers.grok.apiKey ? 'set' : 'unset'}`,
  ].join(', ');

  const transports = [
    `claude=${config.providers.claude.transport}`,
    `antigravity=${config.providers.antigravity.transport}`,
    `grok=${config.providers.grok.transport}`,
  ].join(', ');

  const missingApiKeys: string[] = [];
  if (config.providers.claude.transport === 'api' && !config.providers.claude.apiKey) {
    missingApiKeys.push('ANTHROPIC_API_KEY');
  }
  if (config.providers.antigravity.transport === 'api' && !config.providers.antigravity.apiKey) {
    missingApiKeys.push('GEMINI_API_KEY');
  }
  if (config.providers.grok.transport === 'api' && !config.providers.grok.apiKey) {
    missingApiKeys.push('XAI_API_KEY');
  }

  return {
    name: 'Providers & API Keys',
    status: missingApiKeys.length > 0 ? 'fail' : 'pass',
    summary: transports,
    detail:
      missingApiKeys.length > 0
        ? `${keyStatus} (missing for API transport: ${missingApiKeys.join(', ')})`
        : keyStatus,
  };
}

/** Upgrades that this version has and the database does not. */
function countOpenUpgrades(db: DatabaseSync): number {
  const known = fs.readdirSync(DEFAULT_MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'));
  try {
    const rows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: string }>;
    const done = new Set(rows.map((row) => row.version));
    return known.filter((name) => !done.has(name)).length;
  } catch {
    // An empty database has no such list yet.
    return known.length;
  }
}

function checkSqliteDb(config: AppConfig): DoctorCheck {
  const dbPath = config.paths.dbPath;
  const dataDir = config.paths.dataDir;

  try {
    const dataDirExists = fs.existsSync(dataDir);
    if (dataDirExists) {
      fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
    } else {
      let ancestor = path.dirname(dataDir);
      while (!fs.existsSync(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
      fs.accessSync(ancestor, fs.constants.R_OK | fs.constants.W_OK);
    }

    const existed = fs.existsSync(dbPath);
    const probeTarget = existed
      ? dbPath
      : path.join(dataDirExists ? dataDir : os.tmpdir(), `.ai-collab-doctor-wal-${process.pid}.db`);
    const db = new DatabaseSync(probeTarget, { timeout: 3000 });
    let journalMode = 'unknown';
    let waiting = 0;
    try {
      if (!existed) {
        db.exec('PRAGMA journal_mode = WAL;');
      }
      const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
      journalMode = String(modeRow?.journal_mode ?? 'unknown').toLowerCase();

      // Non-destructive write check
      if (!existed) {
        db.exec('CREATE TABLE IF NOT EXISTS _doctor_probe (id INTEGER PRIMARY KEY);');
      } else {
        fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
        waiting = countOpenUpgrades(db);
      }
    } finally {
      db.close();
      if (!existed) {
        for (const suffix of ['', '-wal', '-shm']) {
          try {
            fs.unlinkSync(`${probeTarget}${suffix}`);
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    }

    if (waiting > 0) {
      return {
        name: 'SQLite DB & WAL',
        status: 'warn',
        summary: 'waits for its upgrade. The first start after an update does it',
        detail: 'It can take a minute, and the app answers after that. If this stays, look at the log of the service.',
      };
    }

    if (existed && journalMode !== 'wal') {
      return {
        name: 'SQLite DB & WAL',
        status: 'warn',
        summary: `writable, journal_mode=${journalMode} (expected wal)`,
        detail: dbPath,
      };
    }

    return {
      name: 'SQLite DB & WAL',
      status: 'pass',
      summary: existed ? `writable (WAL active)` : `writable (WAL verified; DB not yet created)`,
      detail: dbPath,
    };
  } catch (err) {
    return {
      name: 'SQLite DB & WAL',
      status: 'fail',
      summary: 'SQLite writability check failed',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function checkExternalSandboxDir(config: AppConfig): DoctorCheck {
  const target = config.paths.sandboxDir;
  const repoReal = fs.realpathSync(process.cwd());
  const canonical = canonicalizePath(target);
  const insideRepo =
    canonical === repoReal || canonical.startsWith(`${repoReal}${path.sep}`);

  if (insideRepo) {
    return {
      name: 'External Sandbox Dir',
      status: 'fail',
      summary: 'sandbox dir is inside the repository directory (unsafe)',
      detail: target,
    };
  }

  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) {
      return {
        name: 'External Sandbox Dir',
        status: 'fail',
        summary: 'sandbox path is a symlink (disallowed)',
        detail: target,
      };
    }
    if (!stat.isDirectory()) {
      return {
        name: 'External Sandbox Dir',
        status: 'fail',
        summary: 'sandbox path exists but is not a directory',
        detail: target,
      };
    }
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return {
        name: 'External Sandbox Dir',
        status: 'warn',
        summary: `exists with mode 0${mode.toString(8)} (recommend 0700)`,
        detail: canonical,
      };
    }
    return {
      name: 'External Sandbox Dir',
      status: 'pass',
      summary: 'present, external, 0700, non-symlink',
      detail: canonical,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        name: 'External Sandbox Dir',
        status: 'warn',
        summary: 'not yet created (auto-created on server start or scripts/setup.sh)',
        detail: target,
      };
    }
    return {
      name: 'External Sandbox Dir',
      status: 'fail',
      summary: 'unable to inspect sandbox dir',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function createRegistry(config: AppConfig): AdapterRegistry {
  return new AdapterRegistry({
    config,
    circuitStore: { getCircuitState: () => undefined, upsertCircuitState: (row) => ({ ...row, updatedAt: Date.now() }) },
  });
}

/** The adapters of the CLIs that are installed. */
function installedCliAdapters(config: AppConfig, registry: AdapterRegistry) {
  return PROVIDER_IDS.filter((id) => {
    const cfg = config.providers[id];
    return cfg.transport === 'cli' && resolveBinaryOnPath(cfg.bin) !== null;
  }).map((id) => registry.getAdapter(id));
}

function formatTable(checks: DoctorCheck[]): string {
  const statusTag: Record<CheckStatus, string> = {
    pass: 'PASS',
    warn: 'WARN',
    fail: 'FAIL',
  };
  const nameWidth = Math.max(22, ...checks.map((c) => c.name.length));
  const lines: string[] = [];
  lines.push('AI-Collab Doctor');
  lines.push('='.repeat(78));

  for (const check of checks) {
    const tag = statusTag[check.status].padEnd(4);
    const paddedName = check.name.padEnd(nameWidth);
    lines.push(`[${tag}] ${paddedName}  ${check.summary}`);
    for (const line of check.detail?.split('\n') ?? []) {
      lines.push(`       ${''.padEnd(nameWidth)}  ${line}`);
    }
  }

  const passCount = checks.filter((c) => c.status === 'pass').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const failCount = checks.filter((c) => c.status === 'fail').length;
  lines.push('-'.repeat(78));
  lines.push(`Summary: ${passCount} pass, ${warnCount} warn, ${failCount} fail`);
  return `${lines.join('\n')}\n`;
}

/** An address that the server refuses must not keep this check from showing the right one. */
function readConfig(): { config: AppConfig; badAddress: boolean } {
  try {
    return { config: loadConfig(), badAddress: false };
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('AI_COLLAB_PUBLIC_URL')) throw err;
    return { config: loadConfig({ AI_COLLAB_PUBLIC_URL: '' }), badAddress: true };
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const redact = argv.includes('--redact');

  const { config, badAddress } = readConfig();
  const checks: DoctorCheck[] = [];

  checks.push(await checkNodeAndSqlite());
  const registry = createRegistry(config);
  const linked = await checkAis(config, { hideNames: redact });
  checks.push(await checkCli(config, registry, 'claude', linked.isAnyReady));
  checks.push(await checkCli(config, registry, 'antigravity', linked.isAnyReady));
  checks.push(await checkCli(config, registry, 'grok', linked.isAnyReady));
  checks.push(await checkChatGpt(config));
  checks.push(await checkSeatbelt(config));
  checks.push(checkApiKeysAndTransports(config));
  for (const provider of PROVIDER_IDS) {
    const check = await checkApiModels(config, registry, provider);
    if (check) checks.push(check);
  }
  checks.push(checkLimits(config));
  const service = process.platform === 'darwin' ? await findService(runCommandSafe) : null;
  const answers = await appAnswers(config);
  checks.push(await checkPort(config, service, answers));
  checks.push(checkSqliteDb(config));
  checks.push(checkExternalSandboxDir(config));
  checks.push(checkFolders(config, { hideNames: redact }));
  checks.push(checkMemory(config, { hideNames: redact }));
  checks.push(...linked.checks);
  checks.push(...(await checkConnections(config, { hideNames: redact })));
  checks.push(...(await checkWorkspaces(config, registry)));
  if (process.platform === 'darwin') checks.push(checkService(service, answers));
  checks.push(...(await checkTailscale(config, (binary, args) => runCommandSafe(binary, args, TAILSCALE_ENV))));
  const address = checks.find((check) => check.name === '.env AI_COLLAB_PUBLIC_URL');
  if (badAddress && address) {
    address.status = 'fail';
    address.summary = 'is not an address with https:// at its beginning, so AI-Collab cannot start with it';
  }

  // Costs model calls, so only when asked for.
  if (argv.includes('--check-access')) {
    process.stderr.write('Asking each CLI to read a test file and to suggest three small changes. This uses three short model calls per CLI...\n');
    const installed = installedCliAdapters(config, registry);
    checks.push(...(await checkAccess(installed)), ...(await checkChanges(installed)));
  }

  const redactor = redact ? createRedactor() : (s: string) => s;
  const finalChecks: DoctorCheck[] = checks.map((c) => ({
    name: redactor(c.name),
    status: c.status,
    summary: redactor(c.summary),
    ...(c.detail ? { detail: redactor(c.detail) } : {}),
  }));

  const hasFailure = finalChecks.some((c) => c.status === 'fail');

  if (asJson) {
    const report = {
      ok: !hasFailure,
      redacted: redact,
      platform: process.platform,
      nodeVersion: process.version,
      checks: finalChecks,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatTable(finalChecks));
  }

  if (hasFailure) {
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`doctor error: ${msg}\n`);
  process.exit(1);
});
