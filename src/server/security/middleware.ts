import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { isSecureRequest } from './auth.js';

export const DEFAULT_API_BODY_LIMIT_BYTES = 256 * 1024; // 256 KB
/** Room for three pictures and three text files, which grow by a third on their way. */
export const ATTACHMENT_UPLOAD_BODY_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MB

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/**
 * Applies all strict security headers directly to a Hono context.
 * Called both by middleware and error/notFound handlers so EVERY response carries them.
 */
export function applySecurityHeaders(c: Context): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    c.header(key, value);
  }
}

/** For a file that an AI made: whatever it is, it runs nothing and loads nothing in the name of the app. */
export const FILE_POLICY = "default-src 'none'; sandbox";

/**
 * Security headers middleware applied globally to every response.
 */
export function securityHeadersMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    applySecurityHeaders(c);
    await next();
    const isFile = c.res.headers.get('content-security-policy') === FILE_POLICY;
    applySecurityHeaders(c);
    if (isFile) c.header('Content-Security-Policy', FILE_POLICY);
  };
}

/** Keeps API answers, which hold conversations, out of the browser's own cache. */
export function privateByDefault(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.header('Cache-Control', 'no-store');
  };
}

/**
 * Tailscale Funnel fail-safe middleware.
 * Immediately rejects any request carrying `Tailscale-Funnel-Request` with 403 + warning log.
 */
export function funnelFailSafeMiddleware(logger: Logger): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.raw.headers.has('tailscale-funnel-request')) {
      logger.warn('tailscale_funnel_request_blocked', {
        method: c.req.method,
        path: c.req.path,
        host: c.req.header('host') ?? null,
      });
      const err = new AppError({
        code: ERROR_CODES.TAILSCALE_FUNNEL_BLOCKED,
        message: 'Public Tailscale Funnel requests are strictly blocked by AI-Collab.',
        status: 403,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), 403);
    }
    await next();
    return undefined;
  };
}

function buildAllowedHostSet(config: AppConfig, boundPort?: number): Set<string> {
  const allowed = new Set<string>();

  const effectivePort =
    typeof boundPort === 'number' && boundPort > 0 ? boundPort : config.port;

  // Only allow portless loopback hosts when listening on default HTTP/HTTPS ports (80 or 443)
  if (
    config.port === 80 ||
    config.port === 443 ||
    effectivePort === 80 ||
    effectivePort === 443
  ) {
    allowed.add('127.0.0.1');
    allowed.add('localhost');
    allowed.add('[::1]');
  }

  const ports = new Set<number>();
  if (typeof config.port === 'number' && config.port > 0) {
    ports.add(config.port);
  }
  if (typeof boundPort === 'number' && boundPort > 0) {
    ports.add(boundPort);
  }
  // In local dev mock mode (`npm run dev:mock`), Vite proxies from port 5173 with changeOrigin: false
  if (config.devNoAuth) {
    ports.add(5173);
  }

  for (const port of ports) {
    allowed.add(`127.0.0.1:${port}`);
    allowed.add(`localhost:${port}`);
    allowed.add(`[::1]:${port}`);
  }

  for (const rawHost of config.allowedHosts) {
    const clean = rawHost.trim().toLowerCase();
    if (clean.length > 0) {
      allowed.add(clean);
    }
  }

  if (config.publicUrl) {
    try {
      const parsed = new URL(config.publicUrl);
      if (parsed.host) {
        allowed.add(parsed.host.toLowerCase());
      }
      if (parsed.hostname) {
        allowed.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Invalid publicUrl already guarded by config loader
    }
  }

  return allowed;
}

const EPHEMERAL_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})$/;

/**
 * Validates whether a `Host` or `Origin` host value is permitted by the DNS-rebinding allowlist.
 */
export function isHostAllowed(
  rawHost: string | undefined | null,
  config: AppConfig,
  boundPort?: number,
): boolean {
  if (!rawHost) return false;
  const host = rawHost.trim().toLowerCase();
  if (host.length === 0 || /[\s,/@]/.test(host)) {
    return false;
  }

  const allowed = buildAllowedHostSet(config, boundPort);
  if (allowed.has(host)) {
    return true;
  }

  // When configured with ephemeral port `0` (e.g. tests before/without boundPort), allow loopback:<port>
  if (config.port === 0 && (boundPort === undefined || boundPort === 0)) {
    const m = EPHEMERAL_LOOPBACK_HOST_RE.exec(host);
    if (m?.[1]) {
      const portNum = Number(m[1]);
      if (portNum >= 1 && portNum <= 65535) {
        return true;
      }
    }
  }

  return false;
}

/**
 * DNS rebinding `Host` allowlist middleware.
 * Rejects any request with a missing, multi-valued, or non-allowlisted `Host` header.
 */
export function hostAllowlistMiddleware(
  config: AppConfig,
  logger: Logger,
  getBoundPort?: () => number | undefined,
): MiddlewareHandler {
  return async (c, next) => {
    const rawHost = c.req.header('host');
    const boundPort = getBoundPort?.();

    if (!isHostAllowed(rawHost, config, boundPort)) {
      logger.warn('forbidden_host_rejected', {
        host: rawHost ?? null,
        method: c.req.method,
        path: c.req.path,
      });
      const err = new AppError({
        code: ERROR_CODES.FORBIDDEN_HOST,
        message: 'Host header is not permitted.',
        status: 403,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), 403);
    }

    await next();
    return undefined;
  };
}

function isBearerOrCliExemptPath(reqPath: string): boolean {
  return (
    reqPath === '/api/shortcuts' ||
    reqPath.startsWith('/api/shortcuts/') ||
    reqPath === '/api/cli' ||
    reqPath.startsWith('/api/cli/')
  );
}

/** The one route that takes a file as it is. */
const FILE_UPLOAD_ROUTE_RE = /^\/api\/threads\/[^/]+\/machine\/files$/;
/** No form and no beacon of another site can send this type without asking first, like JSON. */
export const FILE_UPLOAD_TYPE = 'application/octet-stream';

/**
 * CSRF, `Sec-Fetch-Site`, `Origin`, and JSON `Content-Type` middleware for mutating `/api/*` routes.
 * Exempts bearer-authenticated `/api/shortcuts/*` and `/api/cli/*` paths from browser CSRF checks
 * (while still validating JSON payloads on those handlers).
 */
export function csrfAndOriginMiddleware(
  config: AppConfig,
  logger: Logger,
  getBoundPort?: () => number | undefined,
): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      await next();
      return undefined;
    }

    const reqPath = c.req.path;
    if (isBearerOrCliExemptPath(reqPath)) {
      await next();
      return undefined;
    }

    const rejectCsrf = (reason: string, status: 403 | 415 = 403) => {
      logger.warn('csrf_check_rejected', {
        reason,
        method,
        path: reqPath,
        origin: c.req.header('origin') ?? null,
        secFetchSite: c.req.header('sec-fetch-site') ?? null,
      });
      const err = new AppError({
        code: ERROR_CODES.CSRF_REJECTED,
        message: 'Cross-site or malformed mutating request rejected.',
        status,
        retryable: false,
      });
      applySecurityHeaders(c);
      return c.json(err.toEnvelope(), status);
    };

    // 1. Enforce strict fetch metadata when Sec-Fetch-Site is present
    const secFetchSiteRaw = c.req.header('sec-fetch-site');
    if (secFetchSiteRaw !== undefined) {
      const secFetchSite = secFetchSiteRaw.trim().toLowerCase();
      if (secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return rejectCsrf('sec_fetch_site_not_same_origin');
      }
    }

    // 2. Validate Origin (if present) against allowed hosts, request Host, and HTTPS scheme
    const originHeader = c.req.header('origin');
    if (originHeader !== undefined) {
      const trimmedOrigin = originHeader.trim();
      if (trimmedOrigin === '' || trimmedOrigin.toLowerCase() === 'null') {
        return rejectCsrf('origin_null_or_empty');
      }
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(trimmedOrigin);
      } catch {
        return rejectCsrf('origin_unparseable');
      }
      if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
        return rejectCsrf('origin_invalid_protocol');
      }
      if (isSecureRequest(c, config) && parsedOrigin.protocol !== 'https:') {
        return rejectCsrf('origin_http_on_https_request');
      }
      const boundPort = getBoundPort?.();
      if (!isHostAllowed(parsedOrigin.host, config, boundPort)) {
        return rejectCsrf('origin_host_not_allowed');
      }
      const rawHost = c.req.header('host')?.trim().toLowerCase();
      if (!rawHost || parsedOrigin.host.toLowerCase() !== rawHost) {
        return rejectCsrf('origin_host_mismatch');
      }
    }

    // 3. Require application/json Content-Type on JSON mutating routes
    const contentType = c.req.header('content-type')?.trim().toLowerCase() ?? '';
    const isJsonContentType =
      contentType === 'application/json' ||
      contentType.startsWith('application/json;') ||
      contentType.startsWith('application/json ');

    if (method === 'DELETE') {
      // DELETE endpoints typically have no body; if a Content-Type or body IS supplied, require JSON.
      const contentLength = Number(c.req.header('content-length') ?? '0');
      const hasBody = contentLength > 0 || c.req.raw.headers.has('transfer-encoding');
      if ((contentType.length > 0 || hasBody) && !isJsonContentType) {
        return rejectCsrf('delete_non_json_content_type', 415);
      }
    } else {
      // POST / PATCH / PUT require application/json to neutralize form/sendBeacon CSRF
      const isUpload = method === 'POST' && contentType === FILE_UPLOAD_TYPE && FILE_UPLOAD_ROUTE_RE.test(reqPath);
      if (!isJsonContentType && !isUpload) {
        return rejectCsrf('missing_or_non_json_content_type', 415);
      }
    }

    await next();
    return undefined;
  };
}

const ATTACHMENT_UPLOAD_ROUTE_RE = /^\/api\/threads\/[^/]+\/(?:runs|waiting|workflows)$/;

/**
 * Enforces Hono `bodyLimit` across `/api/*`:
 * - 256 KB default for all standard API endpoints
 * - 8 MB strictly where a message goes along with its pictures and files: sent, left for later or given to
 *   a workflow (`POST /api/threads/:id/runs`, `.../waiting`, `.../workflows`)
 * - not for one file for a workspace (`.../machine/files`), which its route writes down piece by piece and counts itself
 */
export function apiBodyLimitMiddleware(): MiddlewareHandler {
  const onBodyLimitError = (c: Context) => {
    const err = new AppError({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Request body exceeds maximum allowed size.',
      status: 413,
      retryable: false,
    });
    applySecurityHeaders(c);
    return c.json(err.toEnvelope(), 413);
  };

  const defaultLimit = bodyLimit({
    maxSize: DEFAULT_API_BODY_LIMIT_BYTES,
    onError: onBodyLimitError,
  });

  const attachmentLimit = bodyLimit({
    maxSize: ATTACHMENT_UPLOAD_BODY_LIMIT_BYTES,
    onError: onBodyLimitError,
  });

  return async (c, next) => {
    if (c.req.method.toUpperCase() === 'POST' && FILE_UPLOAD_ROUTE_RE.test(c.req.path)) return next();
    if (c.req.method.toUpperCase() === 'POST' && ATTACHMENT_UPLOAD_ROUTE_RE.test(c.req.path)) {
      return attachmentLimit(c, next);
    }
    return defaultLimit(c, next);
  };
}
