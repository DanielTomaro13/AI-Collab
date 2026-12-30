import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keysOf } from '../src/server/connections/keys.js';
import type { MacPageDeps } from '../src/server/connections/mac-page.js';
import type { PackageFacts, ProgramTarget } from '../src/server/connections/program.js';
import { programDirs } from '../src/server/connections/program-files.js';
import { ServiceError } from '../src/server/connections/types.js';
import { offers, SEARCH } from './connections-harness.js';
import { openMac, send, type VisitedMac } from './mac-page-visitor.js';
import { startStandInService } from './stand-in-service.js';

let mac: VisitedMac;
let home: string;
let installed: ProgramTarget[];
let facts: PackageFacts;
/** What happens when the program is started. */
let start: () => Promise<void>;
let install: (id: string) => Promise<void>;

const steps: MacPageDeps['programs'] = {
  resolvePackage: async (name, version) => {
    if (name === 'nowhere') throw new ServiceError('refused', '“nowhere” is not on npm.');
    return { ...facts, name, version: version === 'latest' ? facts.version : version! };
  },
  installProgram: async (id, target) => {
    await install(id);
    installed.push(target);
    return { bytes: 1 };
  },
  openProgram: async () => {
    await start();
    return { listTools: async () => offers(SEARCH), call: async () => ({ text: '', isError: false }), close: async () => {} };
  },
};

beforeEach(async () => {
  installed = [];
  start = async () => {};
  install = async () => {};
  facts = { name: '', version: '1.4.2', isNewest: true, bytes: 30_200_000, publisher: 'example', publishedAt: Date.UTC(2026, 4, 3), entry: 'node_modules/.bin/files' };
  home = '';
  mac = await openMac({ programs: steps, home: '/nowhere' });
  home = path.join(mac.dir, 'home');
  fs.mkdirSync(path.join(home, 'Documents/House'), { recursive: true });
});
afterEach(() => mac.close());

const at = () => mac.visitor;
const only = () => mac.store.list()[0]!;
const form = () => at().open(`${mac.page.url}new/program`);
const fieldOf = (name: string) => at().document.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

describe('a program on this Mac', () => {
  it('is shown before anything is installed, and then goes the way of every connection', async () => {
    await at().press('Connect a service');
    await at().press('A program on this Mac');
    await at().press('Look at it first', { package: '@example/files', folder: path.join(home, 'Documents/House') });
    expect(at().title).toBe('This starts a program on your Mac');
    expect(at().text).toContain('@example/files 1.4.2, from npm, 30 MB. Published by example on');
    expect(at().text).toContain(`It can read: ${path.join(home, 'Documents/House')}. It can't see your other files or AI-Collab's data.`);
    expect(at().text).toContain("It can't reach the internet.");
    expect([installed, mac.store.list()]).toEqual([[], []]);

    await at().press('Install and start');
    expect(at().title).toBe('Files has 1 tool');
    expect(installed).toEqual([{
      package: '@example/files', version: '1.4.2', entry: 'node_modules/.bin/files', args: [path.join(home, 'Documents/House')],
      folder: path.join(home, 'Documents/House'), internet: false, variables: [],
    }]);
    expect(only()).toMatchObject({ kind: 'program', isOn: false, target: installed[0] });
  });

  it('gets its keys through the file with the keys, and no page shows them again', async () => {
    await form();
    await at().press('Look at it first', { package: 'tool', variable1: 'TOOL_API_KEY', value1: 'open-sesame-1', internet: true });
    expect(at().text).toContain('It can reach the internet, and the app cannot limit where to.');
    expect(at().text).toContain('It gets: TOOL_API_KEY.');
    const answer = await send(at().at);
    expect(answer.body).not.toContain('open-sesame-1');
    await at().press('Install and start');
    expect(keysOf(mac.config.dataDir).read(only().id)).toEqual({ variables: { TOOL_API_KEY: 'open-sesame-1' } });
    expect(only().target).toMatchObject({ variables: ['TOOL_API_KEY'] });
    await at().open(`${mac.page.url}c/${only().id}/key`);
    await at().press('Save', { 'variable.TOOL_API_KEY': 'open-sesame-2' });
    expect(keysOf(mac.config.dataDir).read(only().id)).toEqual({ variables: { TOOL_API_KEY: 'open-sesame-2' } });
  });

  it('may be given as the line of its help page', async () => {
    await form();
    await at().press('Look at it first', { package: `npx -y @example/files@1.0.0 --fast "${path.join(home, 'Documents')}"` });
    expect(at().text).toContain('@example/files 1.0.0');
    await at().press('Install and start');
    expect(installed[0]).toMatchObject({ version: '1.0.0', args: ['--fast', path.join(home, 'Documents')], folder: path.join(home, 'Documents') });
  });

  it('says what is wrong, and keeps what was typed without the keys', async () => {
    const said = async (typed: Record<string, string | boolean>) => {
      await form();
      await at().press('Look at it first', { package: 'tool', ...typed });
      return at().note;
    };
    expect(await said({ package: 'nowhere', variable1: 'KEY', value1: 'open-sesame-1' })).toBe('“nowhere” is not on npm.');
    expect([fieldOf('package').value, fieldOf('variable1').value, fieldOf('value1').value]).toEqual(['nowhere', 'KEY', '']);
    expect(await said({ package: 'docker run -i example/thing' })).toContain('It runs in Docker.');
    expect(await said({ folder: path.join(home, 'gone') })).toContain('There is no folder');
    expect(await said({ folder: mac.config.dataDir })).toContain("AI-Collab's own data");
    expect(await said({ args: `--api-key=${['kq7Zt3Rw9', 'Xb2Lm5Nc8', 'Vd1Fg4Hj6'].join('')}` })).toBe('“--api-key” looks like a key. Enter it under “It needs a key”, so that it stays in a file of its own.');
    expect(await said({ variable1: 'KEY' })).toBe('Enter the key for “KEY” too.');
    expect(await said({ variable1: 'PATH', value1: 'x' })).toBe('A key cannot be called “PATH”.');
    expect([installed, mac.store.list()]).toEqual([[], []]);
  });

  it('takes a folder as the Finder and the Terminal write it', async () => {
    const folder = path.join(home, 'My House');
    fs.mkdirSync(folder);
    fs.symlinkSync(folder, path.join(home, 'link'));
    for (const typed of [folder, `"${folder}"`, `'${folder}'`, folder.replaceAll(' ', '\\ '), path.join(home, 'link')]) {
      await form();
      await at().press('Look at it first', { package: 'tool', folder: typed });
      expect(at().text).toContain(`It can read: ${folder}.`);
    }
  });

  it('warns of what its publisher says about this version', async () => {
    facts = { ...facts, warning: 'Use the other one.', isNewest: false };
    await form();
    await at().press('Look at it first', { package: 'tool' });
    expect(at().text).toContain('Its publisher says: “Use the other one.”');
    expect(at().text).toContain('There is a newer version than this one.');
  });

  it('that does not start leaves nothing behind, and the reason stands above the form', async () => {
    start = () => Promise.reject(new ServiceError('away', '“tool” ended at once.'));
    install = async (id) => {
      const code = path.join(programDirs(mac.config, id).code, 'node_modules');
      fs.mkdirSync(code, { recursive: true });
      fs.writeFileSync(path.join(code, '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/x': { hasInstallScript: true } } }));
    };
    await form();
    await at().press('Look at it first', { package: 'tool' });
    await at().press('Install and start');
    expect(at().title).toBe('A program on this Mac');
    expect(at().note).toBe('“tool” ended at once. It wants to run a step of its own while it is installed. AI-Collab never allows that, so this may be the reason.');
    expect(fieldOf('package').value).toBe('tool');
    expect(mac.store.list()).toEqual([]);
  });

  it('can be stopped while it is being installed', async () => {
    let stopped = false;
    install = () => new Promise((_, reject) => {
      const look = setInterval(() => {
        if (!stopped) return;
        clearInterval(look);
        reject(new ServiceError('away', 'The installation was stopped.'));
      }, 20);
    });
    await form();
    await at().press('Look at it first', { package: 'tool' });
    const { origin } = new URL(mac.page.url);
    const { headers } = await send(at().at, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' } });
    expect(headers.location).toContain('/wait/');
    const { body } = await send(origin + headers.location!);
    expect(body).toContain('Installing Tool…');
    expect(body).toContain('<meta http-equiv="refresh" content="2">');
    await send(`${origin}${headers.location!}/stop`, { method: 'POST', headers: { origin } });
    stopped = true;
    await at().open(origin + headers.location!);
    expect(at().note).toBe('It was stopped.');
    expect(mac.store.list()).toEqual([]);
  });
});

it('stops at once while npm is being asked, also when npm does not answer', async () => {
  await mac.close();
  mac = await openMac({ programs: { ...steps, resolvePackage: () => new Promise(() => {}) }, home: '/nowhere' });
  const headers = { origin: new URL(mac.page.url).origin, 'content-type': 'application/x-www-form-urlencoded' };
  const { headers: { location } } = await send(`${mac.page.url}new/program`, { method: 'POST', headers, body: 'package=tool' });
  await send(`${headers.origin}${location}/stop`, { method: 'POST', headers });
  const { body } = await send(headers.origin + location!);
  expect(body).toContain('It was stopped.');
  expect(body).toContain('value="tool"');
});

describe('what was found on this Mac', () => {
  /** The page with the settings of another app in the home folder. */
  async function openWith(entries: object): Promise<void> {
    await mac.close();
    mac = await openMac({ programs: steps, home: '/nowhere' });
    home = path.join(mac.dir, 'home');
    await mac.page.close();
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cursor/mcp.json'), JSON.stringify({ mcpServers: entries }));
    const { openMacPage } = await import('../src/server/connections/mac-page.js');
    mac.page = await openMacPage({ config: mac.config, db: mac.db, port: 0, home, programs: steps });
    await at().open(mac.page.url);
    await at().press('Found on this Mac');
  }

  it('is listed with the reason where something cannot come over', async () => {
    await openWith({ thing: { command: 'docker' }, tasks: { url: 'https://tasks.example.com/mcp', headers: { Authorization: 'Bearer open-sesame-1' } } });
    expect(at().text).toContain('thing Not possible: It runs in Docker.');
    expect(at().text).toContain('tasks tasks.example.com');
    expect(at().text).toContain('Sign in once more, so that AI-Collab has its own key.');
    expect(at().text).not.toContain('open-sesame-1');
    expect(at().document.querySelectorAll('main form')).toHaveLength(1);
  });

  it('fills in the form for a program', async () => {
    await openWith({ house: { command: 'npx', args: ['-y', '@example/files@2.0.0', '--fast'], env: { FILES_KEY: 'open-sesame-1' } } });
    await at().press('Bring over');
    expect(at().title).toBe('A program on this Mac');
    expect(at().note).toBe('Enter its keys once more, so that AI-Collab has its own.');
    expect([fieldOf('package').value, fieldOf('args').value, fieldOf('variable1').value, fieldOf('name').value]).toEqual(['@example/files@2.0.0', '--fast', 'FILES_KEY', 'house']);
    await at().press('Look at it first', { value1: 'open-sesame-2' });
    await at().press('Install and start');
    expect(only()).toMatchObject({ name: 'house', target: { package: '@example/files', version: '2.0.0', args: ['--fast'], variables: ['FILES_KEY'] } });
  });

  it('asks to look at an address in the home network, and then connects it', async () => {
    const service = await startStandInService();
    try {
      await openWith({ notes: { url: service.url } });
      await at().press('Bring over');
      expect(at().title).toBe('Another address');
      expect([fieldOf('address').value, fieldOf('home').checked]).toEqual([service.url, true]);
      await at().press('Connect');
      expect(at().title).toBe('notes has 3 tools');
      await at().open(`${mac.page.url}found`);
      expect(at().text).not.toContain('notes Connected');
      await at().open(`${mac.page.url}c/${only().id}/agents`);
      await at().press('All four');
      await at().open(`${mac.page.url}found`);
      expect(at().text).toContain('notes Connected');
    } finally {
      await service.close();
    }
  });
});
