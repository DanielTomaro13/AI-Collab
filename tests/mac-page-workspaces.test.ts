import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Repository } from '../src/server/db/repo.js';
import type { AiHere } from '../src/server/machines/ais-here.js';
import { PlaceTrouble } from '../src/server/machines/places/types.js';
import type { VmPlace, VmTestOptions } from '../src/server/machines/places/vm.js';
import { lowerSetup, readSetup, writeSetup } from '../src/server/machines/setup.js';
import { MachineStore } from '../src/server/machines/store.js';
import type { NetworkNow } from '../src/server/machines/wall-check.js';
import { isClosedOff, type WallCheck } from '../src/shared/machines.js';
import { SIZE } from './machines-made-up.js';
import { openMac, send, type Visitor, type VisitedMac } from './mac-page-visitor.js';
import { ARCHIVE, COMPUTER, NETWORK, npm, vmHere, type VmHere } from './vm-harness.js';

const AIS: AiHere[] = [{ id: 'antigravity', can: 'yes' }, { id: 'claude', can: 'yes' }, { id: 'grok', can: 'yes' }];
const HOME: NetworkNow = { ...NETWORK, own: ['127.0.0.1'] };
const MONTH = 31 * 24 * 60 * 60_000;

let mac: VisitedMac | undefined;
let vm: VmHere;
let network: NetworkNow;

interface With {
  ais?: AiHere[];
  tests?: VmTestOptions;
  place?: (place: VmPlace) => VmPlace;
  answer?: Parameters<typeof npm>[0];
  isAppRunning?: boolean;
  macMemoryMb?: number;
}
/** The page with the real driver, and the stand-in for its program. */
async function open({ ais = AIS, tests, place = (one) => one, answer, isAppRunning = true, macMemoryMb = 16_384 }: With = {}): Promise<Visitor> {
  await npm(answer);
  network = HOME;
  vm = vmHere({ networkNow: async () => network, waitMs: 300, ...tests });
  mac = await openMac({
    workspacesDir: vm.dir,
    workspaces: { place: place(vm.place), look: async () => ais, isAppRunning: async () => isAppRunning, isBuilt: () => true, macMemoryMb },
  });
  return mac.visitor.press('Workspaces');
}
/** The wall is closed as soon as there is a program that could try it. */
const closedWall = (): void => vm.goesWrong({ wall: 'closed' });
async function openMade(o: With = {}): Promise<Visitor> {
  const v = await open(o);
  await vm.place.prepare();
  closedWall();
  await v.open(`${mac!.page.url}workspaces`);
  return v.press('Make it for Antigravity, Claude and Grok');
}
/** The same without the way there, which takes a few seconds. */
async function openSetUp(o: With = {}): Promise<Visitor> {
  await open(o);
  await vm.place.prepare();
  closedWall();
  const wall: WallCheck = { at: Date.now(), checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }] };
  writeSetup(mac!.db, mac!.config, { place: 'vm', agents: AIS.map(({ id }) => id), size: SIZE, wall }, Date.now());
  return page();
}
const setup = () => readSetup(mac!.db, mac!.config);
const store = () => new MachineStore(mac!.db);
const page = (at = ''): Promise<Visitor> => mac!.visitor.open(`${mac!.page.url}workspaces${at}`);
/** A conversation that has used one. */
async function used(title: string, usedAt = Date.now()): Promise<{ id: string; threadId: string; ref: string }> {
  const { id: threadId } = new Repository(mac!.db).createThread({ title });
  store().switchThread(threadId, { isOn: true, knowsYou: false });
  const { id } = store().claim(threadId, setup()!.tag, usedAt);
  const ref = await vm.place.make({ id, size: SIZE });
  store().made(id, ref, SIZE, usedAt);
  return { id, threadId, ref };
}
const marks = (v: Visitor, kind: string): string[] => [...v.document.querySelectorAll(`.marks .${kind}`)].map((li) => li.textContent!.trim());

afterEach(async () => {
  await mac?.close();
  mac = undefined;
});

describe('from “Workspaces” to the first one', () => {
  it('takes one tap for the AIs that are set up, and names them', async () => {
    const v = await open();
    expect(v.title).toBe('A computer of their own for your AIs');
    expect(v.text).toContain('It is inside this Mac and closed off from it.');
    expect(v.text).toMatch(/Loads once About 4[67]0 MB\. Unpacked it takes 1\.3 GB\./);
    expect(v.text).toContain('Each conversation that uses one gets its own, with up to 20 GB. All of them together take at most 40 GB.');
    expect(v.text).toContain('It costs nothing.');
    expect(v.text).toContain('They have the internet there, so what you give them can also leave from there.');
    expect(v.text).not.toMatch(/\bsafe\b|soon|ChatGPT/i);
    // To look at it has made nothing.
    expect(fs.existsSync(vm.dir)).toBe(false);

    fs.mkdirSync(path.join(vm.dir, 'm'), { recursive: true, mode: 0o700 });
    fs.rmSync(vm.dir, { recursive: true });
    await v.press('Make it for Antigravity, Claude and Grok');
    // Here nothing is closed off, so nobody may use it.
    expect(v.title).toBe('Workspaces stay closed');
    expect(setup()).toMatchObject({ place: 'vm', isOn: true, agents: ['antigravity', 'claude', 'grok'], size: { diskGb: 20 } });
    expect(isClosedOff(setup()!.wall)).toBe(false);

    closedWall();
    await v.press('Check again');
    expect(v.title).toBe('Workspaces are closed off');
    expect(marks(v, 'good')).toEqual(expect.arrayContaining(['Reaches the internet', 'Nothing of yours is in it']));
    expect(marks(v, 'bad')).toEqual([]);
    expect(v.text).toContain('It is no proof that there is no other.');
  });

  it('says at the end who may use one and where it is switched on', async () => {
    const v = await openMade();
    expect(v.title).toBe('Your workspaces are ready');
    expect(v.text).toContain('Antigravity, Claude and Grok may use one now.');
    expect(v.text).toContain('In the app, tap Chat only in the message box and switch on Workspace.');
    expect(v.text).not.toContain('second lock');
    await v.press('Done');
    expect(v.title).toBe('Workspaces');
    expect(v.text).toContain('Switched on');
    expect(v.text).toContain('No conversation has one yet.');
  });

  it('says what to do when the app does not run', async () => {
    expect((await openMade({ isAppRunning: false })).text).toContain('AI-Collab is not running. Close this page, and then type “npm start”');
  });

  it('makes it only for those who were ticked, as big as was chosen', async () => {
    const v = await open({ ais: [AIS[0]!, AIS[1]!, { id: 'grok', can: 'too_old' }], macMemoryMb: 8_192 });
    expect(v.text).toMatch(/Grok has to be updated first\. A workspace needs Grok [\d.]+ or newer\. In the Terminal: grok update/);
    expect(v.link('Choose who, and how big')).toBeTruthy();
    await v.press('Choose who');
    const boxes = [...v.document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map(({ name, checked, disabled }) => [name, checked, disabled])).toEqual([['agent.antigravity', false, false], ['agent.claude', false, false], ['agent.grok', false, true]]);
    // Never more than half of the memory of this Mac.
    expect([...v.document.querySelectorAll('#memory option')].map((one) => one.textContent)).not.toContain('6 GB');
    await v.press('Make it');
    expect(v.note).toBe('Choose at least one AI.');
    expect(setup()).toBeNull();
    // A form of somebody else cannot name one that is too old, and no size that is not there.
    const form = (body: string) => send(`${mac!.page.url}workspaces/make`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(mac!.page.url).origin }, body,
    });
    await form('chosen=yes&agent.grok=yes&disk=5&memory=2048');
    await form('chosen=yes&agent.claude=yes&disk=5&memory=64000');
    expect(setup()).toBeNull();
    await v.press('Make it', { 'agent.claude': true, disk: '5', memory: '2048' });
    expect(setup()).toMatchObject({ agents: ['claude'], size: { diskGb: 5, memoryMb: 2_048 } });
  });

  it('offers nothing where nobody could use it, and says why', async () => {
    const none = await open({ ais: [] });
    expect(none.text).toContain('None of the AIs that can use one is set up on this Mac yet.');
    // The Mac could, but nothing is ready.
    expect(none.text).toMatch(/On this Mac This Mac can do it/);
    expect(none.text).not.toContain('Make it for');
    await mac!.close();
    const old = await open({ ais: [{ id: 'claude', can: 'too_old' }] });
    expect(old.text).toContain('Claude has to be updated first. A workspace needs Claude 2.1.274 or newer. In the Terminal: claude update');
    expect(old.text).not.toContain('Make it for');
  });

  it('offers nothing on a computer that cannot do it', async () => {
    const full = await open({ tests: { freeBytes: () => 3 * 1024 ** 3 } });
    expect(full.text).toContain('Not possible now It needs 10 GB of free space. There are 3.');
    expect(full.text).not.toContain('Make it for');
    expect(full.text).toContain('Check again');
    await mac!.close();
    const intel = await open({ tests: { computer: { ...COMPUTER, platform: 'darwin', chip: 'x64', macos: '15.0' } } });
    expect(intel.text).toContain('Not possible This Mac has an Intel chip, and that cannot do it.');
    expect(intel.text).not.toContain('Check again');
  });
});

describe('while it is made', () => {
  /** npm that gives half of the program and waits. */
  const slow = () => {
    let goOn = (): void => {};
    const isAsked = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    return { isAsked, answer: ((_request, response) => (response.write(ARCHIVE.subarray(0, 100)), goOn())) as NonNullable<With['answer']> };
  };
  /** What is on the page now, without following it. */
  const look = async (address: string): Promise<string> => (await send(address)).body;
  const pressMake = async (): Promise<string> => {
    const { url } = mac!.page;
    const { headers } = await send(`${url}workspaces/make`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(url).origin }, body: 'agent.claude=yes',
    });
    return new URL(headers.location!, url).href;
  };

  it('fills a list, joins whoever presses twice, and leaves nothing after a stop', async () => {
    const npmNow = slow();
    await open({ answer: npmNow.answer });
    const at = await pressMake();
    await npmNow.isAsked;
    const body = await look(at);
    expect(body).toContain('Making your workspace');
    expect(body).toMatch(/aria-current="step"[^]*Getting the program that runs it/);
    for (const later of ['Getting Linux for it', 'Starting it for the first time', 'Checking that it is closed off']) expect(body).toContain(later);
    expect(body).toContain('Stop also removes what was loaded.');
    expect(body).toMatch(/http-equiv="refresh"/);
    expect(await pressMake()).toBe(at);
    expect((await send(`${mac!.page.url}workspaces`)).headers.location).toBe(new URL(at).pathname);

    await send(`${at}/stop`, { method: 'POST', headers: { origin: new URL(at).origin } });
    const v = await mac!.visitor.open(at);
    expect(v.title).toBe('A computer of their own for your AIs');
    expect(v.note).toBe('It was stopped.');
    expect(setup()).toBeNull();
    expect(fs.existsSync(vm.dir)).toBe(false);
  });

  it('says that it stops, as long as something is still taken away', async () => {
    let tidied = (): void => {};
    const isTidy = new Promise<void>((resolve) => {
      tidied = resolve;
    });
    await open({
      place: (place) => ({
        ...place,
        prepare: (_say, signal) => new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => void isTidy.then(() => reject(signal!.reason as Error)));
        }),
      }),
    });
    const at = await pressMake();
    await send(`${at}/stop`, { method: 'POST', headers: { origin: new URL(at).origin } });
    const body = await look(at);
    expect(body).toContain('Stopping…');
    expect(body).not.toMatch(/Getting the program|>Stop</);
    tidied();
    expect((await mac!.visitor.open(at)).note).toBe('It was stopped.');
  });

  it('leaves nothing either when the page is closed in the middle', async () => {
    const npmNow = slow();
    await open({ answer: npmNow.answer });
    await pressMake();
    await npmNow.isAsked;
    await mac!.page.close();
    expect(fs.existsSync(vm.dir)).toBe(false);
  });

  it('says what went wrong in words that one can use, and nothing of the program', async () => {
    const v = await open({ answer: (_request, response) => (response.statusCode = 503, response.end('secret words')) });
    await v.press('Make it for');
    expect(v.title).toBe('A computer of their own for your AIs');
    expect(v.note).toMatch(/load/i);
    expect(v.text).not.toContain('secret words');
    expect(setup()).toBeNull();
  });
});

describe('whether it is closed off', () => {
  it('offers to go on only with a VPN or a router, and only for that one', async () => {
    const v = await openMade();
    network = { ...HOME, vpn: 'work' };
    await page('/wall');
    await v.press('Check again');
    expect(v.title).toBe('Workspaces stay closed');
    expect(v.text).toContain('VPN');
    await v.press('Go on anyway');
    expect(v.title).toBe('Your workspaces are ready');
    expect(setup()!.wall!.yesTo).toEqual(['work']);
    // Another one is another question.
    network = { ...HOME, vpn: 'cafe' };
    await page('/wall');
    await v.press('Check again');
    expect(v.title).toBe('Workspaces stay closed');
    // And the yes can be taken back.
    network = { ...HOME, vpn: 'work' };
    await v.press('Check again');
    expect(v.title).toBe('Workspaces are closed off');
    expect(marks(v, 'look').join()).toContain('You said to go on with it.');
    await v.press('Do not go on with it any more');
    expect(v.title).toBe('Workspaces stay closed');
    expect(isClosedOff(setup()!.wall)).toBe(false);
  });

  it('never offers it when this Mac or the home network is open', async () => {
    const v = await openSetUp();
    vm.goesWrong({});
    await page('/wall');
    await v.press('Check again');
    expect(v.title).toBe('Workspaces stay closed');
    expect(marks(v, 'bad').length).toBeGreaterThan(0);
    expect(v.text).not.toContain('Go on anyway');
    expect(v.text).toContain('Nothing was given to an AI.');
    // Nor does a form of somebody else do it.
    await send(`${mac!.page.url}workspaces/wall/yes`, { method: 'POST', headers: { origin: new URL(mac!.page.url).origin } });
    expect(isClosedOff(setup()!.wall)).toBe(false);
    await page();
    expect(v.text).toContain('Stays closed');
    // Why is said once, and behind the row is what was tried.
    expect(v.text.split('so it stays closed.')).toHaveLength(2);
    expect(v.text).toContain('Closed off What was tried');
    // From there it is one tap as well.
    closedWall();
    await v.press('Check again');
    expect(v.title).toBe('Workspaces are closed off');
  });

  it('stays closed when nobody could look', async () => {
    const v = await openSetUp();
    vm.goesWrong({ create: { refuse: true } });
    await page('/wall');
    await v.press('Check again');
    expect(v.note).toBe('Nobody could check whether the workspace is closed off, so it stays closed. Try again.');
    expect(v.title).toBe('Workspaces stay closed');
    expect(isClosedOff(setup()!.wall)).toBe(false);
  });

  it('shows the second lock only as it is', async () => {
    const lock = { now: 'on' as 'on' | 'missing' };
    const v = await openMade({ place: (place) => ({ ...place, prepared: () => ({ ...place.prepared()!, secondLock: lock.now }) }) });
    expect(marks(v, 'good')).toContain('A second lock is around it');
    lock.now = 'missing';
    await page('/wall');
    expect(marks(v, 'good').join()).not.toContain('second lock');
    expect(marks(v, 'none').join()).toContain('There is no second lock around it');
  });
});

describe('what is set up', () => {
  it('changes who may use one, and does not undo what was taken away on the phone meanwhile', async () => {
    const v = await openSetUp();
    await page('/who');
    lowerSetup(mac!.db, { withoutAgents: ['grok'] });
    await v.press('Save', { 'agent.antigravity': false });
    expect(v.note).toContain('nothing was saved');
    expect(setup()!.agents).toEqual(['antigravity', 'claude']);
    expect(v.document.querySelector<HTMLInputElement>('input[name="agent.grok"]')!.checked).toBe(false);
    await v.press('Save', { 'agent.antigravity': false });
    expect(v.note).toBe('Saved.');
    expect(setup()!.agents).toEqual(['claude']);
  });

  it('keeps one that cannot answer now until the owner takes it out', async () => {
    const v = await openSetUp();
    writeSetup(mac!.db, mac!.config, { ...setup()!, agents: ['claude', 'codex'] }, 1);
    await page('/who');
    expect(v.text).toContain('It is not set up on this Mac now.');
    await v.press('Save');
    expect(setup()!.agents).toEqual(['claude', 'codex']);
  });

  it('changes how big new ones are', async () => {
    const v = await openSetUp();
    await page('/size');
    await v.press('Save', { disk: '10', memory: '3072' });
    expect(setup()!.size).toMatchObject({ diskGb: 10, memoryMb: 3_072 });
    expect(v.text).toContain('Up to 10 GB of disk each, and 3 GB of memory while one works');
  });

  it('switches all off, also the one that is on, and on again', async () => {
    const v = await openSetUp();
    const { ref } = await used('Price list');
    await vm.place.wake(ref);
    await page();
    expect(v.text).toMatch(/Price list Switched on now/);
    await v.press('Switch all off');
    expect(v.note).toBe('All workspaces are off, and no AI can use one.');
    expect(setup()!.isOn).toBe(false);
    expect(await vm.place.list()).toEqual([{ ref, isOn: false }]);
    await v.press('Switch on');
    expect(setup()).toMatchObject({ isOn: true, agents: ['antigravity', 'claude', 'grok'] });
  }, 20_000);

  it('switches one off, and deletes one with everything in it', async () => {
    const v = await openSetUp();
    const old = await used('Old plans', Date.now() - MONTH);
    const kept = await used('Price list');
    await vm.place.wake(old.ref);
    await page();
    expect(v.text).toMatch(/Old plans [^]*You have not needed it for a month/);
    await v.press('Old plans');
    await v.press('Switch it off');
    expect(store().switchOf(old.threadId)!.isOn).toBe(false);
    expect((await vm.place.list()).every(({ isOn }) => !isOn)).toBe(true);
    await v.press('Delete it');
    expect(v.note).toBe('The workspace was deleted.');
    expect((await vm.place.list()).map(({ ref }) => ref)).toEqual([kept.ref]);
    expect(store().get(old.id)).toBeNull();
    await page(`/w/${old.id}`);
    expect(v.note).toBe('This workspace is not there any more.');
  }, 20_000);

  it('deletes everything after one more question, and nothing is set up any more', async () => {
    const v = await openSetUp();
    const { threadId } = await used('Price list');
    await page();
    await v.press('Delete everything');
    expect(v.title).toBe('Delete everything?');
    expect(v.text).toContain('The workspace of one conversation goes, with everything in it.');
    expect(fs.existsSync(vm.dir)).toBe(true);
    await v.press('Delete everything');
    expect(v.title).toBe('A computer of their own for your AIs');
    expect(v.note).toBe('Everything was deleted.');
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(store().list()).toEqual([]);
    expect(store().switchOf(threadId)!.isOn).toBe(false);
  }, 20_000);

  it('says what else goes with one that has a project and moments in it', async () => {
    const v = await openSetUp();
    const { id, threadId } = await used('Price list');
    const goesToo = 'The copy of “shop” goes too. Your folder on the Mac stays as it is. The moments you can go back to go too.';
    const both = async (): Promise<string[]> => [(await page(`/w/${id}`)).text, (await page('/delete')).text];
    for (const text of await both()) expect(text).not.toMatch(/copy of|go back/);
    const { madeAt } = store().get(id)!;
    mac!.db.run(
      `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, made_at) VALUES (?, 'p1', '/shop', 'shop', 'in', 1, ?)`, threadId, madeAt,
    );
    mac!.db.run(
      `INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json) VALUES (?, ?, 1, 1, 1, '{}', '[]', '[]')`, `${id}-s00000001`, id,
    );
    for (const text of await both()) expect(text).toContain(goesToo);
    expect(v.title).toBe('Delete everything?');
  }, 20_000);

  it('gets the program again when it is gone, and keeps the workspaces', async () => {
    const v = await openSetUp();
    fs.rmSync(path.join(vm.dir, 'program'), { recursive: true, force: true });
    for (const name of fs.readdirSync(vm.dir)) if (fs.existsSync(path.join(vm.dir, name, 'bin', 'msb'))) fs.rmSync(path.join(vm.dir, name, 'bin', 'msb'));
    await page();
    expect(v.text).toContain('Needs its program again');
    await v.press('Get it');
    expect(v.note).toBe('Everything is here, and it is closed off.');
    expect(v.text).toContain('Switched on');
  });

  it('says that a newer AI-Collab is needed when the program may not be used any more', async () => {
    let from = '0.8.7';
    const v = await openSetUp({ tests: { read: async () => JSON.stringify({ microsandbox: { from } }) } });
    from = '0.9.0';
    fs.writeFileSync(path.join(vm.dir, 'allowed.json'), JSON.stringify({ from: '0.8.7', at: Date.now() - 2 * 24 * 60 * 60_000 }));
    await send(`${mac!.page.url}workspaces/look`, { method: 'POST', headers: { origin: new URL(mac!.page.url).origin } });
    await page();
    expect(v.text).toContain('Needs a newer AI-Collab');
    expect(v.text).toContain('npm run deploy:mac');
  });

  it('loads nothing at all when the program may not be used any more', async () => {
    const v = await open({ tests: { read: async () => '{"microsandbox":{"from":"0.9.0"}}' } });
    await v.press('Make it for');
    expect(v.note).toContain('may not be used any more');
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(setup()).toBeNull();
  });

  it('offers to delete what is left of a try that failed', async () => {
    const v = await open();
    await vm.place.prepare();
    fs.writeFileSync(path.join(vm.dir, 'large'), Buffer.alloc(2_000_000, 1));
    await page();
    expect(v.text).toContain('Something from before is still here, and nothing uses it.');
    await v.press('Delete it');
    expect(v.text).toContain('What is still here from before goes, with every workspace in it.');
    await v.press('Delete everything');
    expect(v.note).toBe('Everything was deleted.');
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(v.text).not.toContain('from before');
  });

  it('says after a restore on another Mac that they have to be made again', async () => {
    const v = await openSetUp();
    mac!.db.run("UPDATE machine_setup SET home = '/another/folder'");
    await page();
    expect(v.text).toContain('Workspaces were set up before, but not on this Mac or not in this folder.');
    expect(v.text).toContain('Make it for');
  });
});

describe('the page as a whole', () => {
  it('leads to workspaces from both other parts and back', async () => {
    const v = await open();
    await v.press('Other AIs');
    await v.press('Workspaces');
    expect(v.title).toBe('A computer of their own for your AIs');
    await v.press('Connections');
    expect(v.link('Workspaces')).toBeTruthy();
  });

  it('shows only made-up workspaces as what they are', async () => {
    vm = vmHere();
    mac = await openMac({ workspacesDir: vm.dir, workspaces: { place: vm.place, look: async () => AIS } });
    mac.config.pretendMachines = true;
    await mac.page.close();
    const again = await openMac({ workspacesDir: vm.dir, config: mac.config, db: mac.db });
    await again.visitor.press('Workspaces');
    expect(again.visitor.title).toBe('Here workspaces are only made up');
    await again.page.close();
  });

  it('says on the page only the words that are meant for the owner', async () => {
    const v = await open({ place: (place) => ({ ...place, prepare: async () => { throw new PlaceTrouble('program', 'The program does not start.', new Error('inner words')); } }) });
    await v.press('Make it for');
    expect(v.note).toBe('The program does not start.');
    expect(v.text).not.toContain('inner words');
  });
});
