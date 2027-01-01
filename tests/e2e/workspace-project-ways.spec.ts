import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ProjectLook } from '../../src/shared/machines.js';
import { FakeChanges, type FakeFile } from './change-fakes.js';
import { addVirtualKey } from './connection-fakes.js';
import { someSteps } from './fakes-machines.js';
import { AT_LOCALHOST, FakeProject, openWith, projectHere, SHOP, withShop } from './fakes-project.js';
import { emit, THREAD_ID, type FakeConversation } from './fakes.js';
import { allowed, askedInWorkspace } from './workspaces.js';

/** What leads the owner on when something about the project in the workspace is not as expected. */
test.use(AT_LOCALHOST);

const sheet = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });
const choice = (page: Page) => sheet(page).getByRole('region', { name: 'Project in the workspace' });
const chip = (page: Page) => page.locator('.access-chip');
const button = (at: Page | Locator, name: string | RegExp) => at.getByRole('button', { name });
const PROJECT = `/api/threads/${THREAD_ID}/project`;
const look = (more: Partial<ProjectLook> = {}): ProjectLook => ({ stays: [], moreStay: 0, ignored: 0, held: [], notTaken: 0, isMostGone: false, ...more });
const around = (conversation: FakeConversation): FakeProject => new FakeProject(conversation).switchOn({}, { state: 'awake' });
const sentOf = (all: FakeProject) => all.sent.filter(({ what }) => what.includes('/project'));
const changed = (path: string, more: Partial<FakeFile> = {}): FakeFile => ({ path, before: 'old\n', after: 'new\n', ...more });

async function openAccess(page: Page): Promise<Locator> {
  await chip(page).click();
  await expect(sheet(page)).toBeVisible();
  return choice(page);
}

/** Whoever taps on the middle of it hits it. */
const isOnTop = (what: Locator) =>
  what.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  });

test('a device is set up on the way to the yes, and then it counts', async ({ page }) => {
  const conversation = askedInWorkspace();
  const all = around(conversation);
  await openWith(page, all, conversation);
  await addVirtualKey(page);
  const at = await openAccess(page);
  await at.getByRole('radio', { name: 'shop' }).check();
  await button(at, /^Yes, with /).click();
  await expect(at).toContainText('First let this device say yes.');
  await button(at, 'Set this device up').click();

  // Nothing is connected, and still the place for the number is the first thing there.
  const number = page.locator('.saying-yes input');
  await expect(number).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('heading', { name: 'Saying yes on this device' })).toBeFocused();
  await expect(page.getByText('stays out, because')).toHaveCount(0);
  await number.fill('123456');
  await button(page, /^Set up/).click();
  await expect(page.getByText('Close this and say yes where you were.')).toBeVisible();
  await page.keyboard.press('Escape');

  await openAccess(page);
  await expect(at).not.toContainText('First let this device say yes.');
  await button(at, /^Yes, with /).click();
  await expect(at).toContainText('Goes in with your next question.');
  expect(sentOf(all).map(({ what }) => what)).toEqual([`POST ${PROJECT}`]);
});

test('a folder that was picked without a yes is said to stay out, and one that goes in has its name on the page', async ({ page }) => {
  const conversation = askedInWorkspace();
  const all = around(conversation);
  await openWith(page, all, conversation);
  await all.letDeviceSayYes(page);
  await page.reload();
  const at = await openAccess(page);
  await at.getByRole('radio', { name: 'shop' }).check();
  await expect(button(at, /^Yes, with /)).toBeVisible();
  await button(sheet(page), 'Done').click();
  await expect(page.getByText('“shop” stays out, because you have not said yes to it.')).toBeVisible();
  await expect(chip(page)).toHaveText('Workspace');
  await openAccess(page);
  await button(at, /^Yes, with /).click();
  await expect(at).toContainText('Goes in with your next question.');
  await button(sheet(page), 'Done').click();
  await expect(chip(page)).toHaveText('Workspace: shop');
});

for (const height of [640, 844]) {
  test(`after the yes one sees what comes of it, with larger text on a screen of ${height}`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height });
    const conversation = askedInWorkspace();
    const all = around(conversation);
    await openWith(page, all, conversation);
    await all.letDeviceSayYes(page);
    await page.reload();
    await page.evaluate(() => (document.documentElement.style.fontSize = '150%'));
    const at = await openAccess(page);
    await at.getByRole('radio', { name: 'shop' }).check();
    await button(at, 'Show them').click();
    const yes = button(at, /^Yes, with /);
    // Its words take two lines there, and still do not touch the edge.
    const room = await yes.evaluate((el) => {
      const words = document.createRange();
      words.selectNodeContents(el);
      return [words.getClientRects().length, words.getBoundingClientRect().top - el.getBoundingClientRect().top];
    });
    expect(room[0]).toBeGreaterThan(1);
    expect(room[1]).toBeGreaterThanOrEqual(5);
    await yes.click();
    await expect(at.getByText('Goes in with your next question.')).toBeInViewport({ ratio: 1 });
    await expect(at.getByRole('switch', { name: 'Suggest file changes' })).toBeInViewport({ ratio: 1 });
    // Whoever does not see it goes on there as well.
    await expect(at.locator('.project-here')).toBeFocused();
  });
}

test('what each agent gets is said with the reason that counts', async ({ page }) => {
  const conversation = askedInWorkspace();
  const all = around(conversation);
  all.project = projectHere();
  await openWith(page, all, conversation);
  await openAccess(page);
  const gets = sheet(page).getByRole('region', { name: 'What each agent gets' }).getByRole('listitem');
  const antigravity = gets.filter({ hasText: 'Antigravity' });
  await expect(antigravity).toContainText('Workspace: Not while it may not read files');
  await expect(antigravity).not.toContainText('Workspace: Off under Your AIs');
  await expect(gets.filter({ hasText: 'Claude' })).toContainText('Workspace: yes');

  // The switch of the conversation is on, and does nothing.
  all.setup = { ...all.setup!, isOn: false };
  await page.reload();
  await openAccess(page);
  await expect(sheet(page)).toContainText('Workspaces are switched off.');
  await expect(gets.filter({ hasText: 'Claude' })).toContainText('Workspace: Switched off');
  await expect(sheet(page).getByText('Workspace: yes')).toHaveCount(0);
});

test('where the workspace was switched off again, it is said how a folder gets in', async ({ page }) => {
  const conversation = askedInWorkspace({ run: withShop() });
  const all = new FakeProject(conversation).switchOn({ isOn: false }, { state: 'asleep' });
  await openWith(page, all, conversation);
  await openAccess(page);
  await expect(sheet(page)).toContainText('Not together with the workspace. Switch it on, and a copy of a folder can go into it.');
  all.setup = { ...all.setup!, isOn: false };
  await page.reload();
  await openAccess(page);
  await expect(sheet(page)).toContainText('Not together with the workspace.');
  await expect(sheet(page)).not.toContainText('Switch it on, and');
});

test('a file that clashes is made again on top of the one from the Mac', async ({ page }) => {
  const changes = new FakeChanges([changed('README.md', { state: 'clash', problem: 'same_lines', seen: true }), changed('src/cart.ts')], { workspace: { tried: null } });
  const conversation = changes.conversation(askedInWorkspace({ run: withShop() }));
  const all = around(conversation);
  all.project = projectHere({ onMac: { changed: 0, both: ['README.md', 'src/tax.ts'] }, wish: { bring: false, over: ['src/tax.ts'] } });
  await changes.serve(page);
  await openWith(page, all, conversation);
  await button(page, 'Look at the changes').click();
  const dialog = page.locator('dialog.changes-dialog');
  await button(dialog, /README\.md/).click();
  await page.route('**/project', (route) => route.fulfill({ status: 409, json: { error: { code: 'VALIDATION_ERROR', message: 'It could not be taken.' } } }), { times: 1 });
  await button(dialog, 'Ask Claude to do it again').click();
  await expect(dialog.getByRole('alert')).toHaveText('It could not be taken.');
  await button(dialog, 'Ask Claude to do it again').click();
  await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue(/README\.md was changed on the Mac meanwhile\. Please look at it as it is now/);
  expect(sentOf(all)).toEqual([{ what: `PATCH ${PROJECT}`, body: { over: ['src/tax.ts', 'README.md'] } }]);
  // It can be taken back until the question is sent.
  await expect(page.getByText('README.md from your Mac goes in with your next question.').filter({ visible: true })).toBeVisible();
});

test('a notice never lies on the button to what is new, and goes when it stands at the answer', async ({ page }) => {
  const changes = new FakeChanges([changed('README.md')], { workspace: { tried: null } });
  const long = 'A long text.\n\n'.repeat(40);
  const conversation = changes.conversation(askedInWorkspace({ run: withShop(), message: { content: long } }));
  const all = around(conversation);
  all.project = projectHere();
  const note = 'In: 6 files of “shop”. Left out: 1 that may hold passwords or keys, `node_modules`.';
  all.answers = { 'draft-s1': { steps: [], made: [], sentBytes: null, project: { name: 'shop', files: 6, notes: [note] } } };
  await changes.serve(page);
  await openWith(page, all, conversation);
  await expect(page.locator('.project-notes')).toHaveText(note.replaceAll('`', ''));
  await page.locator('main.feed, main').first().evaluate((el) => el.scrollTo(0, 0));
  const next = button(page, /1 file to look at$/);
  await expect(next).toBeVisible();
  await emit(page, 'run.notice', { message: note });
  await emit(page, 'run.notice', { message: 'Something else about `node_modules`.' });
  const notice = page.locator('.toast-item');
  await expect(notice).toHaveText(['Something else about node_modules.']);
  await expect(notice.locator('code')).toHaveText('node_modules');
  expect(await isOnTop(next)).toBe(true);
});

test('the button to what is new gives way while a yes to going back is asked for', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 560 });
  const changes = new FakeChanges([changed('README.md')], { workspace: { tried: null } });
  const conversation = changes.conversation(askedInWorkspace({ run: withShop(), message: { content: 'A long text.\n\n'.repeat(40) } }));
  const all = around(conversation);
  all.project = projectHere();
  const back = { at: Date.now() - 120_000, answers: 1, steps: 1, canTryAgain: false };
  all.answers = { 'draft-s1': { steps: someSteps(), made: [], sentBytes: null, back } };
  await changes.serve(page);
  await openWith(page, all, conversation);
  await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
  const next = button(page, /1 file to look at$/);
  await expect(next).toBeVisible();
  // A tap there would first bring it into view, and with it the card.
  await button(page, /^Go back$/).evaluate((el: HTMLElement) => el.click());
  const box = page.getByRole('group', { name: 'Go back to before this answer?' });
  await expect(box).toBeVisible();
  await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
  await expect(next).toHaveCount(0);
  await button(box, 'Not now').evaluate((el: HTMLElement) => el.click());
  await expect(box).toHaveCount(0);
  // The keyboard goes back to the button, and what is on screen with it.
  await expect(button(page, /^Go back$/)).toBeFocused();
  await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
  await expect(next).toBeVisible();
});

test('the button to what is new comes also when the browser tells of two places at once', async ({ page }) => {
  // A busy phone reports late, and then everything since the last time, the oldest first.
  await page.addInitScript(() => {
    const Real = window.IntersectionObserver;
    window.IntersectionObserver = class extends Real {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        let waiting: IntersectionObserverEntry[] = [];
        super((entries, observer) => {
          if (waiting.length === 0) {
            setTimeout(() => {
              const all = waiting;
              waiting = [];
              callback(all, observer);
            }, 400);
          }
          waiting.push(...entries);
        }, options);
      }
    };
  });
  await page.setViewportSize({ width: 390, height: 560 });
  const changes = new FakeChanges([changed('README.md')], { workspace: { tried: null } });
  const conversation = changes.conversation(askedInWorkspace({ run: withShop(), message: { content: 'A long text.\n\n'.repeat(40) } }));
  const all = around(conversation);
  all.project = projectHere();
  await changes.serve(page);
  await openWith(page, all, conversation);
  const next = button(page, /1 file to look at$/);
  await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
  await expect(next).toBeVisible();
  // To the card and back again, each on screen for a moment.
  await page.locator('.feed-container').evaluate(async (feed) => {
    const drawn = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    feed.scrollTo(0, feed.scrollHeight);
    await drawn();
    feed.scrollTo(0, 0);
    await drawn();
  });
  await page.waitForTimeout(600);
  await expect(next).toBeVisible();
});

test('the card finds a folder that is on the list again', async ({ page }) => {
  const changes = new FakeChanges([changed('README.md')], { workspace: { tried: null }, blocked: 'folder_missing' });
  const conversation = changes.conversation(askedInWorkspace({ run: withShop() }));
  const all = around(conversation);
  const folders = all.folders;
  all.folders = folders.filter(({ id }) => id !== SHOP.id);
  all.project = projectHere();
  let asked = Date.now();
  page.on('request', (request) => {
    if (request.url().endsWith('/changes')) asked = Date.now();
  });
  await changes.serve(page);
  await openWith(page, all, conversation);
  await expect(page.getByText('“shop” was not found on the Mac.')).toBeVisible();
  // Nobody asks for the changes any more just because the page was opened.
  await expect.poll(() => Date.now() - asked).toBeGreaterThan(1_500);
  all.folders = folders;
  changes.update('set-1', { blocked: null });
  await openAccess(page);
  await expect(page.getByText('“shop” was not found on the Mac.')).toHaveCount(0);
});

test('why an AI had no part in the workspace stays at its answer', async ({ page }) => {
  const words = 'Antigravity answers without the workspace. “shop” is in it, and you have not let Antigravity read files.';
  const conversation = askedInWorkspace({
    run: { selectedAgents: ['antigravity'], configSnapshot: { ...allowed(), withoutMachine: { antigravity: words } } }, message: { agentId: 'antigravity' },
  });
  const all = around(conversation);
  all.project = projectHere({ look: look() });
  await openWith(page, all, conversation);
  await expect(page.locator('.message-card').last()).toContainText(words);
  await emit(page, 'run.notice', { message: words });
  await emit(page, 'run.notice', { message: 'And this is new.' });
  await expect(page.locator('.toast-item')).toHaveText(['And this is new.']);
});
