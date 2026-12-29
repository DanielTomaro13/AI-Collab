import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startOwnServer, type OwnServer } from './servers.js';

/*
 * Suggested file changes from the first switch to the last file, with nothing faked but the agents:
 * the real server, a real folder on the disk, and the command the owner types on the Mac.
 */

let server: OwnServer;
let folder: string;
/** What is in the project folder before anybody changes it. */
const FILES = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return [`src/part-${n}.js`, `// Part ${n}\nexport const first${n} = 1;\n\n\n\n\nexport const last${n} = 2;\n`];
  }),
);

test.beforeEach(async () => {
  server = await startOwnServer();
  folder = path.join(server.dir, 'shop');
  fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
  for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(folder, name), text);
  await server.run('projects.ts', 'add', folder, '--name', 'shop');
});

test.afterEach(() => server.stop());

const button = (at: Page | Locator, name: string | RegExp) => at.getByRole('button', { name });
const sheet = (page: Page) => page.locator('dialog.changes-dialog');
const card = (page: Page, hasText: string | RegExp) => page.locator('.changes-card').filter({ hasText });
const row = (page: Page, name: string) => sheet(page).locator('.change-list-row', { hasText: name });
const openFile = (page: Page) => sheet(page).locator('.change-file-name');
const onDisk = (name: string) => fs.readFileSync(path.join(folder, name), 'utf8');
const changedOnDisk = () => Object.keys(FILES).filter((name) => onDisk(name) !== FILES[name]);

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Message prompt' }).fill(text);
  await button(page, 'Send prompt').click();
}

/** Settings, the Mac and the conversation: suggesting changes has to be allowed in all three. */
async function switchOn(page: Page): Promise<void> {
  await page.goto(`${server.url}/`);
  const access = page.getByRole('dialog', { name: 'What agents can use here' });
  await page.locator('button.access-chip').click();
  await button(access, 'Change limits in Settings').click();
  const settings = page.locator('dialog[aria-labelledby="settings-sheet-title"]');
  for (const agent of ['Claude', 'Grok', 'Antigravity']) {
    const limits = settings.getByRole('region', { name: `${agent} access` });
    // Antigravity may not open files until the owner allows it, and without them it changes nothing.
    for (const name of agent === 'Antigravity' ? ['Project files', 'Suggest file changes'] : ['Suggest file changes']) {
      const limit = limits.getByRole('switch', { name });
      await expect(limit).not.toBeChecked();
      await limit.click();
      await expect(limit).toBeChecked();
      await expect(limit).toBeEnabled();
    }
  }
  await expect(settings.getByRole('region', { name: 'Project folders' })).toContainText('Agents can only read it');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();

  await page.locator('button.access-chip').click();
  await access.getByRole('radio', { name: /shop/ }).check();
  await expect(access).toContainText('npm run projects -- changes shop on');
  const suggest = access.getByRole('switch', { name: 'Suggest file changes' });
  await expect(suggest).toBeDisabled();
  await server.run('projects.ts', 'changes', 'shop', 'on');
  await button(access, 'Done').click();
  await page.locator('button.access-chip').click();
  await suggest.click();
  await expect(suggest).toBeChecked();
  await button(access, 'Done').click();
  await expect(page.locator('button.access-chip')).toHaveText('Changes: shop');
}

async function choose(page: Page, mode: RegExp, more?: (modes: Locator) => Promise<void>): Promise<void> {
  await page.locator('button.mode-pill-btn').click();
  const modes = page.locator('dialog[aria-labelledby="mode-sheet-title"]');
  await button(modes, mode).click();
  await more?.(modes);
  await button(modes, 'Done').click();
  await expect(modes).toBeHidden();
}

/** Says Good to the open file and waits for the next one. */
async function good(page: Page): Promise<string> {
  const name = await openFile(page).innerText();
  await button(sheet(page), 'Good').click();
  await expect(openFile(page).filter({ hasText: name })).toHaveCount(0);
  return name;
}

test('30 files of a team: looked at in two parts, 18 applied, taken back, and one asked for again', async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await switchOn(page);
  await choose(page, /Work Together \(Team\)/, (modes) => modes.getByRole('radio', { name: 'Always' }).check());
  await send(page, 'Change 30 files');

  const plan = page.getByRole('region', { name: "Check the team's plan" });
  await expect(plan).toContainText('Will change:');
  await expect(plan).toContainText('src/part-01.js');
  await button(plan, 'Start').click();

  const waiting = card(page, '30 files changed in a copy of “shop”');
  await expect(waiting).toContainText('Nothing in your folder has changed yet.', { timeout: 60_000 });
  const perAgent = (await waiting.getByRole('list', { name: 'Files per agent' }).innerText()).match(/\d+/g)!;
  expect(perAgent).toHaveLength(3);
  expect(perAgent.reduce((sum, files) => sum + Number(files), 0)).toBe(30);
  await expect(page.getByRole('textbox', { name: 'Message prompt' })).toBeVisible();
  expect(changedOnDisk()).toEqual([]);

  await button(page, 'Look at the changes').click();
  await button(sheet(page), 'Start with the first file').click();
  const looked: string[] = [];
  while (looked.length < 12) looked.push(await good(page));

  // The review goes on where it was, here after a reload and on a second device at once.
  await page.reload();
  await expect(waiting).toContainText('You said Good to 12 of 30.');
  const other = await browser.newContext();
  const tablet = await other.newPage();
  await tablet.goto(page.url());
  await expect(card(tablet, 'You said Good to 12 of 30.')).toBeVisible();
  await button(page, 'Look at the changes').click();
  await button(sheet(page), 'Go on: file 13 of 30').click();
  while (looked.length < 18) looked.push(await good(page));
  await expect(card(tablet, 'You said Good to 18 of 30.')).toBeVisible();

  await button(sheet(page), 'All files').click();
  await expect(sheet(page)).toContainText('18 of 30 files looked at');
  await button(sheet(page), 'Apply 18 files to “shop”').click();
  await expect(sheet(page)).toContainText('12 files wait until you have looked at them.');
  expect(changedOnDisk()).toEqual([]);
  await button(sheet(page), 'Yes, apply 18 files').click();
  const applied = card(page, 'Applied to “shop” at');
  await expect(applied).toContainText('18 files');
  expect(new Set(looked).size).toBe(18);
  expect(changedOnDisk()).toEqual([...looked].sort());
  const rest = card(page, '12 files are still waiting');
  await expect(rest).toBeVisible();
  await expect(card(tablet, 'Applied to “shop” at')).toBeVisible();
  await other.close();

  // The owner works in the folder meanwhile, on the lines that one of the others changes too.
  const clashing = Object.keys(FILES).find((name) => !looked.includes(name))!;
  const mine = FILES[clashing]!.replace(/ = 2;/, ' = 3; // mine');
  fs.writeFileSync(path.join(folder, clashing), mine);

  await button(applied, 'Undo').click();
  await button(applied, 'Yes, undo').click();
  await expect(card(page, 'Undone at')).toContainText('These files in “shop” are as they were before.');
  expect(changedOnDisk()).toEqual([clashing]);
  expect(onDisk(clashing)).toBe(mine);

  await page.reload();
  await button(card(page, '12 files changed in a copy of “shop”'), 'Look at the changes').click();
  await row(page, path.basename(clashing)).click();
  await good(page);
  await button(sheet(page), 'All files').click();
  await button(sheet(page), 'Apply 1 file to “shop”').click();
  await button(sheet(page), 'Yes, apply 1 file').click();
  await expect(sheet(page).getByRole('alert')).toContainText('Nothing was written.');
  await expect(row(page, path.basename(clashing))).toContainText('changed the same lines');
  await row(page, path.basename(clashing)).click();
  await expect(sheet(page)).toContainText('This change cannot be applied.');
  await expect(button(sheet(page), 'Good')).toHaveCount(0);
  await button(sheet(page), /^Ask .+ to do it again$/).click();
  await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue(new RegExp(clashing));
  await button(page, 'Send prompt').click();

  // The new answer started from the owner's text, so both are in it.
  const again = card(page, /in a copy of “shop”/).last();
  await expect(again).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('textbox', { name: 'Message prompt' })).toBeVisible();
  await button(again, 'Look at the changes').click();
  await row(page, path.basename(clashing)).click();
  await good(page);
  await button(sheet(page), 'All files').click();
  await button(sheet(page), 'Apply 1 file to “shop”').click();
  await button(sheet(page), 'Yes, apply 1 file').click();
  await expect(card(page, 'Applied to “shop” at')).toBeVisible();
  expect(onDisk(clashing)).toMatch(/last\d\d = 3; \/\/ mine\n\/\/ \w+ was here/);
  expect(changedOnDisk()).toEqual([clashing]);
});

test('a file that the owner edits between Good and Apply is shown again before anything is written', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await switchOn(page);
  await send(page, '@claude change src/part-01.js and src/part-02.js and src/part-03.js');
  await expect(card(page, '3 files changed in a copy of “shop”')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('textbox', { name: 'Message prompt' })).toBeVisible();
  await button(page, 'Look at the changes').click();
  await button(sheet(page), 'Start with the first file').click();
  await good(page);
  await good(page);
  await button(sheet(page), 'Good').click();
  await expect(sheet(page)).toContainText('You have looked at all 3 files.');

  const joined = FILES['src/part-01.js']!.replace(' = 1;', ' = 10;');
  const clash = FILES['src/part-02.js']!.replace(' = 2;', ' = 20;');
  fs.writeFileSync(path.join(folder, 'src/part-01.js'), joined);
  fs.writeFileSync(path.join(folder, 'src/part-02.js'), clash);
  await button(sheet(page), 'Apply 3 files to “shop”').click();
  await button(sheet(page), 'Yes, apply 3 files').click();
  await expect(sheet(page).getByRole('alert')).toContainText('Nothing was written.');
  expect(onDisk('src/part-03.js')).toBe(FILES['src/part-03.js']);
  await expect(row(page, 'part-01.js')).toContainText('Both versions are joined.');
  await expect(row(page, 'part-02.js')).toContainText('changed the same lines');

  await row(page, 'part-01.js').click();
  await expect(sheet(page)).toContainText('Look at it again.');
  await button(sheet(page), 'Good').click();
  await expect(openFile(page)).toHaveText('src/part-02.js');
  await button(sheet(page), 'Leave out').click();
  await button(sheet(page), 'Apply 2 files to “shop”').click();
  await button(sheet(page), 'Yes, apply 2 files').click();
  await expect(card(page, 'Applied to “shop” at')).toBeVisible();
  expect(onDisk('src/part-01.js')).toBe(`${joined}// Claude was here (8 lines before)\n`);
  expect(onDisk('src/part-02.js')).toBe(clash);

  // A folder that is closed on the Mac gets nothing new, but the owner can still take back what is in it.
  await server.run('projects.ts', 'changes', 'shop', 'off');
  await page.reload();
  await button(card(page, 'Applied to “shop” at'), 'Undo').click();
  await button(page, 'Yes, undo').click();
  await expect(card(page, 'Undone at')).toBeVisible();
  expect(onDisk('src/part-01.js')).toBe(joined);
  expect(onDisk('src/part-02.js')).toBe(clash);
});
