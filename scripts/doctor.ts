import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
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
import { checkApiModels, checkCli, checkLimits, missingFlags } from './check-clis.js';
import { checkFolders } from './check-folders.js';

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

interface ServeStatusJson {
  Web?: Record<string, unknown>;
  AllowFunnel?: Record<string, boolean>;
}

function parsePortFromHostPortKey(key: string): number | null {
  const trimmed = key.trim();
  const idx = trimmed.lastIndexOf(':');
  if (idx === -1) return 443;
  const port = Number.parseInt(trimmed.slice(idx + 1), 10);
  return Number.isFinite(port) && port > 0 ? port : null;
}

function parsePublicUrlPort(publicUrl: string | null): number | null {
  if (!publicUrl) return null;
  try {
    const parsed = new URL(publicUrl);
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10);
      return Number.isFinite(port) ? port : null;
    }
    return parsed.protocol === 'http:' ? 80 : 443;
  } catch {
    return null;
  }
}

function tryParseJsonObject(raw: string): ServeStatusJson | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed) as ServeStatusJson;
  } catch {
    return null;
  }
}

function collectFunnelPortsFromJson(status: ServeStatusJson | null): number[] {
  if (!status?.AllowFunnel) return [];
  const ports = new Set<number>();
  for (const [key, enabled] of Object.entries(status.AllowFunnel)) {
    if (!enabled) continue;
    const port = parsePortFromHostPortKey(key);
    if (port) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

function collectFunnelPortsFromText(text: string): number[] {
  const ports = new Set<number>();
  const funnelOnRe = /https?:\/\/[^\s/]+(?::(\d+))?[^\n]*\(Funnel on\)/gi;
  let match: RegExpExecArray | null;
  while ((match = funnelOnRe.exec(text)) !== null) {
    const port = match[1] ? Number.parseInt(match[1], 10) : 443;
    if (Number.isFinite(port) && port > 0) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

function detectAiCollabServePort(
  config: AppConfig,
  serveText: string,
  serveJson: ServeStatusJson | null,
): number {
  const fromPublicUrl = parsePublicUrlPort(config.publicUrl);
  if (fromPublicUrl) return fromPublicUrl;

  const proxyNeedle = `127.0.0.1:${config.port}`;
  if (serveJson?.Web) {
    for (const [hostPort, webCfg] of Object.entries(serveJson.Web)) {
      const serialized = JSON.stringify(webCfg);
      if (serialized.includes(proxyNeedle) || serialized.includes(`localhost:${config.port}`)) {
        const port = parsePortFromHostPortKey(hostPort);
        if (port) return port;
      }
    }
  }

  const lines = serveText.split(/\r?\n/);
  let currentPort: number | null = null;
  for (const line of lines) {
    const urlMatch = line.match(/https?:\/\/[^\s/]+(?::(\d+))?/i);
    if (urlMatch) {
      currentPort = urlMatch[1] ? Number.parseInt(urlMatch[1], 10) : 443;
    }
    if (currentPort && (line.includes(proxyNeedle) || line.includes(`localhost:${config.port}`))) {
      return currentPort;
    }
  }

  return 443;
}

function funnelLooksActive(serveText: string, funnelText: string, funnelResOk: boolean): boolean {
  if (/funnel on/i.test(serveText) || /funnel on/i.test(funnelText)) return true;
  return (
    funnelResOk &&
    funnelText.length > 0 &&
    !/no funnel config|funnel is not|not configured|funnel off/i.test(funnelText) &&
    /https?:\/\/|--|proxy|funnel on|AllowFunnel/i.test(funnelText)
  );
}

async function checkTailscale(config: AppConfig): Promise<DoctorCheck[]> {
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
  const serveJsonRes = await runCommandSafe(tsBin, ['serve', 'status', '--json']);
  const funnelJsonRes = await runCommandSafe(tsBin, ['funnel', 'status', '--json']);

  const serveText = `${serveRes.stdout}\n${serveRes.stderr}`.trim();
  const funnelText = `${funnelRes.stdout}\n${funnelRes.stderr}`.trim();
  const serveJson = tryParseJsonObject(serveJsonRes.stdout);
  const funnelJson = tryParseJsonObject(funnelJsonRes.stdout) ?? serveJson;

  const funnelPorts = [
    ...new Set([
      ...collectFunnelPortsFromJson(funnelJson),
      ...collectFunnelPortsFromJson(serveJson),
      ...collectFunnelPortsFromText(`${serveText}\n${funnelText}`),
    ]),
  ].sort((a, b) => a - b);

  const funnelActive = funnelPorts.length > 0 || funnelLooksActive(serveText, funnelText, funnelRes.ok);
  const aiCollabServePort = detectAiCollabServePort(config, serveText, serveJson);
  const results: DoctorCheck[] = [];

  if (!funnelActive) {
    results.push({
      name: 'Tailscale Funnel Guard',
      status: 'pass',
      summary: 'no public Tailscale Funnel detected',
    });
  } else {
    const exposingPorts = funnelPorts.length > 0 ? funnelPorts : [443];
    const exposesAiCollab = exposingPorts.includes(aiCollabServePort);
    if (exposesAiCollab) {
      results.push({
        name: 'Tailscale Funnel Guard',
        status: 'fail',
        summary: `TAILSCALE FUNNEL is exposing AI-Collab Serve port ${aiCollabServePort}`,
        detail:
          'Disable Funnel on that port only (for example: tailscale funnel --https=' +
          `${aiCollabServePort} off). Keep AI-Collab on private Tailscale Serve.`,
      });
    } else {
      results.push({
        name: 'Tailscale Funnel Guard',
        status: 'warn',
        summary: `unrelated Funnel detected on port(s) ${exposingPorts.join(', ')}; AI-Collab Serve port ${aiCollabServePort} is not publicly funneled`,
        detail:
          'AI-Collab must never be published with Funnel. If port 443 is occupied, serve AI-Collab with: tailscale serve --bg --https=8443 http://127.0.0.1:8787',
      });
    }
  }

  const tsUnavailable =
    !serveRes.ok ||
    /failed to start|failed to load|failed to connect|not running|stopped|needs login/i.test(
      serveText,
    );

  const serveHint =
    funnelActive && (funnelPorts.includes(443) || funnelPorts.length === 0)
      ? 'not configured (port 443 is in use; run: tailscale serve --bg --https=8443 http://127.0.0.1:8787)'
      : 'not configured (run: tailscale serve --bg http://127.0.0.1:8787)';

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
      summary: serveHint,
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
  const registry = createRegistry(config);
  checks.push(await checkCli(config, registry, 'claude'));
  checks.push(await checkCli(config, registry, 'antigravity'));
  checks.push(await checkCli(config, registry, 'grok'));
  checks.push(await checkChatGpt(config));
  checks.push(await checkSeatbelt(config));
  checks.push(checkApiKeysAndTransports(config));
  for (const provider of PROVIDER_IDS) {
    const check = await checkApiModels(config, registry, provider);
    if (check) checks.push(check);
  }
  checks.push(checkLimits(config));
  checks.push(await checkPortAvailability(config));
  checks.push(checkSqliteDb(config));
  checks.push(checkExternalSandboxDir(config));
  checks.push(checkFolders(config, { hideNames: redact }));
  checks.push(...(await checkTailscale(config)));

  const launchdCheck = await checkLaunchAgent();
  if (launchdCheck) {
    checks.push(launchdCheck);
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
