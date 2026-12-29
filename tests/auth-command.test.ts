import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { NO_ENV_FILE } from './no-env-file.js';

const TSX = fileURLToPath(import.meta.resolve('tsx'));
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-auth-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function auth(...args: string[]) {
  const env = { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: dir, AI_COLLAB_DATA_DIR: path.join(dir, 'data'), PORT: '9' };
  return spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', TSX, path.resolve('scripts/auth-cli.ts'), ...args],
    { env, encoding: 'utf8' },
  );
}

const active = () => {
  const db = new DbClient(path.join(dir, 'data', 'ai-collab.db'));
  try {
    return new Repository(db).listActiveSessions().length;
  } finally {
    db.close();
  }
};

it('signs nobody out when it is only asked how it works, or does not know a word', () => {
  fs.mkdirSync(path.join(dir, 'data'));
  const db = new DbClient(path.join(dir, 'data', 'ai-collab.db'));
  new Repository(db).createSession({ tokenHash: 'x'.repeat(64), deviceLabel: 'Phone', expiresAt: Date.now() + 60_000 });
  db.close();

  expect(auth('revoke-all', '--help')).toMatchObject({ status: 0, stdout: expect.stringContaining('Usage:') });
  expect(auth('revoke-all', 'phone')).toMatchObject({ status: 1, stderr: expect.stringContaining('Nothing was done') });
  expect(auth('pair', '--help').stdout).not.toContain('PIN :');
  expect(active()).toBe(1);
  expect(auth('revoke-all').stdout).toContain('Revoked 1 active session.');
  expect(active()).toBe(0);
}, 60_000);
