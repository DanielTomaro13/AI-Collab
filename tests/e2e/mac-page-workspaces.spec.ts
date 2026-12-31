import { expect, test, type Page } from '@playwright/test';
import { Repository } from '../../src/server/db/repo.js';
import { readSetup, writeSetup } from '../../src/server/machines/setup.js';
import { MachineStore } from '../../src/server/machines/store.js';
import { SIZE } from '../machines-made-up.js';
import { startMac, type MacWorld } from '../mac-page-world.js';
import { AIS_HERE, madeUpPlace, madeUpWall, type MadeUpPlace } from '../workspaces-made-up.js';
import { fits } from './fits.js';

/** Setting up workspaces on the page on the Mac, in a real browser. Nothing is loaded and nothing runs. */

let mac: MacWorld;
let made: MadeUpPlace;
async function start(testId: string, { waits = false } = {}): Promise<void> {
  const workspacesDir = test.info().outputPath(testId);
  made = madeUpPlace(workspacesDir, { waits });
  mac = await startMac({
    start: '/workspaces', workspacesDir,
    workspaces: { place: made.place, look: async () => AIS_HERE, isAppRunning: async () => true, isBuilt: () => true, macMemoryMb: 16_384 },
  });
}
test.afterEach(() => mac.close());

const heading = (page: Page, name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const at = (place = ''): string => `${mac.page.url}${place}`;

/** Set up, and used in two conversations. */
async function used(): Promise<string[]> {
  made.prepared = await made.place.prepare();
  const { tag } = writeSetup(mac.db, mac.config, { place: 'vm', agents: ['claude', 'grok'], size: SIZE, wall: madeUpWall([]) }, Date.now());
  const store = new MachineStore(mac.db);
  const month = 31 * 24 * 60 * 60_000;
  return Promise.all(['Price list for the market', 'A conversation with a name that is long, and that goes on and on without an end'].map(async (title, i) => {
    const { id: threadId } = new Repository(mac.db).createThread({ title });
    store.switchThread(threadId, { isOn: true, knowsYou: false });
    const when = Date.now() - i * month;
    const { id } = store.claim(threadId, tag, when);
    const ref = await made.place.make({ id, size: SIZE });
    store.made(id, ref, SIZE, when);
    store.measured(id, 1_200_000_000 * (i + 1));
    made.machines.set(ref, i === 0);
    return id;
  }));
}

for (const width of [0, 1280]) {
  test(`from one tap to the first workspace, ${width ? 'on a computer' : 'where there is little room'}`, async ({ page }) => {
    await start(`way-${width}`);
    if (width) await page.setViewportSize({ width, height: 800 });
    await page.goto(mac.page.once);
    await heading(page, 'A computer of their own for your AIs');
    await fits(page);
    await page.getByRole('button', { name: 'Make it for Antigravity, Claude and Grok' }).click();
    await heading(page, 'Your workspaces are ready');
    await expect(page.getByText('A second lock is around it')).toBeVisible();
    await fits(page);
    await page.getByRole('link', { name: 'Done' }).click();
    await heading(page, 'Workspaces');
    await expect(page.getByText('Switched on', { exact: true })).toBeVisible();
    await fits(page);
  });
}

test('fills a list by itself while it is made, and can be stopped', async ({ page }) => {
  await start('list', { waits: true });
  await page.goto(mac.page.once);
  await page.getByRole('button', { name: 'Make it for' }).click();
  await heading(page, 'Making your workspace');
  const current = page.locator('[aria-current="step"]');
  await expect(current).toContainText('Getting the program that runs it');
  await fits(page);
  made.say({ at: 'linux', bytes: { done: 212_000_000, all: 401_000_000 } });
  // Nobody has to do anything for that.
  await expect(current).toContainText('Getting Linux for it, 212 of 401 MB');
  await expect(page.getByText('Got the program that runs it')).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await heading(page, 'A computer of their own for your AIs');
  await expect(page.getByText('It was stopped.')).toBeVisible();
  expect(readSetup(mac.db, mac.config)).toBeNull();

  await page.getByRole('button', { name: 'Make it for' }).click();
  await heading(page, 'Making your workspace');
  made.say({ at: 'start' });
  await expect(current).toContainText('Starting it for the first time');
  made.goOn();
  await heading(page, 'Your workspaces are ready');
});

test('goes on with a VPN only after a clear yes', async ({ page }) => {
  await start('vpn');
  made.open = [{ to: 'vpn', found: 'open', sign: 'work' }];
  await page.goto(mac.page.once);
  await page.getByRole('button', { name: 'Make it for' }).click();
  await heading(page, 'Workspaces stay closed');
  await fits(page);
  await page.getByRole('button', { name: 'Go on anyway' }).click();
  await heading(page, 'Your workspaces are ready');
  made.open = [{ to: 'home_network', found: 'open', tried: '192.0.2.1' }];
  await page.goto(at('/wall'));
  await page.getByRole('button', { name: 'Check again' }).click();
  await heading(page, 'Workspaces stay closed');
  await expect(page.locator('.marks .bad')).toContainText('The workspace can reach your home network');
  await expect(page.getByRole('button', { name: 'Go on anyway' })).toHaveCount(0);
  await fits(page);
});

test('every page of it fits, also with large text and on a small phone', async ({ page }) => {
  await start('fits');
  const look = async (places: string[]): Promise<void> => {
    for (const width of [0, 360]) {
      if (width) await page.setViewportSize({ width, height: 640 });
      for (const place of places) {
        await page.goto(at(place));
        await expect(page.locator('h1'), place).toBeVisible();
        await fits(page);
        await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
        await fits(page);
      }
    }
  };
  await look(['', '/choose']);
  const ids = await used();
  await look(['', '/who', '/size', '/wall', '/ready', '/delete', ...ids.map((id) => `/w/${id}`)]);
  made.check = { isPossible: false, why: 'space', needed: '10', found: '3' };
  await look(['']);
});

test('deletes one, and then everything', async ({ page }) => {
  await start('delete');
  await used();
  await page.goto(mac.page.once);
  await page.getByRole('link', { name: /Price list/ }).click();
  await page.getByRole('button', { name: 'Delete it' }).click();
  await expect(page.getByText('The workspace was deleted.')).toBeVisible();
  expect(made.machines.size).toBe(1);
  await page.getByRole('link', { name: 'Delete everything' }).click();
  await expect(page.getByText('The workspace of one conversation goes, with everything in it.')).toBeVisible();
  await page.getByRole('button', { name: 'Delete everything' }).click();
  await heading(page, 'A computer of their own for your AIs');
  expect(made.machines.size).toBe(0);
});
