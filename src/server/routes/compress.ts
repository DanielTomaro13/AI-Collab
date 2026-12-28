import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';
import type { MiddlewareHandler } from 'hono';

const gzip = promisify(gzipCallback);

/** Below this size the time to compress is not worth the bytes. */
const MIN_BYTES = 2048;

export function acceptsGzip(acceptEncoding: string | undefined): boolean {
  return (acceptEncoding ?? '').split(',').some((part) => {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    return (name === 'gzip' || name === '*') && !params.some((p) => /^q=0(?:\.0*)?$/.test(p));
  });
}

/**
 * Compresses large JSON answers, which are complete in memory anyway. Everything else passes through
 * as it is, above all the event stream, which has to reach the phone event by event.
 */
export function compressJson(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const type = c.res.headers.get('content-type') ?? '';
    if (!type.startsWith('application/json') || c.res.headers.has('content-encoding')) return;
    c.header('Vary', 'Accept-Encoding', { append: true });
    if (!acceptsGzip(c.req.header('accept-encoding')) || c.req.method === 'HEAD') return;

    const { status, headers } = c.res;
    const body = Buffer.from(await c.res.arrayBuffer());
    const isLarge = body.length >= MIN_BYTES;
    if (isLarge) {
      headers.set('Content-Encoding', 'gzip');
      headers.delete('Content-Length');
    }
    const answer = new Response(isLarge ? await gzip(body, { level: 5 }) : body, { status, headers });
    c.res = undefined;
    c.res = answer;
  };
}
