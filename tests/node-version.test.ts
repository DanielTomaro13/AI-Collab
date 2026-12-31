import fs from 'node:fs';
import path from 'node:path';
import * as sqlite from 'node:sqlite';
import { expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, '..', file), 'utf8');

it('names the same oldest Node version wherever it is checked', () => {
  const pkg = JSON.parse(read('package.json')) as {
    engines: { node: string };
    devDependencies: Record<string, string>;
  };
  const [, major, minor] = /^>=(\d+)\.(\d+)\.0$/.exec(pkg.engines.node) ?? [];
  expect(minor).toBeDefined();

  // The types must be those of the oldest version, or a function it lacks passes the type check.
  expect(pkg.devDependencies['@types/node']).toMatch(new RegExp(`^\\^${major}\\.`));
  expect(read('scripts/doctor.ts')).toContain(`MIN_NODE_MAJOR = ${major};\nconst MIN_NODE_MINOR = ${minor};`);
  for (const script of ['scripts/setup.sh', 'scripts/install-launchd.sh']) {
    expect(read(script)).toContain(`"\${NODE_MAJOR}" -eq ${major} ] && [ "\${NODE_MINOR}" -lt ${minor} ]`);
    expect(read(script)).toContain(`requires >= v${major}.${minor}.0`);
  }
});

it('has the database functions that arrived with the oldest supported version', () => {
  expect(typeof sqlite.backup).toBe('function');
  const db = new sqlite.DatabaseSync(':memory:', { timeout: 1234 });
  expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 1234 });
  db.close();
});

it('gives values to the database only in the way that the oldest supported version knows', () => {
  // It refuses numbered ones, such as the first value in two places.
  const isCode = (file: string) => /\.(ts|sql)$/.test(file);
  const files = ['src', 'scripts'].flatMap((dir) =>
    fs.readdirSync(path.resolve(import.meta.dirname, '..', dir), { recursive: true, encoding: 'utf8' }).filter(isCode).map((file) => path.join(dir, file)),
  );
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((file) => /[\s(=]\?\d/.test(read(file)))).toEqual([]);
});
