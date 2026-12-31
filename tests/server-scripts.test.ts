import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NO_ENV_FILE } from './no-env-file.js';
import { parseEnvFile } from '../src/server/config.js';
import { programsDirFor } from '../src/server/connections/programs-dir.js';
import { makeFolder, vmFolder } from '../src/server/machines/vm-folder.js';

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

it('doctor shows the right lines also when the address in .env cannot be read', () => {
  const { status, stdout } = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/doctor.ts', '--json'], {
    env: {
      ...NO_ENV_FILE,
      PATH: path.join(root, 'none'),
      HOME: path.join(root, 'home'),
      AI_COLLAB_DATA_DIR: path.join(root, 'data'),
      AI_COLLAB_PUBLIC_URL: 'https://<your-mac>.<your-tailnet>.ts.net',
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
    },
    encoding: 'utf8',
  });
  expect(status).toBe(1);
  const checks = (JSON.parse(stdout) as { checks: Array<{ name: string; status: string }> }).checks;
  expect(checks.filter((check) => check.status === 'fail').map((check) => check.name)).toEqual(['.env AI_COLLAB_PUBLIC_URL']);
  expect(checks.map((check) => check.name)).toContain('.env TAILSCALE_ALLOWED_LOGINS');
  expect(checks).toContainEqual(expect.objectContaining({ name: 'Memory beside the app', status: 'pass' }));
});

/** The scripts in a folder whose name has a space, with stand-ins for what belongs to macOS. */
describe('installing on a Mac', () => {
  let app: string;
  let bin: string;
  let state: string;
  let port: number;

  const program = (name: string, text: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  const stateFile = (name: string) => path.join(state, name);
  const calls = () => fs.readFileSync(stateFile('calls'), 'utf8').trim().split('\n');
  const plist = () => fs.readFileSync(path.join(root, 'home/Library/LaunchAgents/com.ai-collab.server.plist'), 'utf8');

  beforeEach(async () => {
    [app, bin, state] = ['my app', 'bin', 'state'].map((name) => path.join(root, name)) as [string, string, string];
    for (const dir of [path.join(app, 'scripts'), bin, state, path.join(root, 'home')]) fs.mkdirSync(dir, { recursive: true });
    for (const name of ['setup.sh', 'deploy-mac.sh', 'install-launchd.sh', 'uninstall-launchd.sh']) {
      fs.copyFileSync(path.resolve('scripts', name), path.join(app, 'scripts', name));
      fs.chmodSync(path.join(app, 'scripts', name), 0o755);
    }
    fs.copyFileSync(path.resolve('.env.example'), path.join(app, '.env.example'));
    port = await new Promise<number>((resolve) => {
      const probe = http.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address() as AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    fs.writeFileSync(path.join(app, '.env'), `PORT=${port}\nTAILSCALE_ALLOWED_LOGINS=owner@example.invalid\n`);

    program('uname', 'echo Darwin');
    program('sleep', 'exec /bin/sleep 0.05');
    program('npm', `echo "npm $*" >> "$STATE/calls"; if [ "$*" = "run build" ]; then mkdir -p dist/src/server; : > dist/src/server/index.js; fi`);
    program('tailscale', `cat "$STATE/tailscale" 2>/dev/null || true`);
    // `refuse` holds how often macOS still refuses the service, `server` what the service then does,
    // and `slow` how many seconds the old one takes to stop.
    program(
      'launchctl',
      `echo "launchctl $1$([ "$2" = -k ] && echo ' -k')" >> "$STATE/calls"
case "$1" in
  print)
    if [ -f "$STATE/stops" ]; then
      left="$(cat "$STATE/stops")"
      if [ "$left" -gt 0 ]; then echo $((left - 1)) > "$STATE/stops"; else rm "$STATE/stops" "$STATE/loaded"; fi
    fi
    [ -f "$STATE/loaded" ] || exit 113 ;;
  bootout) if [ -f "$STATE/slow" ]; then mv "$STATE/slow" "$STATE/stops"; else rm -f "$STATE/loaded"; fi; if [ -f "$STATE/pid" ]; then kill "$(cat "$STATE/pid")"; rm "$STATE/pid"; fi ;;
  bootstrap)
    left="$(cat "$STATE/refuse" 2>/dev/null || echo 0)"
    if [ "$left" -gt 0 ] || [ -f "$STATE/loaded" ]; then
      echo $((left - 1)) > "$STATE/refuse"
      printf 'Bootstrap failed: 5: Input/output error\\nTry re-running the command as root for richer errors.\\n' >&2
      exit 5
    fi
    : > "$STATE/loaded"
    log="$(sed -n 's|.*<string>\\(.*launchd-stderr.log\\)</string>.*|\\1|p' "$3")"
    if [ -f "$STATE/server" ]; then
      "$NODE" "$STATE/server" > /dev/null 2>> "$log" &
      echo $! > "$STATE/pid"
    fi ;;
esac`,
    );
  });
  afterEach(() => {
    if (fs.existsSync(stateFile('pid'))) {
      try {
        process.kill(Number(fs.readFileSync(stateFile('pid'), 'utf8')));
      } catch {
        // It has ended by itself.
      }
    }
  });

  const serverThatAnswers = () =>
    fs.writeFileSync(
      stateFile('server'),
      `require('node:http').createServer((q, s) => s.end('{"status":"ok"}')).listen(${port}, '127.0.0.1');`,
    );
  const run = (script: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync('bash', [path.join(app, 'scripts', script), ...args], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: path.join(root, 'home'), STATE: state, NODE: process.execPath },
      encoding: 'utf8',
    });
    return { status, said: `${stdout}${stderr}` };
  };

  it('runs the tests of the app only when asked', () => {
    serverThatAnswers();
    expect(run('deploy-mac.sh')).toMatchObject({ status: 0, said: expect.stringContaining('AI-Collab is running.') });
    expect(calls().filter((call) => call.startsWith('npm'))).toEqual(['npm ci', 'npm run doctor -- --redact', 'npm run build']);
    expect(run('setup.sh', '--with-tests')).toMatchObject({ status: 0, said: expect.stringContaining("No agent yet? 'npm run ais' links Ollama or another AI.") });
    expect(calls()).toContain('npm test');
    expect(run('setup.sh', '--tests')).toMatchObject({ status: 1, said: expect.stringContaining('Unknown option: --tests') });
  });

  it('starts the service again over a running one, also when macOS refuses it at first', () => {
    serverThatAnswers();
    expect(run('install-launchd.sh').status).toBe(0);
    // Whoever just started may be upgrading the database, so nothing stops it again.
    expect(calls().slice(-2)).toEqual(['launchctl bootstrap', 'launchctl kickstart']);
    fs.writeFileSync(stateFile('refuse'), '1');
    expect(run('install-launchd.sh')).toMatchObject({ status: 0, said: expect.stringContaining('AI-Collab is running.') });
    expect(plist()).toContain(`<string>${app}/dist/src/server/index.js</string>`);
    expect(plist()).toMatch(/StandardOutPath<\/key>\s*<string>\/dev\/null</);
  });

  it.each([
    ['install-launchd.sh', 'AI-Collab is running.'],
    ['uninstall-launchd.sh', 'uninstall complete'],
  ])('%s gives the old service the 30 seconds that macOS gives it to stop', (script, end) => {
    serverThatAnswers();
    run('install-launchd.sh');
    // Long enough to switch a workspace off and to write everything down.
    expect(plist()).toMatch(/ExitTimeOut<\/key>\s*<integer>30</);
    fs.writeFileSync(stateFile('slow'), '30');
    const { status, said } = run(script);
    expect(status).toBe(0);
    expect(said).toContain(end);
    expect(said).not.toContain('Trying again');
    expect(fs.existsSync(stateFile('stops'))).toBe(false);
  });

  it('asks for the lines for the phone only while one of them is empty', () => {
    serverThatAnswers();
    const step = 'Fill in the empty lines for your phone';
    expect(run('install-launchd.sh').said).toContain(step);
    fs.appendFileSync(path.join(app, '.env'), 'ALLOWED_HOSTS=example.ts.net\nAI_COLLAB_PUBLIC_URL=https://example.ts.net\n');
    expect(run('install-launchd.sh').said).not.toContain(step);
  });

  it('says what to do when macOS does not take the service', () => {
    fs.writeFileSync(stateFile('refuse'), '9');
    const { status, said } = run('install-launchd.sh');
    expect(status).toBe(1);
    expect(calls().filter((call) => call === 'launchctl bootstrap')).toHaveLength(3);
    expect(said).toMatch(/not running now[\s\S]*run this again: \.\/scripts\/install-launchd\.sh/);
    expect(said).toContain('What macOS said: Bootstrap failed: 5: Input/output error\n');
    expect(said).not.toContain('as root');
  });

  it('does not say that it runs when nothing answers', () => {
    const { status, said } = run('install-launchd.sh');
    expect(status).toBe(0);
    expect(said).toContain('has not answered yet');
    expect(said).not.toMatch(/is running|Next steps/);
  });

  it('shows why the server could not start, and nothing from an earlier time', () => {
    fs.mkdirSync(path.join(app, 'data/logs'), { recursive: true });
    fs.writeFileSync(path.join(app, 'data/logs/launchd-stderr.log'), 'AI-Collab failed to start: an old reason\n');
    fs.writeFileSync(stateFile('server'), `console.error('AI-Collab failed to start: the new reason'); process.exit(1);`);
    const { status, said } = run('install-launchd.sh');
    expect(status).toBe(0);
    expect(said).toMatch(/could not start\. It says:\nAI-Collab failed to start: the new reason/);
    expect(said).not.toMatch(/an old reason|Next steps/);
  });

  it('notices an AI-Collab that somebody started in a terminal', async () => {
    const byHand = http.createServer((_req, res) => res.end('{"status":"ok"}'));
    await new Promise<void>((resolve) => byHand.listen(port, '127.0.0.1', resolve));
    try {
      const said = await new Promise<string>((resolve) =>
        execFile(
          'bash',
          [path.join(app, 'scripts/install-launchd.sh')],
          { env: { PATH: `${bin}:${process.env.PATH}`, HOME: path.join(root, 'home'), STATE: state, NODE: process.execPath } },
          (_err, stdout, stderr) => resolve(stdout + stderr),
        ),
      );
      expect(said).toContain('already runs outside of the service');
      expect(said).not.toContain('AI-Collab is running.');
    } finally {
      byHand.close();
    }
  });

  it.each([
    ['nothing is set up', 'No serve config', `tailscale serve --bg http://127.0.0.1:PORT`],
    ['nobody is signed in', '', `tailscale serve --bg http://127.0.0.1:PORT`],
    ['it is open already', 'https://example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:PORT', 'open to your own devices already'],
    ['it is open on 8443', 'https://example.ts.net:8443 (tailnet only)\n|-- / proxy http://localhost:PORT', 'open to your own devices already'],
    ['another app has 443', 'https://example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:3000', '--https=8443 http://127.0.0.1:PORT'],
    ['another app is public', '\n# Funnel on:\n#     - https://example.ts.net\n\nhttps://example.ts.net (Funnel on)\n|-- /app proxy http://127.0.0.1:3000', '--https=8443 http://127.0.0.1:PORT'],
    ['another app has 8443', 'https://example.ts.net:8443 (Funnel on)\n|-- / proxy http://127.0.0.1:3000', `tailscale serve --bg http://127.0.0.1:PORT`],
    ['it is public itself', '# Funnel on:\n#     - https://example.ts.net\n\nhttps://example.ts.net (Funnel on)\n|-- / proxy http://127.0.0.1:PORT', 'opens it to the whole internet'],
  ])('names the right next step for Tailscale when %s', (_when, text, step) => {
    serverThatAnswers();
    fs.writeFileSync(stateFile('tailscale'), text.replaceAll('PORT', String(port)));
    expect(run('install-launchd.sh').said).toContain(step.replaceAll('PORT', String(port)));
  });

  it('waits until the server has stopped before it says so', () => {
    serverThatAnswers();
    run('install-launchd.sh');
    fs.writeFileSync(stateFile('calls'), '');
    expect(run('uninstall-launchd.sh')).toMatchObject({ status: 0, said: expect.stringContaining('uninstall complete') });
    expect(calls()).toEqual(['launchctl bootout', 'launchctl print']);
  });

  it.each([
    ['where they are at first', null],
    ['beside the folder that .env names', '~/boxes/my box/'],
    ['beside a folder in that of the app', 'boxes/one'],
    ['beside a folder elsewhere', 'ROOT/elsewhere/one'],
  ])('takes the programs of connections away with the data only when asked, %s', (_where, setting) => {
    const named = setting?.replace('ROOT', root);
    if (named) fs.appendFileSync(path.join(app, '.env'), `AI_COLLAB_SANDBOX_DIR="${named}"\n`);
    const home = path.join(root, 'home');
    const sandbox = named ? path.resolve(app, named.replace(/^~/, home)) : path.join(home, '.local/state/ai-collab/sandbox');
    const [data, programs] = [path.join(app, 'data'), programsDirFor(sandbox)];
    for (const dir of [data, sandbox, path.join(programs, 'one/state/closed'), `${programs}-of-another-app`]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(sandbox, path.join(programs, 'one/state/link'));
    fs.writeFileSync(path.join(sandbox, 'note'), 'stays');
    fs.chmodSync(path.join(programs, 'one/state/closed'), 0o000);
    const left = () => [data, programs, `${programs}-of-another-app`, path.join(sandbox, 'note')].map((file) => fs.existsSync(file));

    expect(run('uninstall-launchd.sh')).toMatchObject({ status: 0, said: expect.stringContaining(`Preserved ${data} and ${programs}`) });
    expect(left()).toEqual([true, true, true, true]);
    expect(run('uninstall-launchd.sh', '--purge-data')).toMatchObject({ status: 0, said: expect.stringContaining(`Deleted ${programs}\n`) });
    expect(left()).toEqual([false, false, true, true]);
    const again = run('uninstall-launchd.sh', '--purge-data');
    expect(again).toMatchObject({ status: 0, said: expect.stringContaining('uninstall complete') });
    expect(again.said).not.toContain('programs-');
  });

  it.each([
    ['where it is at first', null],
    ['where .env says', '~/my workspaces'],
  ])('takes the workspaces away with the data only when asked, also when one is on, %s', async (_where, setting) => {
    if (setting) fs.appendFileSync(path.join(app, '.env'), `AI_COLLAB_WORKSPACES_DIR="${setting}"\n`);
    const dir = path.join(root, 'home', setting ? 'my workspaces' : '.ai-collab-vm');
    const folder = vmFolder(dir);
    makeFolder(folder);
    fs.mkdirSync(path.join(folder.program, 'bin'), { recursive: true });
    const program = path.join(folder.program, 'bin/msb');
    // Not /bin/sleep: where all small programs are one, it does not work under another name.
    fs.symlinkSync(process.execPath, program);
    const [on, other] = [program, process.execPath].map((command) => spawn(command, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' }));
    const ended = once(on!, 'exit');
    try {
      expect(run('uninstall-launchd.sh')).toMatchObject({ status: 0, said: expect.stringContaining(`and ${dir} (pass --purge-data to delete them)`) });
      expect(fs.existsSync(dir)).toBe(true);
      expect(on!.exitCode ?? on!.signalCode).toBeNull();

      expect(run('uninstall-launchd.sh', '--purge-data')).toMatchObject({ status: 0, said: expect.stringContaining(`Deleted ${dir}\n`) });
      expect(fs.existsSync(dir)).toBe(false);
      expect(await ended).toEqual([null, 'SIGKILL']);
      expect(other!.exitCode ?? other!.signalCode).toBeNull();
    } finally {
      for (const child of [on!, other!]) child.kill('SIGKILL');
    }
  });

  it('leaves a folder alone that the app has not made, whatever .env says', () => {
    fs.appendFileSync(path.join(app, '.env'), 'AI_COLLAB_WORKSPACES_DIR=~/Documents\n');
    const letter = path.join(root, 'home/Documents/letter.txt');
    fs.mkdirSync(path.dirname(letter), { recursive: true });
    fs.writeFileSync(letter, 'dear');
    expect(run('uninstall-launchd.sh', '--purge-data').status).toBe(0);
    expect(fs.readFileSync(letter, 'utf8')).toBe('dear');
  });

  it('gives the service a path to Node.js that stays when Homebrew or fnm changes something', () => {
    const real = path.join(root, 'brew/Cellar/node/25.2.1/bin/node');
    const link = path.join(root, 'brew/bin/node');
    const versioned = path.join(root, 'fnm/node-versions/v25/bin/node');
    const shell = path.join(root, 'fnm_multishells/123/bin/node');
    for (const file of [real, link, versioned, shell]) fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const file of [real, versioned]) fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync('../Cellar/node/25.2.1/bin/node', link);
    fs.symlinkSync(versioned, shell);
    const chosen = (candidate: string) =>
      runPart('install-launchd.sh', /^is_ephemeral_node_path\(\)/, /^resolve_stable_node\(\)/, `:; }\ntry_stable_node '${candidate}' || echo none`);
    expect(chosen(link)).toBe(link);
    expect(chosen(shell)).toBe(fs.realpathSync(versioned));
    fs.rmSync(shell);
    fs.symlinkSync(real, shell);
    expect(chosen(shell)).toBe('none\n');
  });
});
