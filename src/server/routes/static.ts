import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Context, Env, Hono } from 'hono';
import { ERROR_CODES, type ApiErrorEnvelope } from '../../shared/errors.js';
import { applySecurityHeaders } from '../security/middleware.js';
import { acceptsGzip } from './compress.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const COMPRESSED_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.webmanifest', '.json']);

function resolveSafeStaticFile(canonicalRoot: string, reqPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }

  if (decoded.includes('\0')) return null;

  const trimmed = decoded.replace(/^\/+/, '');
  if (trimmed.length === 0) return null;

  const candidate = path.resolve(canonicalRoot, trimmed);
  if (candidate !== canonicalRoot && !candidate.startsWith(`${canonicalRoot}${path.sep}`)) {
    return null;
  }

  try {
    const real = fs.realpathSync(candidate);
    if (real !== canonicalRoot && !real.startsWith(`${canonicalRoot}${path.sep}`)) {
      return null;
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/** Serves the built web app: `/`, `/t/*` and every file of the build. */
export function registerStaticRoutes<E extends Env>(app: Hono<E>, publicDir: string): void {
  /** Compressed once per build: a new build changes the time or size of a file. */
  const compressed = new Map<string, { version: string; bytes: Buffer }>();

  const gzipped = (file: string): Buffer => {
    const { mtimeMs, size } = fs.statSync(file);
    const version = `${mtimeMs}-${size}`;
    const cached = compressed.get(file);
    if (cached?.version === version) return cached.bytes;
    const bytes = gzipSync(fs.readFileSync(file), { level: 9 });
    compressed.set(file, { version, bytes });
    return bytes;
  };

  const sendFile = (c: Context, file: string, cacheControl: string) => {
    const extension = path.extname(file).toLowerCase();
    c.header('Content-Type', MIME_TYPES[extension] ?? 'application/octet-stream');
    c.header('Cache-Control', cacheControl);
    applySecurityHeaders(c);
    if (!COMPRESSED_EXTENSIONS.has(extension)) return c.body(fs.readFileSync(file));
    c.header('Vary', 'Accept-Encoding');
    if (!acceptsGzip(c.req.header('accept-encoding'))) return c.body(fs.readFileSync(file));
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(gzipped(file)));
  };

  app.get('*', (c) => {
    const reqPath = c.req.path;
    if (reqPath.startsWith('/api/')) {
      const env: ApiErrorEnvelope = {
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'API endpoint not found.',
          retryable: false,
        },
      };
      return c.json(env, 404);
    }

    if (!fs.existsSync(publicDir)) {
      return c.text('AI-Collab PWA not built yet. Run `npm run build:web` or `npm run dev`.', 404);
    }

    let canonicalPublicDir: string;
    try {
      canonicalPublicDir = fs.realpathSync(publicDir);
    } catch {
      return c.text('Static assets directory unavailable.', 404);
    }

    // Try exact static file match first (e.g. /assets/*, /icons/*, /sw.js, /manifest.webmanifest)
    const staticFile = resolveSafeStaticFile(canonicalPublicDir, reqPath);
    if (staticFile) {
      if (reqPath === '/sw.js' || reqPath === '/index.html') {
        return sendFile(c, staticFile, 'no-cache, no-store, must-revalidate');
      }
      return sendFile(
        c,
        staticFile,
        reqPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
      );
    }

    // Missing hashed/static files must 404. Falling back to index.html would
    // return HTTP 200 text/html under a .js/.css URL; iOS PWAs can cache that
    // response and Safari then refuses to execute it as a module (nosniff).
    const looksLikeStaticFile =
      reqPath.startsWith('/assets/') ||
      reqPath.startsWith('/icons/') ||
      /\.[a-zA-Z0-9]{1,10}$/.test(reqPath);
    if (looksLikeStaticFile) {
      c.header('Cache-Control', 'no-store');
      applySecurityHeaders(c);
      return c.text('Not Found', 404);
    }

    // SPA fallback for `/` and `/t/*` (and other client routes without file extensions)
    const indexFile = resolveSafeStaticFile(canonicalPublicDir, '/index.html');
    if (indexFile) return sendFile(c, indexFile, 'no-cache, no-store, must-revalidate');

    return c.text('Not Found', 404);
  });
}
