import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { applySecurityHeaders } from './middleware.js';

export const SECURE_SESSION_COOKIE_NAME = '__Host-ai_collab_session';
export const PLAIN_SESSION_COOKIE_NAME = 'ai_collab_session';
export const CLI_TOKEN_HEADER = 'x-ai-collab-cli-token';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
/**
 * The browser keeps the cookie longer than the session lasts. Without it the server could not tell a
 * device whose time was up from one it never knew. The session itself decides who gets in.
 */
const SESSION_COOKIE_SECONDS = (SESSION_TTL_MS * 3) / 1000;
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PAIRING_MAX_ATTEMPTS = 5;

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const STRICT_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?$/;

/**
 * Returns true if the Host header value is strictly a loopback host
 * (`127.0.0.1`, `localhost`, or `[::1]`) with an optional valid port.
 */
export function isStrictlyLoopbackHost(rawHost: string | undefined | null): boolean {
  if (!rawHost) return false;
  const host = rawHost.trim().toLowerCase();
  const match = STRICT_LOOPBACK_HOST_RE.exec(host);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    return port >= 1 && port <= 65535;
  }
  return true;
}

export interface AuthContext {
  authenticated: boolean;
  kind: 'session' | 'cli' | 'dev_no_auth' | 'automation';
  sessionId: string | null;
  deviceLabel: string | null;
  tailscaleLogin: string | null;
  tokenId?: string | null;
}

export interface PairingOffer {
  qrToken: string;
  pin: string;
  qrUrl: string;
  expiresAt: number;
}

export interface AuthDeps {
  config: AppConfig;
  repo: Repository;
  logger: Logger;
  cliToken?: string | null;
  getBoundPort?: () => number | undefined;
}

// =============================================================================
// Cryptographic & Token Helpers
// =============================================================================

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function generateNumericPin(digits = 6): string {
  const safeDigits = Math.max(4, Math.min(12, Math.floor(digits)));
  let pin = '';
  for (let i = 0; i < safeDigits; i++) {
    pin += String(crypto.randomInt(0, 10));
  }
  return pin;
}

/**
 * Constant-time string comparison.
 * Compares SHA-256 digests with `crypto.timingSafeEqual` so differing string lengths
 * never throw or short-circuit early, while guaranteeing exact equality.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const digestsEqual = crypto.timingSafeEqual(hashA, hashB);
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return digestsEqual && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Loads or generates the local loopback CLI token stored at `cliTokenPath` with `0600` permissions.
 */
export function ensureCliToken(cliTokenPath: string): string {
  const resolved = path.resolve(cliTokenPath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(parentDir, 0o700);
  } catch {
    // Best-effort chmod on restricted filesystems
  }

  if (fs.existsSync(resolved)) {
    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const existing = fs.readFileSync(resolved, 'utf8').trim();
        if (existing.length >= 32) {
          try {
            fs.chmodSync(resolved, 0o600);
          } catch {
            // Best-effort
          }
          return existing;
        }
      }
    } catch {
      // Regenerate below if unreadable
    }
  }

  const token = generateOpaqueToken(32);
  fs.writeFileSync(resolved, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Best-effort
  }
  return token;
}

// =============================================================================
// Sliding-Window Pairing Rate Limiter (Per-IP + Global)
// =============================================================================

export interface PairingRateLimiterOptions {
  windowMs?: number;
  maxPerIp?: number;
  maxGlobal?: number;
  now?: () => number;
}

export class PairingRateLimiter {
  private readonly windowMs: number;
  private readonly maxPerIp: number;
  private readonly maxGlobal: number;
  private readonly now: () => number;

  private readonly ipAttempts = new Map<string, number[]>();
  private globalAttempts: number[] = [];

  constructor(opts: PairingRateLimiterOptions = {}) {
    this.windowMs = opts.windowMs ?? 5 * 60 * 1000;
    this.maxPerIp = opts.maxPerIp ?? 15;
    this.maxGlobal = opts.maxGlobal ?? 40;
    this.now = opts.now ?? (() => Date.now());
  }

  check(ip: string): { allowed: boolean; retryAfterSeconds?: number } {
    const nowMs = this.now();
    this.prune(nowMs);

    if (this.globalAttempts.length >= this.maxGlobal) {
      const oldest = this.globalAttempts[0] ?? nowMs;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)),
      };
    }

    const bucket = this.ipAttempts.get(ip);
    if (bucket && bucket.length >= this.maxPerIp) {
      const oldest = bucket[0] ?? nowMs;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)),
      };
    }

    return { allowed: true };
  }

  record(ip: string): void {
    const nowMs = this.now();
    this.prune(nowMs);
    this.globalAttempts.push(nowMs);
    const bucket = this.ipAttempts.get(ip);
    if (bucket) {
      bucket.push(nowMs);
    } else {
      this.ipAttempts.set(ip, [nowMs]);
    }
  }

  reset(): void {
    this.ipAttempts.clear();
    this.globalAttempts = [];
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    this.globalAttempts = this.globalAttempts.filter((ts) => ts > cutoff);
    for (const [ip, timestamps] of this.ipAttempts.entries()) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.ipAttempts.delete(ip);
      } else {
        this.ipAttempts.set(ip, kept);
      }
    }
  }
}

// =============================================================================
// Active SSE Stream Registry (Instant Teardown on Session Revocation)
// =============================================================================

export class SessionStreamRegistry {
  private readonly streamsBySession = new Map<string, Set<() => void>>();

  register(sessionId: string | null, closeCallback: () => void): () => void {
    const key = sessionId ?? '__anonymous__';
    let set = this.streamsBySession.get(key);
    if (!set) {
      set = new Set<() => void>();
      this.streamsBySession.set(key, set);
    }
    set.add(closeCallback);

    return () => {
      const bucket = this.streamsBySession.get(key);
      if (!bucket) return;
      bucket.delete(closeCallback);
      if (bucket.size === 0) {
        this.streamsBySession.delete(key);
      }
    };
  }

  closeSession(sessionId: string): number {
    const bucket = this.streamsBySession.get(sessionId);
    if (!bucket) return 0;

    const callbacks = Array.from(bucket);
    this.streamsBySession.delete(sessionId);

    for (const closeFn of callbacks) {
      try {
        closeFn();
      } catch {
        // Never allow stream close errors to abort revocation
      }
    }
    return callbacks.length;
  }

  closeAll(): number {
    let closed = 0;
    const allBuckets = Array.from(this.streamsBySession.values());
    this.streamsBySession.clear();

    for (const bucket of allBuckets) {
      for (const closeFn of Array.from(bucket)) {
        closed += 1;
        try {
          closeFn();
        } catch {
          // Best-effort teardown
        }
      }
    }
    return closed;
  }

  getActiveCount(sessionId?: string): number {
    if (sessionId !== undefined) {
      return this.streamsBySession.get(sessionId)?.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.streamsBySession.values()) {
      total += bucket.size;
    }
    return total;
  }
}

// =============================================================================
// Remote Address & Cookie Helpers
// =============================================================================

interface NodeServerEnv {
  incoming?: {
    socket?: {
      remoteAddress?: string;
    };
  };
}

export function getRemoteAddress(c: Context): string | null {
  const env = c.env as NodeServerEnv | undefined;
  const addr = env?.incoming?.socket?.remoteAddress;
  if (typeof addr === 'string' && addr.length > 0) {
    return addr;
  }
  return null;
}

/**
 * Returns true if the TCP socket peer is loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`).
 * When running in-process via Hono `app.request()` (no TCP socket), treats the call as loopback
 * only if `config.trustTailscaleHeaders` is true (i.e. not configured for non-loopback binding).
 */
export function isLoopbackRemoteAddress(c: Context, config: AppConfig): boolean {
  const remoteAddr = getRemoteAddress(c);
  if (remoteAddr !== null) {
    return LOOPBACK_IPS.has(remoteAddr);
  }
  // In-memory `app.request()` has no underlying TCP socket; mirror config loopback guarantee.
  return !config.allowNonLoopback;
}

export function isSecureRequest(c: Context, config: AppConfig): boolean {
  if (c.req.url.toLowerCase().startsWith('https://')) {
    return true;
  }

  if (config.trustTailscaleHeaders && isLoopbackRemoteAddress(c, config)) {
    const xfProto = c.req.header('x-forwarded-proto')?.trim().toLowerCase();
    if (xfProto === 'https') {
      return true;
    }
    if (c.req.raw.headers.has('tailscale-user-login')) {
      return true;
    }
  }

  return false;
}

/**
 * Plain HTTP on the Mac itself never leaves the machine, and Safari throws `Secure` cookies away
 * there. Every other address needs HTTPS.
 */
function usesPlainCookie(c: Context, config: AppConfig): boolean {
  if (isSecureRequest(c, config)) return false;
  return config.devNoAuth || (isLoopbackRemoteAddress(c, config) && isStrictlyLoopbackHost(c.req.header('host')));
}

export function setSessionCookie(
  c: Context,
  rawToken: string,
  config: AppConfig,
): void {
  const useSecureCookie = !usesPlainCookie(c, config);
  const cookieName = useSecureCookie ? SECURE_SESSION_COOKIE_NAME : PLAIN_SESSION_COOKIE_NAME;

  setCookie(c, cookieName, rawToken, {
    httpOnly: true,
    secure: useSecureCookie,
    sameSite: 'Strict',
    path: '/',
    maxAge: SESSION_COOKIE_SECONDS,
  });
}

export function clearSessionCookie(c: Context, config: AppConfig): void {
  setCookie(c, SECURE_SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
    maxAge: 0,
  });

  if (usesPlainCookie(c, config) || config.devNoAuth) {
    setCookie(c, PLAIN_SESSION_COOKIE_NAME, '', {
      httpOnly: true,
      secure: false,
      sameSite: 'Strict',
      path: '/',
      maxAge: 0,
    });
  }
}

/**
 * Reads the session token strictly from cookies (NEVER URL query strings!).
 * Checks `__Host-ai_collab_session` first, falling back to `ai_collab_session`
 * ONLY on plain HTTP requests from the Mac itself.
 */
export function readSessionCookie(c: Context, config: AppConfig): string | null {
  const hostCookie = getCookie(c, SECURE_SESSION_COOKIE_NAME);
  if (hostCookie && hostCookie.trim().length > 0) {
    return hostCookie.trim();
  }

  if (usesPlainCookie(c, config)) {
    const devCookie = getCookie(c, PLAIN_SESSION_COOKIE_NAME);
    if (devCookie && devCookie.trim().length > 0) {
      return devCookie.trim();
    }
  }

  return null;
}

// =============================================================================
// Layer 1: Tailscale Identity Verification
// =============================================================================

export interface TailscaleCheckResult {
  ok: true;
  login: string | null;
}

export interface TailscaleCheckError {
  ok: false;
  error: AppError;
  reason: string;
}

/**
 * Enforces Layer 1 Tailscale identity header validation:
 * - Only trusts `Tailscale-User-Login` when `config.trustTailscaleHeaders` is true
 *   AND the TCP peer is loopback.
 * - Rejects multi-valued or malformed headers (`403 TAILSCALE_USER_DENIED`).
 * - When `config.tailscaleAllowedLogins` is non-empty, requires an exact case-insensitive match.
 */
export function verifyTailscaleIdentity(
  c: Context,
  config: AppConfig,
): TailscaleCheckResult | TailscaleCheckError {
  const hasHeader = c.req.raw.headers.has('tailscale-user-login');
  const rawLogin = c.req.header('tailscale-user-login');
  const requiresTailscale = config.tailscaleAllowedLogins.length > 0;

  if (!hasHeader && !requiresTailscale) {
    return { ok: true, login: null };
  }

  // Fail closed when Tailscale identity headers arrive without an explicit allowlist
  if (hasHeader && !requiresTailscale) {
    return {
      ok: false,
      reason: 'tailscale_allowlist_not_configured',
      error: new AppError({
        code: ERROR_CODES.TAILSCALE_USER_DENIED,
        message: 'TAILSCALE_ALLOWED_LOGINS must be configured before accepting Tailscale Serve requests.',
        status: 403,
        retryable: false,
        reason: 'no_account_allowed',
      }),
    };
  }

  // Must be on trusted loopback transport to accept Tailscale identity headers
  if (!config.trustTailscaleHeaders || !isLoopbackRemoteAddress(c, config)) {
    return {
      ok: false,
      reason: 'untrusted_tailscale_header_source',
      error: new AppError({
        code: ERROR_CODES.TAILSCALE_USER_DENIED,
        message: 'Tailscale identity headers are not trusted on this transport.',
        status: 403,
        retryable: false,
      }),
    };
  }

  if (!rawLogin || rawLogin.trim().length === 0) {
    return {
      ok: false,
      reason: 'missing_tailscale_login',
      error: new AppError({
        code: ERROR_CODES.TAILSCALE_USER_DENIED,
        message: 'Tailscale user identity header is required.',
        status: 403,
        retryable: false,
      }),
    };
  }

  // Fetch Headers joins multiple identically named headers with `, ` — reject multi-valued/whitespace
  const trimmed = rawLogin.trim();
  if (trimmed.includes(',') || /[\r\n\s]/.test(trimmed)) {
    return {
      ok: false,
      reason: 'multi_valued_tailscale_login',
      error: new AppError({
        code: ERROR_CODES.TAILSCALE_USER_DENIED,
        message: 'Malformed or multi-valued Tailscale identity header.',
        status: 403,
        retryable: false,
      }),
    };
  }

  const normalizedLogin = trimmed.toLowerCase();
  if (requiresTailscale && !config.tailscaleAllowedLogins.includes(normalizedLogin)) {
    return {
      ok: false,
      reason: 'tailscale_login_not_allowlisted',
      error: new AppError({
        code: ERROR_CODES.TAILSCALE_USER_DENIED,
        message: 'Tailscale user is not authorized for this AI-Collab instance.',
        status: 403,
        retryable: false,
        reason: 'account_not_allowed',
      }),
    };
  }

  return { ok: true, login: normalizedLogin };
}

// =============================================================================
// Auth Evaluation & Hono Guards
// =============================================================================

const lastSessionTouchMap = new Map<string, number>();

function touchSessionThrottled(repo: Repository, sessionId: string): void {
  const now = Date.now();
  const last = lastSessionTouchMap.get(sessionId) ?? 0;
  if (now - last >= 60_000) {
    lastSessionTouchMap.set(sessionId, now);
    try {
      repo.touchSession(sessionId, now);
    } catch {
      // Non-fatal touch failure
    }
  }
}

export function evaluateRequestAuth(
  c: Context,
  deps: AuthDeps,
): { ok: true; auth: AuthContext } | { ok: false; error: AppError; reason: string } {
  const { config, repo, cliToken } = deps;
  const loopback = isLoopbackRemoteAddress(c, config);
  const hasTailscaleHeader = c.req.raw.headers.has('tailscale-user-login');
  const hasForwardedHeaders =
    c.req.raw.headers.has('x-forwarded-for') || c.req.raw.headers.has('x-forwarded-proto');
  const hasStrictLoopbackHost = isStrictlyLoopbackHost(c.req.header('host'));

  // Local dev bypass ONLY when explicitly enabled, loopback socket, strictly loopback Host,
  // no proxy/forwarded headers, no Tailscale header, and no Tailscale allowlist
  if (
    config.devNoAuth &&
    loopback &&
    !hasTailscaleHeader &&
    !hasForwardedHeaders &&
    hasStrictLoopbackHost &&
    config.tailscaleAllowedLogins.length === 0
  ) {
    // Still honor an explicit valid session cookie if present so session management UI works in dev
    const devCookie = readSessionCookie(c, config);
    if (devCookie) {
      const session = repo.getSessionByTokenHash(sha256Hex(devCookie));
      if (session && session.revokedAt === null && session.expiresAt > Date.now()) {
        touchSessionThrottled(repo, session.id);
        return {
          ok: true,
          auth: {
            authenticated: true,
            kind: 'session',
            sessionId: session.id,
            deviceLabel: session.deviceLabel,
            tailscaleLogin: session.tailscaleLogin,
          },
        };
      }
    }

    return {
      ok: true,
      auth: {
        authenticated: true,
        kind: 'dev_no_auth',
        sessionId: null,
        deviceLabel: 'Local Dev',
        tailscaleLogin: null,
      },
    };
  }

  // Loopback-only Mac Companion CLI token (`bin/ai-collab`, `scripts/auth-cli.ts`)
  // Evaluated BEFORE Layer 1 Tailscale identity so local Mac CLI commands work when
  // TAILSCALE_ALLOWED_LOGINS is configured, while strictly rejecting any proxied/Tailscale request.
  const rawCliToken = c.req.header(CLI_TOKEN_HEADER);
  if (rawCliToken !== undefined) {
    const isProxied = hasTailscaleHeader || hasForwardedHeaders || !hasStrictLoopbackHost;
    if (
      !isProxied &&
      loopback &&
      cliToken &&
      cliToken.length >= 32 &&
      timingSafeStringEqual(rawCliToken.trim(), cliToken)
    ) {
      return {
        ok: true,
        auth: {
          authenticated: true,
          kind: 'cli',
          sessionId: null,
          deviceLabel: 'Mac CLI',
          tailscaleLogin: null,
        },
      };
    }

    return {
      ok: false,
      reason: isProxied ? 'cli_token_rejected_proxied_request' : 'invalid_cli_token',
      error: new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: 'Invalid or unauthorized CLI token.',
        status: 401,
        retryable: false,
      }),
    };
  }

  // Layer 1: Tailscale Identity check (AND — never OR!)
  const tsCheck = verifyTailscaleIdentity(c, config);
  if (!tsCheck.ok) {
    return tsCheck;
  }

  // Layer 2: Paired device session cookie (`__Host-ai_collab_session`)
  const cookieToken = readSessionCookie(c, config);
  if (!cookieToken) {
    return {
      ok: false,
      reason: 'missing_session_cookie',
      error: new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: 'Device pairing required. Scan the pairing QR code or enter a PIN.',
        status: 401,
        retryable: false,
      }),
    };
  }

  const session = repo.getSessionByTokenHash(sha256Hex(cookieToken));
  if (!session || session.revokedAt !== null || session.expiresAt <= Date.now()) {
    return {
      ok: false,
      reason: session?.revokedAt ? 'revoked_session' : session ? 'expired_session' : 'unknown_session',
      error: new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: 'Session expired or revoked. Please pair this device again.',
        status: 401,
        retryable: false,
      }),
    };
  }

  // Defense-in-depth: if session was bound to a Tailscale login, verify it still matches Layer 1
  if (
    session.tailscaleLogin &&
    tsCheck.login &&
    session.tailscaleLogin.toLowerCase() !== tsCheck.login.toLowerCase()
  ) {
    return {
      ok: false,
      reason: 'session_tailscale_login_mismatch',
      error: new AppError({
        code: ERROR_CODES.TAILSCALE_USER_DENIED,
        message: 'Session identity does not match Tailscale login.',
        status: 403,
        retryable: false,
        reason: 'account_changed',
      }),
    };
  }

  touchSessionThrottled(repo, session.id);

  return {
    ok: true,
    auth: {
      authenticated: true,
      kind: 'session',
      sessionId: session.id,
      deviceLabel: session.deviceLabel,
      tailscaleLogin: tsCheck.login ?? session.tailscaleLogin,
    },
  };
}

/**
 * Dual-layer authentication middleware (`Tailscale-User-Login` AND paired device cookie / loopback CLI token).
 * Never accepts session tokens in URL query strings or automation Bearer tokens.
 */
export function requireAuth(deps: AuthDeps): MiddlewareHandler {
  return async (c, next) => {
    const result = evaluateRequestAuth(c, deps);
    if (!result.ok) {
      deps.logger.warn('auth_rejected', {
        reason: result.reason,
        code: result.error.code,
        path: c.req.path,
        method: c.req.method,
      });
      applySecurityHeaders(c);
      return c.json(result.error.toEnvelope(), result.error.status as 401 | 403);
    }

    c.set('auth', result.auth);
    await next();
    return undefined;
  };
}

/**
 * Scoped Automation Token middleware strictly for `POST /api/shortcuts/ask`.
 * Enforces Layer 1 (`Tailscale-User-Login` when configured/present) AND a valid
 * non-revoked `Authorization: Bearer <token>` with scope `'shortcuts:ask'`.
 */
export function requireAutomationToken(deps: AuthDeps, requiredScope = 'shortcuts:ask'): MiddlewareHandler {
  return async (c, next) => {
    const { config, repo, logger } = deps;

    // Layer 1: Always enforce Tailscale identity when configured or present
    const tsCheck = verifyTailscaleIdentity(c, config);
    if (!tsCheck.ok) {
      logger.warn('automation_auth_tailscale_rejected', {
        reason: tsCheck.reason,
        path: c.req.path,
      });
      applySecurityHeaders(c);
      return c.json(tsCheck.error.toEnvelope(), 403);
    }

    // Layer 2: Require Authorization: Bearer <token>
    const authHeader = c.req.header('authorization');
    if (!authHeader) {
      const err = new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: 'Authorization Bearer token required.',
        status: 401,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), 401);
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const rawToken = match?.[1];
    if (!rawToken || rawToken.length < 16) {
      const err = new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: 'Malformed Authorization Bearer token.',
        status: 401,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), 401);
    }

    const record = repo.getAutomationTokenByHash(sha256Hex(rawToken));
    if (!record || record.revokedAt !== null) {
      logger.warn('automation_token_invalid', { path: c.req.path });
      const err = new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: 'Invalid or revoked automation token.',
        status: 401,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), 401);
    }

    if (!record.scopes.includes(requiredScope)) {
      logger.warn('automation_token_scope_denied', {
        tokenId: record.id,
        requiredScope,
        path: c.req.path,
      });
      const err = new AppError({
        code: ERROR_CODES.AUTH_UNPAIRED,
        message: `Automation token lacks required scope "${requiredScope}".`,
        status: 403,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), 403);
    }

    try {
      repo.touchAutomationToken(record.id);
    } catch {
      // Non-fatal
    }

    const authCtx: AuthContext = {
      authenticated: true,
      kind: 'automation',
      sessionId: null,
      deviceLabel: record.label,
      tailscaleLogin: tsCheck.login,
      tokenId: record.id,
    };
    c.set('auth', authCtx);

    await next();
    return undefined;
  };
}

// =============================================================================
// Pairing Offer Creation
// =============================================================================

export function resolvePublicBaseUrl(config: AppConfig, boundPort?: number): string {
  if (config.publicUrl) {
    return config.publicUrl.replace(/\/+$/, '');
  }
  const host = config.host === '::1' ? '[::1]' : config.host;
  const port = boundPort ?? config.port;
  return `http://${host}:${port}`;
}

/**
 * Burns all currently active unused pairing codes (both QR and PIN) so that
 * a single pairing offer can only ever pair one device and superseded offers
 * are immediately invalidated.
 */
export function burnActivePairingCodes(repo: Repository): number {
  return repo.burnAllActivePairingCodes(Date.now());
}

export function createPairingOffer(
  repo: Repository,
  config: AppConfig,
  opts?: { ttlMs?: number; boundPort?: number; requestOrigin?: string | null },
): PairingOffer {
  // Supersede any prior unused pairing offers so only one offer is active at a time
  burnActivePairingCodes(repo);

  const ttlMs = opts?.ttlMs ?? PAIRING_CODE_TTL_MS;
  const expiresAt = Date.now() + ttlMs;

  const qrToken = generateOpaqueToken(32);
  const pin = generateNumericPin(6);

  repo.createPairingCode({
    codeHash: sha256Hex(qrToken),
    kind: 'qr',
    maxAttempts: PAIRING_MAX_ATTEMPTS,
    expiresAt,
  });

  repo.createPairingCode({
    codeHash: sha256Hex(pin),
    kind: 'pin',
    maxAttempts: PAIRING_MAX_ATTEMPTS,
    expiresAt,
  });

  const baseUrl =
    config.publicUrl?.replace(/\/+$/, '') ||
    opts?.requestOrigin?.replace(/\/+$/, '') ||
    resolvePublicBaseUrl(config, opts?.boundPort);

  const qrUrl = `${baseUrl}/#token=${encodeURIComponent(qrToken)}`;

  return {
    qrToken,
    pin,
    qrUrl,
    expiresAt,
  };
}
