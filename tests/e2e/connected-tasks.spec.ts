import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ConnectionStore } from '../../src/server/connections/store.js';
import { Widen } from '../../src/server/connections/store-widen.js';
import { DbClient } from '../../src/server/db/client.js';
import { Repository } from '../../src/server/db/repo.js';
import type { ConnectionsOverview, ToolRule } from '../../src/shared/connections.js';
import type { SchedulesOverview, ScheduleView } from '../../src/shared/schedules.js';
import { connect } from '../connections-harness.js';
import { setUpYes, startConnectedServer, type ConnectedServer, type Phone } from './connected.js';

/** Scheduled tasks that use connections, with a real server, a stand-in service and the key of a device. */

const sheet = (page: Page) => page.locator('dialog[aria-labelledby="schedule-sheet-title"]');
const box = (page: Page) => sheet(page).getByRole('region', { name: 'What will happen' });
const places = (page: Page) => sheet(page).getByRole('region', { name: 'Connections' });
const step = (page: Page) => sheet(page).getByRole('group', { name: 'Is this all right without you?' });
const taskLine = (page: Page) => page.getByRole('region', { name: 'Scheduled task', exact: true });
const headings = (page: Page) => page.locator('.task-heading');
const press = (inside: Page | Locator, name: string | RegExp) => inside.getByRole('button', { name, exact: typeof name === 'string' });
const toast = (page: Page, text: string | RegExp) => page.locator('.toast-item', { hasText: text });

test.describe.configure({ mode: 'serial' });
let mac: ConnectedServer;
let phone: Phone;
let db: DbClient;
test.beforeAll(async ({ browser }) => {
  mac = await startConnectedServer({}, undefined, ({ db: first, tools, url, dir }) => {
    connect(first, { name: 'Mail', tools, url, atHome: true, rules: { search: 'free' }, agents: ['claude', 'antigravity'] });
    connect(first, { name: 'Diary', tools, url, atHome: true, rules: 'ask' });
    const shop = path.join(dir, 'Corner shop');
    fs.mkdirSync(shop);
    new Repository(first).createProject({ name: 'Corner shop', path: shop });
  });
  db = new DbClient(path.join(mac.server.dir, 'data', 'ai-collab.db'));
  phone = await mac.pair(browser);
});
test.afterAll(async () => {
  db.close();
  await phone.context.close();
  await mac.stop();
});

/** As the owner does it on the Mac. */
function setRule(connection: string, name: string, rule: ToolRule): void {
  const { id, tools, updatedAt } = new ConnectionStore(db).list().find((one) => one.name === connection)!;
  new Widen(db).saveTools(id, tools.map((tool) => ({ name: tool.name, digest: tool.digest, rule: tool.name === name ? rule : tool.rule })), updatedAt);
}

const tasks = async (page: Page): Promise<ScheduleView[]> =>
  ((await (await page.request.get(`${mac.url}/api/schedules`)).json()) as SchedulesOverview).tasks;
const created = () => mac.notebook.calls.filter(({ tool }) => tool === 'create_page').map(({ args }) => args.title);
const createPage = (title: string) => `[[tool notes_create_page {"title":"${title}"}]]`;

/** Everything that can be tapped is large enough, and nothing goes past the side. */
async function expectFits(page: Page): Promise<void> {
  const bad = await sheet(page).evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>('button, input, textarea, select')]
      .filter((one) => one.offsetParent)
      .flatMap((one) => {
        const { width, height, left, right } = one.getBoundingClientRect();
        return width >= 43.5 && height >= 43.5 && left >= -0.5 && right <= window.innerWidth + 0.5 ? [] : [`${one.textContent || one.ariaLabel}`];
      }),
  );
  expect(bad).toEqual([]);
  expect(await sheet(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
}

async function newTask(page: Page, name: string, question: string): Promise<void> {
  await page.goto(mac.url);
  await page.getByRole('region', { name: 'Ready to go' }).getByRole('button', { name: /^See all \d+$/ }).click();
  await page.locator('dialog[aria-labelledby="library-sheet-title"] .library-row .option-card', { hasText: name }).click();
  await sheet(page).getByRole('textbox').first().fill(question);
}

test('leaves room to type below a long message, with very large text and the keyboard', async () => {
  const { page } = phone;
  await page.setViewportSize({ width: 360, height: 330 });
  await newTask(page, 'Learn a little', 'What is new?');
  await page.evaluate(() => (document.documentElement.style.fontSize = '32px'));
  await places(page).getByRole('switch', { name: 'Mail' }).click();
  await press(sheet(page), 'Grok').click();
  await expect(sheet(page).locator('.team-problem')).toHaveText('None of its agents can use Mail. Choose other agents.');
  await sheet(page).getByRole('textbox').first().focus();
  expect(await sheet(page).locator('.sheet-body').evaluate((el) => el.clientHeight)).toBeGreaterThan(80);
  await sheet(page).locator('.sheet-footer').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(press(sheet(page), 'Switch it on')).toBeInViewport({ ratio: 1 });
  await expectFits(page);
});

test('is chosen in the sheet, and a device is set up on the way without losing anything', async () => {
  const { page, key } = phone;
  await page.setViewportSize({ width: 360, height: 640 });
  await newTask(page, 'Learn a little', `What is new? ${createPage('Lesson')}`);
  await expect(places(page).getByRole('switch')).toHaveCount(3);
  await expect(places(page).getByRole('switch', { name: 'Diary' })).toBeDisabled();
  await expect(places(page)).toContainText('A task only uses what runs without asking.');
  await places(page).getByRole('switch', { name: 'Notes' }).click();
  await expect(places(page).getByRole('switch', { name: 'Notes' })).toBeChecked();
  await expect(box(page)).toContainText('and the result says so.');
  await expectFits(page);

  await press(sheet(page), 'Switch it on').click();
  await expect(step(page)).toContainText('It may look up: Search, Open a note.');
  await expect(step(page)).toContainText('This device cannot say yes yet.');
  await expectFits(page);
  expect(await tasks(page)).toEqual([]);
  await press(sheet(page), 'Back').click();
  await expect(sheet(page).getByRole('textbox').first()).toHaveValue(/What is new\?/);
  await press(sheet(page), 'Switch it on').click();

  // As low as with the keyboard for the number.
  await page.setViewportSize({ width: 360, height: 420 });
  await step(page).evaluate((body) => body.scrollTo(0, body.scrollHeight));
  await step(page).locator('.saying-yes input').fill(mac.code());
  await press(step(page), /^Set up/).click();
  await expect(step(page)).toContainText('You say yes with');
  await expect(step(page).getByRole('heading', { name: 'Is this all right without you?' })).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 360, height: 640 });
  expect(await key.ids()).toHaveLength(1);

  // Turning away from the question of the device switches nothing on.
  await key.confirm(false);
  await press(sheet(page), 'Yes, switch it on').click();
  await expect(sheet(page).getByRole('alert')).toContainText('so nothing was switched on', { timeout: 30_000 });
  expect(await tasks(page)).toEqual([]);
  await key.confirm(true);
  await press(sheet(page), 'Yes, switch it on').click();
  await expect(toast(page, /^On\. The first one comes/)).toBeVisible();
  expect(await tasks(page)).toMatchObject([{ state: 'on', task: { title: 'Learn a little', connections: [expect.any(String)] } }]);
  await page.setViewportSize({ width: 390, height: 844 });
});

/** Runs the task of this conversation now, and waits for its result. */
async function runNow(page: Page, title: string): Promise<Locator> {
  const count = await headings(page).count();
  await press(taskLine(page), 'Change').click();
  await press(sheet(page), 'Do it now').click();
  await expect(headings(page)).toHaveCount(count + 1);
  const newest = async () => (await tasks(page)).find(({ task }) => task.title === title)!.history[0]!;
  await expect.poll(async () => (await newest()).state).toBe('ready');
  return headings(page).last();
}

test('does what was agreed to each time, and the rest is left out and named', async () => {
  const { page } = phone;
  const [task] = await tasks(page);
  await page.goto(`${mac.url}/t/${task!.threadId}`);
  await runNow(page, 'Learn a little');
  // What it was not agreed to is not even there for the agent.
  await expect(page.locator('.message-card').last()).toContainText('There is no such tool.');
  expect(created()).toEqual([]);

  // More was allowed on the Mac, so the same task needs a new yes for it.
  setRule('Notes', 'create_page', 'free');
  await press(taskLine(page), 'Change').click();
  await expect(places(page).getByRole('switch', { name: 'Notes' })).toBeChecked();
  await sheet(page).getByRole('textbox', { name: 'What do you want to learn' }).fill(createPage('Lesson'));
  await press(sheet(page), 'Save').click();
  await expect(step(page)).toContainText('It may also do without asking: Create page.');
  await press(sheet(page), 'Yes, save it').click();
  await expect(sheet(page)).toBeHidden();

  // The same line each time is what the owner ordered.
  for (const count of [1, 2]) {
    await expect(await runNow(page, 'Learn a little')).not.toContainText('left out');
    expect(created()).toHaveLength(count);
  }
  await expect(page.locator('.used-call')).toHaveCount(2);

  // Twice at one time is not.
  await press(taskLine(page), 'Change').click();
  await sheet(page).getByRole('textbox', { name: 'What do you want to learn' }).fill(`${createPage('Lesson')} ${createPage('Lesson')}`);
  // It may do nothing more than before, so the yes from then still counts.
  await press(sheet(page), 'Save').click();
  await expect(sheet(page)).toBeHidden();
  await expect(await runNow(page, 'Learn a little')).toContainText('1 step needed your yes and was left out');
  expect(created()).toHaveLength(3);
});

test('leaves out a step while nobody knows whether it was done, until the owner has looked', async () => {
  const { page } = phone;
  await press(taskLine(page), 'Change').click();
  await sheet(page).getByRole('textbox', { name: 'What do you want to learn' }).fill(createPage('Word of the day'));
  await press(sheet(page), 'Save').click();
  await expect(sheet(page)).toBeHidden();
  mac.notebook.habit = 'drops';
  const unsure = await runNow(page, 'Learn a little');
  await expect(unsure).toContainText('not known if 1 step was done');
  mac.notebook.habit = null;
  const before = created().length;
  await expect(await runNow(page, 'Learn a little')).toContainText('1 step needed your yes and was left out');
  expect(created()).toHaveLength(before);

  const lost = page.locator('.used-call', { hasText: 'Not known if done' });
  await lost.locator('summary').click();
  await expect(lost).toContainText('Until then the scheduled task leaves out the same step.');
  await press(lost, 'I have looked. It may do it again').click();
  await expect(press(lost, 'I have looked. It may do it again')).toBeHidden();
  await expect(page.locator('.task-heading', { hasText: 'not known' })).toHaveCount(0);
  await runNow(page, 'Learn a little');
  expect(created()).toHaveLength(before + 1);
});

test('says at the switches of its conversation what they mean for it', async () => {
  const { page } = phone;
  await page.locator('.access-chip').click();
  await expect(page.getByText('“Learn a little” uses Notes at its times')).toBeVisible();
  const notes = page.getByRole('switch', { name: 'Notes' });
  await notes.click();
  await expect(notes).not.toBeChecked();
  await press(page, 'Done').click();
  await expect(taskLine(page)).toContainText('cannot run: Notes is switched off in its conversation');
  await expect(taskLine(page)).not.toContainText('next');
  expect(await taskLine(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

  await page.locator('.access-chip').click();
  await notes.click();
  await expect(notes).toBeChecked();
  await press(page, 'Done').click();
  await expect(taskLine(page)).toContainText(/ · next (today|tomorrow)/);
});

test('begins with the connections of a question, says what can end up where, and is tried after a yes', async () => {
  const { page } = phone;
  await page.goto(mac.url);
  await page.locator('.access-chip').click();
  await page.getByRole('switch', { name: 'Mail' }).click();
  await expect(page.getByRole('switch', { name: 'Mail' })).toBeChecked();
  await press(page, 'Done').click();
  await page.locator('.composer-textarea').fill('Is there anything new? [[tool mail_search {"query":"new"}]]');
  await press(page, 'Send prompt').click();
  await press(page, 'More for this message').click();
  await press(page, /^Do this regularly…/).click();
  await expect(places(page).getByRole('switch', { name: 'Mail' })).toBeChecked();
  await expect(places(page).getByRole('switch', { name: 'Notes' })).not.toBeChecked();

  await places(page).getByRole('switch', { name: 'Notes' }).click();
  await sheet(page).getByLabel('Folder').selectOption('Corner shop');
  // They stand in the order in which they were connected, on the sheet and before the yes.
  const { connections } = (await (await page.request.get(`${mac.url}/api/connections`)).json()) as ConnectionsOverview;
  const names = connections.filter(({ name }) => name !== 'Diary').map(({ name }) => `in ${name}`);
  expect(names).toHaveLength(2);
  const mixing = `What it reads ${names.join(', ')} or in the folder “Corner shop” can end up ${names.join(' or ')}.`;
  await expect(box(page)).toContainText(mixing);
  await press(sheet(page), 'Try it once').click();
  await expect(step(page)).toContainText('whenever you try it');
  await expect(step(page).locator('.notice-box')).toHaveText(mixing);
  await expectFits(page);
  await press(sheet(page), 'Yes, try it once').click();
  await expect(page).toHaveURL(/\/t\//);
  await expect(headings(page)).toHaveCount(1);
  await expect(taskLine(page)).toContainText('This was a try. It is not switched on yet.');
  await expect(page.locator('.used-call')).toContainText('Mail: Search');

  // Switching it on is another yes, and the sheet is where it stands.
  await press(taskLine(page), 'Switch it on').click();
  await press(sheet(page), 'Switch it on').click();
  await press(sheet(page), 'Yes, switch it on').click();
  await expect(taskLine(page)).toContainText(/ · next (today|tomorrow)/);
});

test('waits for a new yes on the device that is signed in again', async ({ browser }) => {
  // The Mac looks once a minute.
  test.setTimeout(150_000);
  const old = phone;
  db.run('UPDATE sessions SET revoked_at = ?', Date.now());
  phone = await mac.pair(browser);
  await old.context.close();
  const { page } = phone;
  await expect.poll(async () => (await tasks(page)).map(({ state }) => state), { timeout: 90_000 }).toEqual(['paused', 'paused']);
  const task = (await tasks(page)).find(({ task: { title } }) => title === 'Learn a little')!;
  await page.goto(`${mac.url}/t/${task.threadId}`);
  await expect(taskLine(page)).toContainText('It uses a connection, so it waits for a new yes from you.');
  // By hand it does nothing without one either.
  await press(taskLine(page), 'Change').click();
  await press(sheet(page), 'Do it now').click();
  await expect(step(page)).toContainText('This device cannot say yes yet.');
  await setUpYes(phone, mac.code());
  await page.goto(`${mac.url}/t/${task.threadId}`);
  await press(taskLine(page), 'Go on').click();
  await expect(sheet(page)).toContainText('It uses a connection, so it waits for a new yes from you.');
  await press(sheet(page), 'Go on').click();
  await press(sheet(page), 'Yes, go on').click();
  await expect(taskLine(page)).toContainText(/ · next (today|tomorrow)/);
});
