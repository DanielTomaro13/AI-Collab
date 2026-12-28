import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseEnvFile } from '../src/server/config.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-scripts-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ENV = `A="~/with space" # note
B='~/x#y'
C=~/plain   # note
D=
E= # only a note
F=no#note
`;

/** Runs lines of a script, from the first match to the last, in an empty home folder. */
function runPart(script: string, from: RegExp, to: RegExp, after: string): string {
  const lines = fs.readFileSync(path.resolve('scripts', script), 'utf8').split('\n');
  const start = lines.findIndex((line) => from.test(line));
  const end = lines.findIndex((line, i) => i > start && to.test(line));
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return execFileSync('bash', ['--norc', '-euo', 'pipefail', '-c', `${lines.slice(start, end + 1).join('\n')}\n${after}`], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: path.join(root, 'home'), REPO_DIR: root },
    encoding: 'utf8',
  });
}

describe.each(['setup.sh', 'install-launchd.sh'])('%s', (script) => {
  it('reads .env the way the server does', () => {
    fs.writeFileSync(path.join(root, '.env'), ENV);
    const keys = Object.keys(parseEnvFile(ENV));
    const print = keys.map((key) => `printf '%s\\n' "$(env_get ${key})"`).join('\n');
    const values = runPart(script, /^env_get\(\)/, /^}/, print).split('\n').slice(0, keys.length);
    expect(Object.fromEntries(keys.map((key, i) => [key, values[i]]))).toEqual(parseEnvFile(ENV));
  });
});

it('setup.sh creates the sandbox folder in the home folder', () => {
  fs.writeFileSync(path.join(root, '.env'), 'AI_COLLAB_SANDBOX_DIR=~/.local/state/box\n');
  fs.mkdirSync(path.join(root, 'home'));
  runPart('setup.sh', /^env_get\(\)/, /External sandbox dir ready/, '');
  expect(fs.statSync(path.join(root, 'home/.local/state/box')).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(path.join(root, 'home'))).toEqual(['.local']);
});

it('install-launchd.sh creates the sandbox folder in the home folder', () => {
  fs.writeFileSync(path.join(root, '.env'), 'AI_COLLAB_SANDBOX_DIR="~/.local/state/box" # mine\n');
  fs.mkdirSync(path.join(root, 'home'));
  const source = fs.readFileSync(path.resolve('scripts/install-launchd.sh'), 'utf8');
  const envGet = /^env_get\(\) \{[\s\S]*?^}/m.exec(source)![0];
  const part = /^SANDBOX_DIR=[\s\S]*?(?=^AGENTS_DIR=)/m.exec(source)![0];
  execFileSync('bash', ['--norc', '-euo', 'pipefail', '-c', `${envGet}\n${part}`], {
    env: { PATH: process.env.PATH, HOME: path.join(root, 'home'), REPO_DIR: root },
  });
  expect(fs.readdirSync(path.join(root, 'home'))).toEqual(['.local']);
  expect(fs.existsSync(path.join(root, 'home/.local/state/box'))).toBe(true);
});
