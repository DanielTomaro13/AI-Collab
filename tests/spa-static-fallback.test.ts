import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../src/server/index.js';

describe('SPA static fallback', () => {
  let tmpRoot: string;
  let publicDir: string;
  let server: RunningServer;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-spa-fallback-'));
    publicDir = path.join(tmpRoot, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(
      path.join(publicDir, 'index.html'),
      '<!doctype html><html><head><title>AI-Collab</title></head><body><div id="root"></div></body></html>',
      'utf8',
    );

    server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(tmpRoot, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(tmpRoot, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: 'true',
        LOG_LEVEL: 'error',
        CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      publicDir,
      skipPidLock: true,
      skipCaffeinate: true,
      skipStartupQr: true,
      skipSignalHandlers: true,
      pushSender: async () => {},
    });
  });

  afterAll(async () => {
    await server.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns 404 for a missing hashed asset instead of index.html', async () => {
    const res = await fetch(`${server.baseUrl}/assets/index-does-not-exist.js`);
    const body = await res.text();
    const contentType = res.headers.get('content-type') ?? '';

    expect(res.status).toBe(404);
    expect(contentType).not.toMatch(/text\/html/i);
    expect(body).not.toMatch(/<html/i);
    expect(res.headers.get('cache-control') ?? '').toMatch(/no-store/i);
  });

  it('still serves index.html for / and client thread routes', async () => {
    const rootRes = await fetch(`${server.baseUrl}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('content-type') ?? '').toMatch(/text\/html/i);
    expect(await rootRes.text()).toMatch(/<html/i);

    const threadRes = await fetch(`${server.baseUrl}/t/some-thread`);
    expect(threadRes.status).toBe(200);
    expect(threadRes.headers.get('content-type') ?? '').toMatch(/text\/html/i);
    expect(await threadRes.text()).toMatch(/<html/i);
  });
});
