import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { foundOn, readCodexTables, readCommand, readEntry, splitWords } from '../src/server/connections/found-here.js';

let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-found-')));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function put(file: string, text: string | object): void {
  const place = path.join(home, file);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  fs.writeFileSync(place, typeof text === 'string' ? text : JSON.stringify(text));
}
const KEY = ['kq7Zt3Rw9', 'Xb2Lm5Nc8', 'Vd1Fg4Hj6'].join('');

describe('what other apps on this Mac use', () => {
  it('is found in each of them, with addresses and programs', () => {
    put('Library/Application Support/Claude/claude_desktop_config.json', { mcpServers: { files: { command: 'npx', args: ['-y', '@example/files', home] } } });
    put('.claude.json', {
      numStartups: 7,
      mcpServers: { notes: { type: 'http', url: 'https://notes.example.com/mcp', headers: { Authorization: `Bearer ${KEY}` } } },
      projects: { '/a': { mcpServers: { notes: { type: 'http', url: 'https://notes.example.com/mcp', headers: { Authorization: `Bearer ${KEY}` } } } }, '/b': { mcpServers: { tasks: { url: 'https://tasks.example.com/mcp' } } }, '/c': {} },
    });
    put('.codex/config.toml', `model = "x" # a remark
[mcp_servers.docs]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_KEY"
[mcp_servers."with space"]
command = "npx"
args = [
  "-y", # yes
  "@example/two@1.2.3",
  '--mode=#1',
]
[mcp_servers."with space".env]
TWO_KEY = "${KEY}"
[other]
url = "https://elsewhere.example.com"
`);
    put('.cursor/mcp.json', { mcpServers: { local: { url: 'http://localhost:3000/mcp' } } });

    const apps = foundOn(home);
    expect(apps.map(({ app, found }) => [app, found.map(({ name }) => name)])).toEqual([
      ['Claude', ['files']],
      ['Claude Code', ['notes', 'tasks']],
      ['Codex', ['docs', 'with space']],
      ['Cursor', ['local']],
    ]);
    const what = apps.flatMap(({ found }) => found.map((one) => one.what));
    expect(what[0]).toEqual({ kind: 'program', package: '@example/files', version: 'latest', args: [], folder: home, tellFolder: true, variables: [] });
    expect(what[1]).toEqual({ kind: 'web', url: 'https://notes.example.com/mcp', holdsKey: false });
    expect(what[4]).toEqual({ kind: 'program', package: '@example/two', version: '1.2.3', args: ['--mode=#1'], tellFolder: true, variables: ['TWO_KEY'] });
    expect(JSON.stringify(apps)).not.toContain(KEY);
  });

  it('has names in which nothing is hidden', () => {
    put('.cursor/mcp.json', { mcpServers: { 'no\u202Etes': { url: 'https://a.example.com/mcp' }, '\u200B': { url: 'https://b.example.com/mcp' }, ['x'.repeat(200)]: { url: 'https://c.example.com/mcp' } } });
    expect(foundOn(home)[0]!.found.map(({ name }) => name)).toEqual(['notes', 'Without a name', `${'x'.repeat(59)}…`]);
  });

  it('is nothing where an app is not there, and a sentence where its file is broken', () => {
    expect(foundOn(home)).toEqual([]);
    put('.cursor/mcp.json', '{ "mcpServers": ');
    put('.claude.json', { projects: {} });
    expect(foundOn(home)).toEqual([{ app: 'Cursor', found: [], problem: 'The settings of Cursor cannot be read.' }]);
  });

  it('leaves the files as they are', () => {
    put('.cursor/mcp.json', { mcpServers: { a: { url: 'https://a.example.com/mcp' } } });
    const place = path.join(home, '.cursor/mcp.json');
    const before = [fs.readFileSync(place, 'utf8'), fs.statSync(place).mtimeMs];
    foundOn(home);
    expect([fs.readFileSync(place, 'utf8'), fs.statSync(place).mtimeMs]).toEqual(before);
  });
});

describe('one entry', () => {
  const why = (entry: object) => {
    const what = readEntry(entry);
    return what.kind === 'no' ? what.why : what.kind;
  };

  it('that cannot be brought over says why', () => {
    expect(why({ command: 'docker', args: ['run', 'x'] })).toContain('Docker');
    expect(why({ command: '/opt/homebrew/bin/uvx', args: ['x'] })).toContain('Python');
    expect(why({ command: 'node', args: ['/x/server.js'] })).toContain('a file of its own');
    expect(why({ command: './run.sh' })).toContain('a file of its own');
    expect(why({ command: 'some-tool' })).toContain('It starts “some-tool”');
    expect(why({ command: 'npx', args: ['-y', 'github:someone/thing'] })).toContain('does not come from npm');
    expect(why({ url: 'https://${HOST}/mcp' })).toContain('put together by the other app');
    expect(why({})).toContain('neither an address nor a program');
    expect(why({ type: 'http', url: '' })).toContain('neither an address nor a program');
    expect(why({ command: '${EXTENSION}/start' })).toContain('only the other app can start');
  });

  it('that only passes on to an address is that address', () => {
    expect(readEntry({ command: 'npx', args: ['-y', 'mcp-remote', 'https://notes.example.com/sse'] })).toEqual({ kind: 'web', url: 'https://notes.example.com/sse', holdsKey: false });
  });

  it('never gives a key away', () => {
    expect(readEntry({ url: `https://notes.example.com/${KEY}/mcp` })).toEqual({ kind: 'web', url: 'https://notes.example.com', holdsKey: true });
    const program = readEntry({ command: 'npx', args: ['-y', 'tool', '--api-key', KEY], env: { TOKEN: KEY } });
    expect(program).toMatchObject({ kind: 'program', args: [], variables: ['TOKEN'], remark: expect.stringContaining('holds a key') });
    expect(JSON.stringify(program)).not.toContain(KEY);
  });

  it('leaves out what the app sets itself', () => {
    expect(readEntry({ command: 'npx', args: ['tool'], env: { PATH: '/x/bin', HOME: '/x', TOOL_KEY: 'x' } })).toMatchObject({ variables: ['TOOL_KEY'] });
  });

  it('leaves out what the other app fills in', () => {
    expect(readCommand('npx', ['a', '--home', '${HOME}'])).toMatchObject({ args: [], remark: expect.stringContaining('put together by the other app') });
  });

  it('knows the ways to start a package', () => {
    const started = (command: string, ...args: string[]) => {
      const what = readCommand(command, args);
      return what.kind === 'program' ? [`${what.package} ${what.version}`, ...what.args] : what;
    };
    expect(started('npx', '-y', 'a@^2', 'b')).toEqual(['a latest', 'b']);
    expect(started('npx', '--yes', '--package=@x/a@1.0.0', 'a-start', 'b')).toEqual(['@x/a 1.0.0', 'b']);
    expect(started('npx', '-p', '@x/a', 'a-start')).toEqual(['@x/a latest']);
    expect(started('npm', 'exec', '--', 'a', '-v')).toEqual(['a latest', '-v']);
    expect(started('pnpm', 'dlx', 'a@next')).toEqual(['a next']);
    expect(started('/usr/local/bin/bunx', 'a')).toEqual(['a latest']);
  });

  it('takes a folder whose name looks like random text, and no key', () => {
    const folder = path.join(home, '609dj45d7gl546wl1mn7dsbh0000gn');
    fs.mkdirSync(folder);
    expect(readCommand('npx', ['a', folder])).toMatchObject({ args: [], folder, tellFolder: true });
    expect(readCommand('npx', ['a', folder])).not.toHaveProperty('remark');
    expect(readCommand('npx', ['a', '--with', '609dj45d7gl546wl1mn7dsbh0000gn'])).toMatchObject({ args: [], remark: expect.stringContaining('holds a key') });
  });

  it('keeps the folder where the program wants it', () => {
    expect(readCommand('npx', ['a', '--root', home, '--fast'])).toMatchObject({ folder: home, tellFolder: false, args: ['--root', home, '--fast'] });
    expect(readCommand('npx', ['a', home, path.dirname(home)])).toMatchObject({ folder: home, args: [home], remark: expect.stringContaining('several folders') });
  });
});

it('takes the words of a line apart as a shell does', () => {
  expect(splitWords(`npx -y  @x/a "My Folder/b" 'it''s' c\\ d --e="f g"`)).toEqual(['npx', '-y', '@x/a', 'My Folder/b', 'its', 'c d', '--e=f g']);
  expect(splitWords('  ')).toEqual([]);
});

it('reads only the tables of services', () => {
  expect(readCodexTables('[mcp_servers]\n[[x]]\na = 1\n[mcp_servers.a]\nenabled = true\nenv = { "A_KEY" = "x, y", B = \'z\' }')).toEqual({ a: { enabled: 'true', env: { A_KEY: '', B: '' } } });
});
