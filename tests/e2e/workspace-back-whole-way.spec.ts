import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { Repository } from '../../src/server/db/repo.js';
import { aiRow, aisSheet, openAis } from './ais.js';
import { setUpYes, startConnectedServer, type ConnectedServer, type Phone } from './connected.js';

/*
 * A workspace with a project goes back to how it was, forth, and to the beginning: with the real server, two phones that are signed
 * in, a real folder, a folder in place of the workspace, and the agent that stands in for the real ones. It writes the same sentence
 * into the README once more with every answer, so the number of them says which moment it is.
 */

const TAKEN = 'Taken back. What it did in the workspace is not there any more.';
const SENTENCE = 'The prices are in euros.';
const WRITE = '@claude Write the currency in the project';
const readme = (times: number): string => `# Shop\n\n${`${SENTENCE}\n\n`.repeat(times)}Sells bread.\n`;

let mac: ConnectedServer;
let phone: Phone;
let other: Phone;
let folder: string;

test.beforeEach(async ({ browser }) => {
  test.setTimeout(240_000);
  mac = await startConnectedServer({ AI_COLLAB_PRETEND_WORKSPACES: 'true' }, undefined, ({ db }) => {
    new Repository(db).setAccessLimit('claude', { web: true, files: true, changes: true });
  });
  folder = path.join(mac.server.dir, 'shop');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'README.md'), readme(0));
  fs.writeFileSync(path.join(folder, 'package.json'), '{ "name": "shop", "scripts": { "test": "node -e 0" } }\n');
  await mac.server.run('projects.ts', 'add', folder, '--name', 'shop');
  await mac.server.run('projects.ts', 'changes', 'shop', 'on');
  phone = await mac.pair(browser);
  await setUpYes(phone, mac.code());
  other = await mac.pair(browser);
  for (const { page } of [phone, other]) page.setDefaultTimeout(60_000);
});
test.afterEach(async () => {
  await other?.context.close();
  await phone?.context.close();
  await mac?.stop();
});

const button = (at: Page | Locator, name: string | RegExp) => at.getByRole('button', { name, exact: typeof name === 'string' });
const access = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });
const asked = (at: Page | Locator, name: string) => at.getByRole('group', { name });
const answers = (page: Page) => page.locator('main .message-card').filter({ has: page.locator('.message-card-footer') });
const changes = (page: Page) => page.locator('dialog.changes-dialog');
const waiting = (page: Page) => page.locator('.changes-card').filter({ hasText: '1 file changed in a copy of “shop”' });
const onMac = () => fs.readFileSync(path.join(folder, 'README.md'), 'utf8');

/** What the README says in the one workspace that there is. Null: there is none, or no project in it. */
function inside(): string | null {
  const places = path.join(mac.server.dir, 'data', 'pretend-workspaces');
  // The moments that are kept lie beside it.
  const names = fs.existsSync(places) ? fs.readdirSync(places).filter((name) => name !== 'states') : [];
  const all = names.map((name) => path.join(places, name, 'work', 'shop', 'README.md')).filter((file) => fs.existsSync(file));
  expect(all.length).toBeLessThan(2);
  return all[0] === undefined ? null : fs.readFileSync(all[0], 'utf8');
}

/** Asks, and comes back when the answer is finished. */
async function ask(page: Page, text: string): Promise<void> {
  const before = await answers(page).count();
  await page.getByRole('textbox', { name: 'Message prompt' }).fill(text);
  await button(page, 'Send prompt').click();
  await expect(answers(page)).toHaveCount(before + 1, { timeout: 60_000 });
  await expect(button(page, 'Stop the answer')).toBeHidden({ timeout: 60_000 });
}

/** The page of this workspace, with its moments open. */
async function openMoments(page: Page): Promise<Locator> {
  await openAis(page);
  await aiRow(page, 'Workspaces').click();
  // There is only this one.
  await expect(aisSheet(page).getByRole('heading', { name: 'Workspaces', level: 2 })).toBeVisible();
  await aisSheet(page).locator('.sheet-body:not([hidden]) .ai-row').click();
  const fold = aisSheet(page).locator('details', { has: page.locator('summary', { hasText: 'Go back' }) });
  await fold.locator('summary').click();
  return fold;
}
async function closeSheet(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(aisSheet(page)).toHaveCount(0);
}

test('back, a new question, Undo, back and try again, back to the beginning, and Start fresh', async () => {
  const { page } = phone;
  await page.goto(mac.url);
  await ask(page, '@claude Hello');
  await page.locator('.access-chip').click();
  await access(page).getByRole('switch', { name: 'Workspace' }).click();
  const choice = access(page).getByRole('region', { name: 'Project in the workspace' });
  await choice.getByRole('radio', { name: 'shop' }).check();
  await button(asked(choice, 'Put a copy of “shop” in?'), /^Yes, with /).click();
  await expect(choice).toContainText('Goes in with your next question.');
  await choice.getByRole('switch', { name: 'Suggest file changes' }).click();
  await expect(choice.getByRole('switch', { name: 'Suggest file changes' })).toHaveAttribute('aria-checked', 'true');
  await button(access(page), 'Done').click();

  // Three answers, and the first of them is applied
  await ask(page, WRITE);
  await button(waiting(page), 'Look at the changes').click();
  await button(changes(page), /^Good/).click();
  await button(changes(page), /^Apply 1 file to “shop”/).click();
  await button(changes(page), /^Yes, apply 1 file/).click();
  await expect(page.locator('.changes-card').filter({ hasText: 'Applied to “shop” at' })).toBeVisible();
  expect(onMac()).toBe(readme(1));
  await ask(page, WRITE);
  await ask(page, WRITE);
  expect(inside()).toBe(readme(3));
  await expect(waiting(page)).toBeVisible();

  // The other phone looks at the same conversation all the time.
  await other.page.goto(page.url());
  await expect(answers(other.page)).toHaveCount(4);
  await expect(button(answers(other.page).nth(3), 'Go back')).toBeVisible();

  // Back to before the second, which is not the newest: from the page of the workspace
  const moments = await openMoments(page);
  await expect(moments.getByRole('listitem')).toHaveCount(3);
  await moments.getByRole('listitem').nth(1).getByRole('button').click();
  const box = asked(moments, 'Go back to before this answer?');
  await expect(box).toContainText('That takes back what 2 answers did in it since');
  await expect(box).toContainText('What you applied to “shop” on your Mac stays applied. What waits for you on the card stays too.');
  await button(box, 'Go back').click();
  await expect(moments).toContainText(/You went back at .+\./);
  await closeSheet(page);
  expect(inside()).toBe(readme(1));
  expect(onMac()).toBe(readme(1));
  for (const at of [page, other.page]) {
    for (const n of [2, 3]) await expect(answers(at).nth(n)).toContainText(TAKEN);
    await expect(answers(at).nth(1)).not.toContainText(TAKEN);
    await expect(button(answers(at).nth(3), 'Undo')).toBeVisible();
  }

  // The card stays as it was.
  await button(waiting(page), 'Look at the changes').click();
  await expect(changes(page)).toContainText(SENTENCE);
  await button(changes(page), 'Close').click();

  // A new question goes on from there, and Undo takes that back.
  await ask(page, WRITE);
  expect(inside()).toBe(readme(2));
  await button(answers(page).nth(3), 'Undo').click();
  const undo = asked(answers(page).nth(3), 'Undo going back?');
  await expect(undo).toContainText('What 1 answer did in it since is taken back.');
  await button(undo, 'Undo').click();
  await expect(page.getByText(/^Undone\. The workspace is as it was at .+\.$/)).toBeVisible();
  expect(inside()).toBe(readme(3));
  for (const at of [page, other.page]) {
    await expect(answers(at).nth(4)).toContainText(TAKEN);
    for (const n of [1, 2, 3]) await expect(answers(at).nth(n)).not.toContainText(TAKEN);
  }

  // Back and try again
  await ask(page, WRITE);
  expect(inside()).toBe(readme(4));
  await button(answers(page).nth(5), 'Go back').click();
  await button(asked(answers(page).nth(5), 'Go back to before this answer?'), 'Go back and try again').click();
  await expect(button(answers(page).last(), 'Go back')).toBeVisible({ timeout: 60_000 });
  await expect.poll(inside).toBe(readme(4));
  await expect(page.getByText('The question was not asked again.')).toHaveCount(0);

  // Back to the beginning. What waits on the card is in the copy that goes in anew.
  const all = await openMoments(page);
  await all.getByRole('listitem').last().getByRole('button').click();
  const first = asked(all, 'Go back to before this answer?');
  await expect(first).toContainText('“shop” goes in anew with your next question.');
  await button(first, 'Go back').click();
  await expect(all.getByRole('listitem')).toHaveCount(0);
  await closeSheet(page);
  expect(inside()).toBeNull();
  expect(onMac()).toBe(readme(1));
  await expect(waiting(page)).toBeVisible();
  await ask(page, WRITE);
  expect(inside()).toBe(readme(5));

  // Start fresh
  const last = await openMoments(page);
  const sheet = aisSheet(page);
  await button(sheet, 'Start fresh').click();
  const fresh = asked(sheet, 'Start fresh?');
  await expect(fresh).toContainText('A new copy of “shop” goes in with your next question.');
  await expect(fresh).toContainText('The moments you can go back to go too.');
  await button(fresh, 'Start fresh').click();
  await expect(last.locator('summary')).toContainText('Nothing yet');
  await closeSheet(page);
  expect(inside()).toBeNull();
  for (const at of [page, other.page]) {
    await expect(button(at, 'Go back')).toHaveCount(0);
    await expect(button(answers(at), 'Undo')).toHaveCount(0);
  }
  expect(onMac()).toBe(readme(1));
});
