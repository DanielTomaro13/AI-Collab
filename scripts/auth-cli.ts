import crypto from 'node:crypto';
import fs from 'node:fs';
import QRCode from 'qrcode';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { isStrictlyLoopbackHost } from '../src/server/security/auth.js';

const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes
const PAIRING_MAX_ATTEMPTS = 5;

const USAGE = `AI-Collab Auth & Pairing CLI

Usage:
  npm run auth:pair
  npm run auth:revoke
  tsx --disable-warning=ExperimentalWarning scripts/auth-cli.ts create-shortcut-token [label]

Subcommands:
  pair                          Generate a fresh 256-bit QR token + 6-digit PIN (5 min TTL, single-use, 5-attempt lockout)
  revoke-all                    Revoke all active browser/PWA sessions immediately
  create-shortcut-token [label] Mint a scoped automation token (['shortcuts:ask']) for iOS Shortcuts
`;

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

async function cmdPair(repo: Repository, baseUrl: string): Promise<void> {
  const now = Date.now();
  // Atomically supersede any prior active pairing offers before issuing a new one
  repo.burnAllActivePairingCodes(now);
  const expiresAt = now + PAIRING_TTL_MS;

  const rawQrToken = crypto.randomBytes(32).toString('base64url');
  const rawPin = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');

  repo.createPairingCode({
    codeHash: sha256Hex(rawQrToken),
    kind: 'qr',
    maxAttempts: PAIRING_MAX_ATTEMPTS,
    expiresAt,
  });

  repo.createPairingCode({
    codeHash: sha256Hex(rawPin),
    kind: 'pin',
    maxAttempts: PAIRING_MAX_ATTEMPTS,
    expiresAt,
  });

  const pairUrl = `${baseUrl}/#token=${rawQrToken}`;
  const expiresIso = new Date(expiresAt).toISOString();

  process.stdout.write('\nAI-Collab Device Pairing\n');
  process.stdout.write('============================================================\n');
  if (isStrictlyLoopbackHost(new URL(baseUrl).host)) {
    process.stdout.write('Your phone cannot open this address. It works only on this Mac.\n');
    process.stdout.write('Fill in AI_COLLAB_PUBLIC_URL in .env (npm run doctor shows the right line), restart\n');
    process.stdout.write('AI-Collab, and run this again.\n\n');
  } else {
    process.stdout.write('Scan this QR code on your phone (over Tailscale HTTPS):\n\n');
    process.stdout.write(`${await QRCode.toString(pairUrl, { type: 'terminal', small: true })}\n`);
  }
  process.stdout.write(`Pairing URL : ${pairUrl}\n`);
  process.stdout.write(`6-Digit PIN : ${rawPin.slice(0, 3)} ${rawPin.slice(3)}\n`);
  process.stdout.write(`Expires At  : ${expiresIso} (5 minutes)\n`);
  process.stdout.write('Security    : Single-use burn, 5-attempt lockout, URL fragment stripped on load.\n');
  process.stdout.write('              Do not share or screenshot this output.\n\n');
}

async function notifyServerRevokeAll(config: AppConfig): Promise<boolean> {
  if (!config.port || config.port <= 0) return false;

  let cliToken = '';
  try {
    const stat = fs.lstatSync(config.paths.cliTokenPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    cliToken = fs.readFileSync(config.paths.cliTokenPath, 'utf8').trim();
  } catch {
    return false;
  }

  if (!cliToken) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(`http://127.0.0.1:${config.port}/api/auth/sessions`, {
      method: 'DELETE',
      headers: {
        'X-AI-Collab-CLI-Token': cliToken,
      },
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function cmdRevokeAll(repo: Repository, config: AppConfig): Promise<void> {
  const revokedCount = repo.revokeAllSessions();
  process.stdout.write(
    `Revoked ${revokedCount} active ${revokedCount === 1 ? 'session' : 'sessions'}.\n`,
  );

  const notified = await notifyServerRevokeAll(config);
  if (notified) {
    process.stdout.write('Notified running server to close active SSE streams.\n');
  }
}

function cmdCreateShortcutToken(repo: Repository, rawLabel?: string): void {
  const label = (rawLabel ?? '').trim() || 'iOS Shortcut';
  const rawToken = `aic_sc_${crypto.randomBytes(32).toString('base64url')}`;
  const record = repo.createAutomationToken({
    label,
    tokenHash: sha256Hex(rawToken),
    scopes: ['shortcuts:ask'],
  });

  process.stdout.write('\nAI-Collab Automation Token Created\n');
  process.stdout.write('============================================================\n');
  process.stdout.write(`Token ID : ${record.id}\n`);
  process.stdout.write(`Label    : ${record.label}\n`);
  process.stdout.write(`Scopes   : ${record.scopes.join(', ')}\n`);
  process.stdout.write(`Token    : ${rawToken}\n`);
  process.stdout.write('------------------------------------------------------------\n');
  process.stdout.write('IMPORTANT: Save this token now — only its SHA-256 hash is stored.\n');
  process.stdout.write('Use in iOS Shortcuts with header: Authorization: Bearer <token>\n');
  process.stdout.write('Endpoint: POST <your-public-url>/api/shortcuts/ask\n\n');
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  const wantsHelp = [subcommand, ...rest].some((arg) => arg === '-h' || arg === '--help');
  if (!subcommand || subcommand === 'help' || wantsHelp) {
    process.stdout.write(USAGE);
    return;
  }

  if (rest.length > 0 && (subcommand === 'pair' || subcommand === 'revoke-all')) {
    throw new Error(`"${rest[0]}" is not known here. Nothing was done. Run with --help for usage.`);
  }

  const config = loadConfig();
  const db = new DbClient(config.paths.dbPath);
  const repo = new Repository(db);

  try {
    if (subcommand === 'pair') {
      const localUrl = `http://127.0.0.1:${config.port}`;
      const baseUrl = config.publicUrl ?? localUrl;
      await cmdPair(repo, baseUrl);
    } else if (subcommand === 'revoke-all') {
      await cmdRevokeAll(repo, config);
    } else if (subcommand === 'create-shortcut-token') {
      const label = rest.join(' ').trim();
      cmdCreateShortcutToken(repo, label || undefined);
    } else {
      throw new Error(`Unknown subcommand "${subcommand}". Run with --help for usage.`);
    }
  } finally {
    db.close();
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`auth-cli error: ${msg}\n`);
  process.exit(1);
});
