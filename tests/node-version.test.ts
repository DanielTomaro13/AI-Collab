import fs from 'node:fs';
import path from 'node:path';
import * as sqlite from 'node:sqlite';
import { expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, '..', file), 'utf8');

it('checks the code against the types of the oldest supported Node', () => {
  const pkg = JSON.parse(read('package.json')) as {
    engines: { node: string };
    devDependencies: Record<string, string>;
  };
  const [, major] = /^>=(\d+)\.\d+\.0$/.exec(pkg.engines.node) ?? [];
  expect(major).toBeDefined();

  // The types must be those of the oldest version, or a function it lacks passes the type check.
  expect(pkg.devDependencies['@types/node']).toMatch(new RegExp(`^\\^${major}\\.`));
});

it('has the database functions that arrived with the oldest supported version', () => {
  expect(typeof sqlite.backup).toBe('function');
  const db = new sqlite.DatabaseSync(':memory:', { timeout: 1234 });
  expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 1234 });
  db.close();
});
