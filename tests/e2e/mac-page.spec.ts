import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { MacPageDeps } from '../../src/server/connections/mac-page.js';
import { connect, offers, SEARCH } from '../connections-harness.js';
import { askFor, startMac, type MacWorld } from '../mac-page-world.js';
import { notebook, startStandInService, type StandInService } from '../stand-in-service.js';

/** The page on the Mac in a real browser. It is made for a computer, and must not break where there is little room. */

const programs: MacPageDeps['programs'] = {
  resolvePackage: async (name) => ({ name, version: '1.4.2', isNewest: true, bytes: 30_000_000, publisher: 'example', publishedAt: Date.UTC(2026, 4, 3), entry: 'node_modules/.bin/files' }),
  installProgram: async () => ({ bytes: 1 }),
  openProgram: async () => ({ listTools: async () => offers(SEARCH), call: async () => ({ text: '', isError: false }), close: async () => {} }),
};

let mac: MacWorld;
test.beforeEach(async () => {
  mac = await startMac({ isAppRunning: async () => true, home: '/nowhere', programs });
});
test.afterEach(() => mac.close());

/** Nothing sticks out at the side, and everything that can be pressed is large enough for a finger. */
async function fits(page: Page): Promise<void> {
  const { over, small } = await page.evaluate(() => {
    const pressable = [...document.querySelectorAll('a, button, input:not([type="hidden"]), textarea, summary')];
    // A tick or a choice is as large as the label around it.
    const boxes = pressable.filter((one) => !one.closest('p')).map((one) => one.closest('label') ?? one);
    return {
      over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      small: boxes.filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().height < 44).map((one) => one.textContent!.trim().slice(0, 40)),
    };
  });
  expect(over, `${page.url()} is too wide`).toBeLessThanOrEqual(0);
  expect(small, `too small on ${page.url()}`).toEqual([]);
}
const heading = (page: Page, name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const press = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).click();
const go = (page: Page, name: string | RegExp) => page.getByRole('link', { name }).first().click();

test.describe('with a service that asks for a sign-in', () => {
  let service: StandInService;
  test.beforeEach(async () => {
    const more = Array.from({ length: 6 }, (_, i) => ({ name: `update_part_${i}`, title: `Update part ${i}`, description: 'Changes a part of a page. '.repeat(20), inputSchema: { type: 'object', properties: { page_id: { type: 'string' } } } }));
    service = await startStandInService({ access: 'sign_in', tools: [...notebook(), ...more] });
  });
  test.afterEach(() => service.close());

  for (const width of [0, 1280]) {
    test(`the owner connects it and says who may use it, ${width ? 'on a computer' : 'where there is little room'}`, async ({ page }) => {
      if (width) await page.setViewportSize({ width, height: 800 });
      await page.goto(mac.page.once);
      await expect(page).toHaveURL(mac.page.url);
      await fits(page);
      await go(page, 'Connect a service');
      await heading(page, 'Connect a service');
      await fits(page);
      await go(page, /Another address/);
      await page.getByLabel('Its address').fill(service.url);
      await page.getByLabel(/want to call it/).fill('Notes');
      await page.getByLabel(/home network/).check();
      await fits(page);
      await press(page, 'Connect');

      await heading(page, 'You go to Notes now');
      await fits(page);
      await go(page, 'Go to Notes');
      await go(page, /yes/i);
      await heading(page, 'Notes has 9 tools');
      await fits(page);
      const search = page.locator('li.card', { has: page.getByRole('heading', { name: 'Search', exact: true }) });
      await expect(search.getByRole('radio', { checked: true })).toHaveAccessibleName(/first/);
      await search.getByText('Everything your agents read about it').click();
      await fits(page);
      await press(page, 'Go on');

      await heading(page, 'Who may use Notes?');
      await fits(page);
      await press(page, /All four/);
      await heading(page, 'Notes is connected');
      await fits(page);
      const [notes] = mac.store.list();
      expect([notes!.isOn, notes!.agents.length]).toEqual([true, 4]);
    });
  }
});

test('what is reached with the Tab key is never below the bar with the buttons', async ({ page, browserName }) => {
  // Safari goes to links and buttons only with Option held.
  const next = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
  const notes = connect(mac.db, { name: 'Notes', agents: ['claude'] });
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await page.goto(`${mac.page.url}c/${notes.id}/tools`);
    const reached: string[] = [];
    while (!reached.includes('Save')) {
      await page.keyboard.press(next);
      const { name, isBelow } = await page.evaluate(() => {
        const one = document.activeElement!.closest('label') ?? document.activeElement!;
        const bar = document.querySelector('.stick')!;
        return { name: one.textContent!.trim(), isBelow: !bar.contains(one) && one.getBoundingClientRect().bottom > bar.getBoundingClientRect().top };
      });
      reached.push(name);
      expect(isBelow, `${name} at ${viewport.width}`).toBe(false);
      expect(reached.length).toBeLessThan(60);
    }
  }
});

test('every page of it fits, also with large text', async ({ page }) => {
  const notes = connect(mac.db, { name: 'Notes', agents: ['claude', 'grok'] });
  const question = askFor(mac, notes, { title: 'Offsite', content: `${'x'.repeat(400)} ${'words '.repeat(100)}` }, { askedBecause: 'secret' });
  const dir = path.join(mac.dir, 'plugin');
  fs.mkdirSync(path.join(dir, 'skills/rent'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills/rent/SKILL.md'), `---\nname: rent\ndescription: Checks a lease.\n---\n${'Read every clause. '.repeat(60)}\n${'x'.repeat(300)}`);

  const fitsAt = async (place: string): Promise<void> => {
    await page.goto(`${mac.page.url}${place}`);
    await fits(page);
    await page.addStyleTag({ content: ':root { font-size: 200%; }' }).catch(() => {});
    await fits(page);
  };
  for (const place of ['', 'new', 'new/address', 'new/program', 'found', 'skills', 'questions', `questions/${question.id}`, 'phone', `c/${notes.id}`, `c/${notes.id}/tools`, `c/${notes.id}/agents`, `c/${notes.id}/remove`]) await fitsAt(place);

  await page.goto(`${mac.page.url}skills`);
  await page.getByLabel('A link or a folder').fill(dir);
  await press(page, 'Look at it');
  await heading(page, 'Rent');
  await fits(page);
  await press(page, 'Put it into the library');
  await expect(page.getByRole('status')).toHaveText('“Rent” is in the Library of the app now.');
  await fits(page);

  await page.goto(`${mac.page.url}new/program`);
  await page.getByLabel('Its name').fill('@example/files');
  await press(page, 'Look at it first');
  await heading(page, 'This starts a program on your Mac');
  await fits(page);
  await press(page, 'Install and start');
  await heading(page, 'Files has 1 tool');
});
