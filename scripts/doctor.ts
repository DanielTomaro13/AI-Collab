import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import {
  buildScrubbedEnv,
  probeCliBinary,
  resolveBinaryOnPath,
} from '../src/server/adapters/process-runner.js';
import { redactSecrets } from '../src/server/hooks/secret-guard.js';
import { redactString } from '../src/server/logger.js';
import { canonicalizePath, probeSeatbelt } from '../src/server/sandbox/seatbelt.js';
import type { ProviderId } from '../src/shared/types.js';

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
const MIN_NODE_MINOR = 13;
const LAUNCHD_LABEL = 'com.ai-collab.server';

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
  const emailRe = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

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
      env: buildScrubbedEnv(),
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

async function checkProviderCli(config: AppConfig, providerId: ProviderId): Promise<DoctorCheck> {
  const cfg = config.providers[providerId];
  const probe = await probeCliBinary(cfg.bin);
  const label = `CLI: ${providerId} (${cfg.bin})`;

  if (probe.found) {
    return {
      name: label,
      status: 'pass',
      summary: `${probe.version ?? 'found'} @ ${probe.resolvedPath ?? cfg.bin}`,
    };
  }

  const status: CheckStatus = cfg.transport === 'cli' ? 'warn' : 'pass';
  return {
    name: label,
    status,
    summary:
      cfg.transport === 'cli'
        ? `not found (transport=cli; install CLI or switch to api/mock)`
        : `not installed (transport=${cfg.transport})`,
    detail: probe.error,
  };
}

async function checkSeatbelt(config: AppConfig): Promise<DoctorCheck> {
  const probe = await probeSeatbelt();
  if (probe.available) {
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

async function checkPortAvailability(config: AppConfig): Promise<DoctorCheck> {
  const host = config.host;
  const port = config.port;
  const name = `Port (${host}:${port})`;

  const probeResult = await new Promise<{ free: boolean; code?: string; message?: string }>((resolve) => {
    const server = net.createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      resolve({ free: false, code: err.code, message: err.message });
    });
    server.once('listening', () => {
      server.close(() => resolve({ free: true }));
    });
    server.listen(port, host);
  });

  if (probeResult.free) {
    return {
      name,
      status: 'pass',
      summary: 'available',
    };
  }

  if (probeResult.code === 'EADDRINUSE') {
    // Check whether AI-Collab itself is already serving /api/health
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 1_500);
      const res = await fetch(`http://${host}:${port}/api/health`, { signal: controller.signal });
      clearTimeout(t);
      if (res.ok) {
        return {
          name,
          status: 'pass',
          summary: 'in use by running AI-Collab server (/api/health OK)',
        };
      }
    } catch {
      // Not AI-Collab or unreachable
    }
    return {
      name,
      status: 'warn',
      summary: `port ${port} is already in use by another process`,
    };
  }

  return {
    name,
    status: 'fail',
    summary: `bind check failed (${probeResult.code ?? 'error'})`,
    detail: probeResult.message,
  };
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

async function checkTailscale(): Promise<DoctorCheck[]> {
  const tsBin = resolveBinaryOnPath('tailscale');
  if (!tsBin) {
    return [
      {
        name: 'Tailscale Serve/Funnel',
        status: 'warn',
        summary: 'tailscale CLI not found (optional for loopback-only dev)',
      },
    ];
  }

  const serveRes = await runCommandSafe(tsBin, ['serve', 'status']);
  const funnelRes = await runCommandSafe(tsBin, ['funnel', 'status']);

  const serveText = `${serveRes.stdout}\n${serveRes.stderr}`.trim();
  const funnelText = `${funnelRes.stdout}\n${funnelRes.stderr}`.trim();

  const funnelActive =
    /funnel on/i.test(serveText) ||
    (funnelRes.ok &&
      funnelText.length > 0 &&
      !/no funnel config|funnel is not|not configured|funnel off/i.test(funnelText) &&
      /https?:\/\/|--|proxy|funnel on/i.test(funnelText));

  const results: DoctorCheck[] = [];

  if (funnelActive) {
    results.push({
      name: 'Tailscale Funnel Guard',
      status: 'fail',
      summary: 'TAILSCALE FUNNEL DETECTED! Disable immediately with: tailscale funnel off',
      detail: 'AI-Collab must NEVER be exposed to the public internet via Tailscale Funnel.',
    });
  } else {
    results.push({
      name: 'Tailscale Funnel Guard',
      status: 'pass',
      summary: 'no public Tailscale Funnel detected',
    });
  }

  const tsUnavailable =
    !serveRes.ok ||
    /failed to start|failed to load|failed to connect|not running|stopped|needs login/i.test(
      serveText,
    );

  if (tsUnavailable) {
    results.push({
      name: 'Tailscale Serve',
      status: 'warn',
      summary: 'tailscale serve status unavailable (Tailscale may be stopped, sandboxed, or logged out)',
      detail: serveText.split(/\r?\n/)[0] || serveRes.error,
    });
  } else if (/no serve config/i.test(serveText) || serveText.length === 0) {
    results.push({
      name: 'Tailscale Serve',
      status: 'warn',
      summary: 'not configured (run: tailscale serve --bg http://127.0.0.1:8787)',
    });
  } else {
    const firstLine = serveText.split(/\r?\n/).find((l) => l.trim().length > 0) ?? 'active';
    results.push({
      name: 'Tailscale Serve',
      status: 'pass',
      summary: `active (${firstLine.trim()})`,
    });
  }

  return results;
}

async function checkLaunchAgent(): Promise<DoctorCheck | null> {
  if (process.platform !== 'darwin') {
    return null;
  }

  const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  if (!fs.existsSync(plistPath)) {
    return {
      name: 'macOS LaunchAgent',
      status: 'warn',
      summary: 'not installed (optional; run scripts/install-launchd.sh for 24/7 hosting)',
    };
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const printRes = await runCommandSafe('/bin/launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`]);
  if (printRes.ok) {
    const stateMatch = printRes.stdout.match(/state\s*=\s*(\S+)/i);
    const state = stateMatch?.[1] ?? 'loaded';
    return {
      name: 'macOS LaunchAgent',
      status: 'pass',
      summary: `${LAUNCHD_LABEL} loaded (state=${state})`,
      detail: plistPath,
    };
  }

  return {
    name: 'macOS LaunchAgent',
    status: 'warn',
    summary: `${LAUNCHD_LABEL} plist exists but agent is not loaded in gui/${uid}`,
    detail: plistPath,
  };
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
    if (check.detail) {
      lines.push(`       ${''.padEnd(nameWidth)}  ${check.detail}`);
    }
  }

  const passCount = checks.filter((c) => c.status === 'pass').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const failCount = checks.filter((c) => c.status === 'fail').length;
  lines.push('-'.repeat(78));
  lines.push(`Summary: ${passCount} pass, ${warnCount} warn, ${failCount} fail`);
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const redact = argv.includes('--redact');

  const config = loadConfig();
  const checks: DoctorCheck[] = [];

  checks.push(await checkNodeAndSqlite());
  checks.push(await checkProviderCli(config, 'claude'));
  checks.push(await checkProviderCli(config, 'antigravity'));
  checks.push(await checkProviderCli(config, 'grok'));
  checks.push(await checkSeatbelt(config));
  checks.push(checkApiKeysAndTransports(config));
  checks.push(await checkPortAvailability(config));
  checks.push(checkSqliteDb(config));
  checks.push(checkExternalSandboxDir(config));
  checks.push(...(await checkTailscale()));

  const launchdCheck = await checkLaunchAgent();
  if (launchdCheck) {
    checks.push(launchdCheck);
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
