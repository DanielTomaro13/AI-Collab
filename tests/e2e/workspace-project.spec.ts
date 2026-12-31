import { expect, test, type Locator, type Page } from '@playwright/test';
import type { AccessOverview } from '../../src/shared/access.js';
import type { ChangeSet, Tried } from '../../src/shared/changes.js';
import { projectMissingWords, type ProjectLook, type ProjectMissing } from '../../src/shared/machines.js';
import type { ThreadRecord } from '../../src/shared/types.js';
import { formatMoment } from '../../src/shared/wording.js';
import { aisSheet } from './ais.js';
import { FakeChanges, type FakeFile } from './change-fakes.js';
import { FakeConnections, fakeConnection } from './connection-fakes.js';
import { AT_LOCALHOST, FakeProject, openWith, projectHere, SHOP, someOffer, withShop } from './fakes-project.js';
import { fakeStep, someSteps } from './fakes-machines.js';
import { fakeMessage, RUN_ID, THREAD_ID, type FakeConversation } from './fakes.js';
import { allowed, askedInWorkspace, misfitsIn, workingInWorkspace } from './workspaces.js';

/** A copy of a folder in the workspace: every sentence and every button of it, on a phone and on a large screen. */
test.use(AT_LOCALHOST);

const sheet = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });
const choice = (page: Page) => sheet(page).getByRole('region', { name: 'Project in the workspace' });
const answer = (page: Page) => page.locator('.message-card').last();
const found = (page: Page) => page.getByRole('region', { name: '“shop” in the workspace' });
const onMac = (at: Page | Locator) => at.getByRole('region', { name: '“shop” on your Mac' });
const button = (at: Page | Locator, name: string | RegExp) => at.getByRole('button', { name });
const PROJECT = `/api/threads/${THREAD_ID}/project`;
const look = (more: Partial<ProjectLook> = {}): ProjectLook => ({ stays: [], moreStay: 0, ignored: 0, held: [], notTaken: 0, isMostGone: false, ...more });

async function openAccess(page: Page): Promise<Locator> {
  await page.locator('.access-chip').click();
  await expect(sheet(page)).toBeVisible();
  return choice(page);
}

/** Nothing sticks out and everything can be hit, also in a small window with large text. */
async function fitsEverywhere(page: Page, part: Locator): Promise<void> {
  expect(await misfitsIn(part)).toEqual([]);
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height });
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  expect(await misfitsIn(part)).toEqual([]);
  await page.evaluate(() => (document.documentElement.style.fontSize = ''));
  await page.setViewportSize({ width, height });
}

/** Everything around a conversation with the workspace on. */
function around(conversation: FakeConversation, connections?: FakeConnections): FakeProject {
  return new FakeProject(conversation, connections).switchOn({}, { state: 'awake' });
}

/** What a tap sent about the project, in the order of the taps. */
const sentOf = (all: FakeProject) => all.sent.filter(({ what }) => what.includes('/project'));

for (const size of ['phone', 'desktop'] as const) {
  test.describe(`on a ${size}`, () => {
    if (size === 'desktop') test.use({ viewport: { width: 1280, height: 860 } });
    // One large screen is like another.
    test.beforeEach(({ page: _page }, info) => test.skip(size === 'desktop' && info.project.name === 'Pixel 7'));

    test('a folder goes in with the face of the owner, and out again', async ({ page }) => {
      const conversation = askedInWorkspace();
      const connections = new FakeConnections({ connections: [fakeConnection()] });
      // None is on where the workspace is.
      connections.isOnHere.clear();
      const all = around(conversation, connections);
      all.offer = someOffer({ without: ['antigravity'] });
      await openWith(page, all, conversation);
      const key = await all.letDeviceSayYes(page);
      await page.reload();
      const at = await openAccess(page);
      await expect(at).toContainText('A copy goes into the workspace. Your folder stays as it is. Nothing gets back into it without your yes.');
      await expect(sheet(page).getByText('Connections', { exact: true })).toBeVisible();
      await expect(sheet(page).getByText('Not together with the workspace.')).toBeVisible();
      await expect(sheet(page).getByText('Project folder', { exact: true })).toHaveCount(0);
      await expect(at.getByRole('radio', { name: 'None' })).toBeChecked();
      await expect(at.getByRole('radio', { name: 'old site' })).toBeDisabled();

      await at.getByRole('radio', { name: 'shop' }).check();
      const asked = at.getByRole('group', { name: 'Put a copy of “shop” in?' });
      await expect(asked).toBeVisible();
      await expect(asked).toContainText('412 files, 8.3 MB. The workspace has the internet, so what is in the copy could leave.');
      await expect(asked).toContainText('Goes along: 3 files that the Finder hides, such as .github/workflows/test.yml.');
      await button(asked, 'Show these').click();
      await expect(asked.getByText('.vscode/settings.json')).toBeVisible();
      await expect(asked).toContainText('Stays out: 3 files that may hold passwords or keys, node_modules, 2 links.');
      await expect(asked).toContainText('The app finds common kinds of keys, not every one.');
      await expect(asked).toContainText('Antigravity answers without the workspace then. You have not let it read files.');
      const pictures = asked.getByRole('checkbox', { name: 'Pictures, fonts and sounds too: 38 files, 12 MB. The app cannot look inside those.' });
      await expect(pictures).not.toBeChecked();
      await expect(asked.getByText('.env', { exact: true })).toHaveCount(0);
      await button(asked, 'Show them').click();
      await expect(asked.getByText('.env', { exact: true })).toBeVisible();
      await expect(asked.getByText('There is a password or key in it.')).toBeVisible();
      await fitsEverywhere(page, at);
      expect(sentOf(all)).toEqual([]);

      // The owner turns away from the device.
      await key.confirm(false);
      await button(asked, /^Yes, with /).click();
      await expect(at.getByRole('alert')).toContainText('“shop” stays out');
      expect(sentOf(all)).toEqual([]);
      await key.confirm(true);
      await button(asked, 'Not now').click();
      await expect(at.getByRole('radio', { name: 'None' })).toBeChecked();
      expect(sentOf(all)).toEqual([]);

      await at.getByRole('radio', { name: 'shop' }).check();
      await button(asked, /^Yes, with /).click();
      await expect(at).toContainText('Goes in with your next question.');
      const proof = { clientData: expect.any(String), authData: expect.any(String), signature: expect.any(String) };
      expect(sentOf(all)).toEqual([{ what: `POST ${PROJECT}`, body: { project: 'shop-id', media: false, suggests: false, proof } }]);
      const suggests = at.getByRole('switch', { name: 'Suggest file changes' });
      await expect(suggests).toHaveAttribute('aria-checked', 'false');
      await expect(at).toContainText('When an answer ends, you see every changed file and decide.');
      await suggests.click();
      await expect(suggests).toHaveAttribute('aria-checked', 'true');
      expect(sentOf(all).at(-1)).toEqual({ what: `PATCH ${PROJECT}`, body: { suggests: true } });

      const putIn = { at: Date.now() - 60_000, files: 412 };
      all.hasMoments = true;
      await all.stands(page, { state: 'in', putIn, inside: 'shop' });
      await expect(at).toContainText(`In since ${formatMoment(putIn.at)} · 412 files.`);
      await button(at, 'Take it out').click();
      const second = at.getByRole('group', { name: 'Take “shop” out?' });
      await expect(second).toContainText(
        'Changes that are only in the workspace are gone. Your folder on the Mac stays as it is. The moments you can go back to still hold the copy. Start fresh deletes them too.',
      );
      await expect(second).not.toContainText('The answer that is being written stops.');
      await fitsEverywhere(page, at);
      await button(second, 'Not now').click();
      await expect(button(at, 'Take it out')).toBeFocused();
      await button(at, 'Take it out').click();
      await button(second, 'Yes, take it out').click();
      await expect(at.getByText('“shop” is out. What was said here stays.')).toBeFocused();
      expect(sentOf(all).at(-1)).toEqual({ what: `DELETE ${PROJECT}`, body: null });
      await expect(at.getByRole('radio', { name: 'None' })).toBeChecked();
    });

    test('why a folder cannot go in', async ({ page }) => {
      const conversation = askedInWorkspace();
      const all = around(conversation);
      const noPictures = { files: 0, bytes: 0 };
      all.offer = someOffer({ no: 'too_large', challenges: null });
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await all.serve(page);
      await page.route('**/project/look?**', async (route) => {
        await held;
        return route.fallback();
      });
      await openWith(page, all, conversation);
      const at = await openAccess(page);
      await at.getByRole('radio', { name: 'shop' }).check();
      await expect(at.getByRole('status')).toHaveText('Looking at “shop”…');
      release();
      await expect(at).toContainText('“shop” is too large. At most 20,000 files and 200 MB go in. Add a part of it on your Mac: npm run projects -- add <folder>');
      await fitsEverywhere(page, at);
      await expect(button(at, /^Yes/)).toHaveCount(0);

      await at.getByRole('radio', { name: 'None' }).check();
      all.offer = someOffer({ no: 'nothing', files: 0, media: noPictures, leftOut: { files: [{ path: '.env', why: 'secret_name' }], counts: { secret_name: 14 } }, challenges: null });
      await at.getByRole('radio', { name: 'shop' }).check();
      await expect(at).toContainText('Nothing in “shop” can go in. All 14 files stay out.');
      await button(at, 'Show them').click();
      await expect(at.getByText('.env', { exact: true })).toBeVisible();
      await expect(button(at, /^Yes/)).toHaveCount(0);
      expect(sentOf(all)).toEqual([]);
    });

    test('what changed on the Mac goes in after a tap, above the message box and in the sheet', async ({ page }) => {
      const conversation = askedInWorkspace({ run: withShop() });
      const all = around(conversation);
      all.project = projectHere({ onMac: { changed: 3, both: ['src/cart.ts', 'src/tax.ts'] } });
      await openWith(page, all, conversation);
      const dock = onMac(page.locator('main, .app-shell, body').first());
      await expect(dock).toContainText('3 files changed on your Mac since the copy went in.');
      await expect(dock).toContainText('src/cart.ts was changed on your Mac and in the workspace. It stays as the AI has it.');
      await expect(dock).not.toContainText('src/tax.ts');
      await fitsEverywhere(page, dock);
      expect(sentOf(all)).toEqual([]);

      await button(dock, 'Bring them in').click();
      await expect(dock).toContainText('What has changed until then goes in with your next question.');
      expect(sentOf(all)).toEqual([{ what: `PATCH ${PROJECT}`, body: { bring: true } }]);
      await button(dock, 'Not after all').click();
      await expect(dock).toContainText('3 files changed on your Mac since the copy went in.');
      expect(sentOf(all).at(-1)!.body).toEqual({ bring: false });

      await button(dock, 'and 1 more').click();
      const inSheet = onMac(choice(page));
      await expect(inSheet).toContainText('src/tax.ts was changed on your Mac and in the workspace.');
      await button(inSheet, 'Take the one from the Mac: src/tax.ts').click();
      const second = inSheet.getByRole('group', { name: 'What the AI changed in it is gone. Take it?' });
      await fitsEverywhere(page, inSheet);
      expect(sentOf(all)).toHaveLength(2);
      await button(second, 'Yes, take it').click();
      await expect(inSheet).toContainText('src/tax.ts from your Mac goes in with your next question.');
      expect(sentOf(all).at(-1)!.body).toEqual({ over: ['src/tax.ts'] });
    });

    test('while a question is answered, and the notes that stay', async ({ page }) => {
      const conversation = workingInWorkspace();
      conversation.runs[0] = { ...conversation.runs[0]!, ...withShop() };
      const all = new FakeProject(conversation).switchOn({}, { state: 'working', work: { agent: 'claude', since: Date.now() - 4_000, why: 'Putting in a copy of “shop”…' } });
      const notes = [
        'In: 412 files of “shop”. Left out: 3 that may hold passwords or keys, `node_modules`, 2 links.', 'Brought in from your Mac: `src/price.ts`, `src/tax.ts`. Deleted: `old.ts`.',
        'The answer works with the older copy. 3 files changed on your Mac since then.', 'Most of “shop” is not on your Mac just now, so nothing was brought in.',
      ];
      all.answers = { 'draft-s1': { steps: [], made: [], sentBytes: null, project: { name: 'shop', files: 412, notes } } };
      all.project = projectHere({ state: 'wanted', putIn: undefined });
      await openWith(page, all, conversation);
      await expect(answer(page).locator('.machine-why')).toHaveText('Putting in a copy of “shop”…');
      all.machines[0]!.work = { agent: 'claude', since: Date.now() - 4_000, why: 'Bringing in 3 files…' };
      await all.tell(page);
      await expect(answer(page).locator('.machine-why')).toHaveText('Bringing in 3 files…');

      const at = await openAccess(page);
      await all.stands(page, { state: 'in', putIn: { at: Date.now(), files: 412 } });
      await button(at, 'Take it out').click();
      await expect(at.getByRole('group', { name: 'Take “shop” out?' })).toContainText('The answer that is being written stops.');

      conversation.runs[0] = { ...conversation.runs[0]!, status: 'completed', finishedAt: Date.now() };
      conversation.messages[1] = { ...conversation.messages[1]!, status: 'completed', content: 'It is done.' };
      await page.reload();
      await expect(answer(page).locator('.project-notes p')).toHaveText(notes.map((note) => note.replaceAll('`', '')));
      await fitsEverywhere(page, answer(page));
    });

    test('it did not go in, so nothing was asked, and each has its ways out', async ({ page }) => {
      const conversation = askedInWorkspace({ run: { ...withShop(), status: 'failed' }, message: { status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: '', content: '' } });
      const all = around(conversation);
      const WAYS: [ProjectMissing, string, Partial<Parameters<typeof projectHere>[0]>][] = [
        ['too_many_files', '“shop” did not go in. It has more than 20,000 files now.', { state: 'wanted', putIn: undefined }],
        ['gone', '“shop” was not found on your Mac, so it did not go in.', { state: 'wanted', putIn: undefined }],
        ['full', 'The workspace is full, so “shop” did not go in.', { state: 'wanted', putIn: undefined }],
        ['failed', '“shop” could not be put in.', { state: 'wanted', putIn: undefined }],
        ['lost', 'The workspace is new, so “shop” is not in it any more.', { state: 'lost', putIn: undefined }],
      ];
      let isServed = false;
      for (const [why, words, stands] of WAYS) {
        conversation.messages[1] = { ...conversation.messages[1]!, errorDetail: projectMissingWords('shop', why) };
        all.project = projectHere(stands);
        if (isServed) await page.reload();
        else await openWith(page, all, conversation);
        isServed = true;
        // The first sentence stands above the others.
        for (const sentence of [...words.split(/(?<=\.) /), 'Nothing was asked.']) await expect(answer(page)).toContainText(sentence);
        await expect(answer(page).locator('.machine-buttons button, .error-box button').filter({ visible: true })).toHaveText(
          why === 'lost' ? ['Put it in again', 'Ask without the project'] : ['Ask without the project', 'Retry'],
        );
      }
      await fitsEverywhere(page, answer(page));
      await button(answer(page), 'Ask without the project').click();
      await expect.poll(() => all.sent.at(-1)).toEqual({ what: `POST /api/runs/${RUN_ID}/again`, body: { withoutProject: true } });
      const retried = page.waitForRequest((request) => request.url().endsWith('/retry'));
      await page.route('**/retry', (route) => route.fulfill({ status: 202, json: { ok: true } }));
      await button(answer(page), 'Put it in again').click();
      await retried;
      expect(sentOf(all)).toEqual([{ what: `PATCH ${PROJECT}`, body: { putAgain: true } }]);
    });

    test('below the answer stands what does not come back by itself', async ({ page }) => {
      const conversation = askedInWorkspace({ run: withShop() });
      const all = around(conversation);
      const stay = (path: string, why: ProjectLook['stays'][number]['why'], isNew = true) => ({ path, why, isNew });
      all.noChanges = ['grok'];
      all.project = projectHere({
        look: look({
          stays: [stay('img/a.png', 'not_text'), stay('img/b.png', 'not_text'), stay('img/c.png', 'not_text'), stay('.github/workflows/ci.yml', 'protected', false), stay('data.csv', 'too_big'), stay('big.csv', 'too_big')],
          moreStay: 11, ignored: 214, held: [{ agent: 'grok', files: 2, why: 'agent' }], notTaken: 2,
          tooMany: { files: 412, groups: [{ folder: 'src', files: 120 }, { folder: 'tests', files: 84 }, { folder: 'assets', files: 204 }, { folder: '', files: 4 }] },
        }),
      });
      await openWith(page, all, conversation);
      const at = found(page);
      for (const words of [
        '3 pictures are new. Save them one by one.', '.github/workflows/ci.yml can only be changed by you.', 'data.csv stayed in the workspace. It is too big.',
        '214 files that Git ignores stayed there.', 'Grok changed 2 files in the workspace. You have not let it suggest changes, so they stay there.',
        '2 changes that you did not take are still in the workspace.', '412 files changed. At most 300 go into one look. Choose a part:',
      ]) await expect(at).toContainText(words);
      await expect(at).not.toContainText('was not looked at yet');
      await expect(at).not.toContainText('big.csv');
      await fitsEverywhere(page, at);
      await button(at, 'and 12 more').click();
      await expect(at).toContainText('big.csv stayed in the workspace.');
      await expect(at).toContainText('and 11 more');
      const saved = page.waitForRequest((request) => request.url().includes('/file') && request.url().includes('a.png'));
      await button(at, 'Save img/a.png').click();
      expect(new URL((await saved).url()).search).toContain(encodeURIComponent('shop/img/a.png'));
      expect(sentOf(all)).toEqual([]);

      await expect(at.getByRole('checkbox')).toHaveCount(4);
      await at.getByRole('checkbox', { name: 'src 120' }).check();
      await at.getByRole('checkbox', { name: 'assets 204' }).check();
      await expect(button(at, 'Look at these')).toBeDisabled();
      await at.getByRole('checkbox', { name: 'assets 204' }).uncheck();
      await at.getByRole('checkbox', { name: 'At the top 4' }).check();
      all.finds = { look: look({ notTaken: 2 }) };
      await button(at, 'Look at these').click();
      await expect(at).not.toContainText('Choose a part');
      expect(sentOf(all)).toEqual([{ what: `PATCH ${PROJECT}`, body: { part: ['src', ''] } }, { what: `POST ${PROJECT}/find`, body: {} }]);
      await button(at, 'Show them again').click();
      await expect.poll(() => sentOf(all).slice(2)).toEqual([{ what: `PATCH ${PROJECT}`, body: { again: true } }, { what: `POST ${PROJECT}/find`, body: {} }]);
    });

    test('it was not looked at, or may not be suggested, or most of it is gone', async ({ page }) => {
      const conversation = askedInWorkspace({ run: withShop() });
      const all = around(conversation);
      all.project = projectHere({ isUnseen: true });
      await openWith(page, all, conversation);
      const at = found(page);
      await expect(at).toContainText('What changed in “shop” was not looked at yet.');
      expect(sentOf(all)).toEqual([]);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route('**/project/find', async (route) => {
        await held;
        return route.fallback();
      });
      await button(at, 'Look for changes now').click();
      await expect(button(at, 'Looking for changes…')).toBeDisabled();
      release();
      await expect(at.getByRole('status')).toHaveText('Nothing new to look at.');

      await all.stands(page, { suggests: false, look: look({ held: [{ agent: 'claude', files: 2, why: 'off' }] }) });
      await expect(at).toContainText('2 files changed in the workspace. They stay there, because Suggest file changes is off.');
      // Switched on, nobody has looked yet.
      await all.stands(page, { suggests: true });
      await expect(at).toContainText('What changed in “shop” was not looked at yet.');

      await all.stands(page, { look: look({ isMostGone: true }) });
      await expect(at).toContainText('Most of “shop” is gone in the workspace, so nothing is suggested.');
      await button(at, 'Put it in again').click();
      await expect.poll(() => sentOf(all).at(-1)).toEqual({ what: `PATCH ${PROJECT}`, body: { putAgain: true } });
      await expect(found(page)).toHaveCount(0);

      all.noChanges = ['claude'];
      all.project = projectHere({ look: look({ held: [{ agent: 'claude', files: 1, why: 'agent' }] }) });
      await page.reload();
      await expect(at).toContainText('Claude changed 1 file in the workspace. You have not let it suggest changes, so it stays there.');
      await button(at, 'Change this under Your AIs').click();
      await expect(aisSheet(page)).toBeVisible();
    });

    test('the changes: a report without a tick, and three groups', async ({ page }) => {
      const at = Date.now() - 60_000;
      const tried = (more: Partial<Tried>): Tried => ({ command: 'npm test', end: 'well', code: 0, at, isAfter: true, others: 0, ...more });
      const REPORTS: [Tried | null, string][] = [
        [tried({ others: 2 }), `The workspace reports: npm test ended well at ${formatMoment(at)}, after the last change. It ran with 2 files that are not in this list.`],
        [tried({ end: 'error', code: 1 }), `The workspace reports: npm test ended with error 1 at ${formatMoment(at)}.`],
        [tried({ command: 'npm test | tail -20', end: 'unknown', code: null }), `The workspace reports: npm test | tail -20 ran at ${formatMoment(at)}. How the test itself ended is not known.`],
        [tried({ isAfter: false }), 'Not tried since the last change.'],
        [null, 'Not tried.'],
      ];
      const file = (path: string, more: Partial<FakeFile> = {}): FakeFile => ({ path, before: 'old\n', after: 'new\n', ...more });
      const changes = new FakeChanges(
        [file('package-lock.json'), file('src/cart.ts'), file('package.json', { marks: ['starts_programs'] }), file('web/yarn.lock', { marks: ['new_address'] })],
        { workspace: { tried: null } } satisfies Partial<ChangeSet>,
      );
      const conversation = changes.conversation(askedInWorkspace({ run: withShop() }));
      const all = around(conversation);
      all.project = projectHere();
      await changes.serve(page);
      let isServed = false;
      const dialog = page.locator('dialog.changes-dialog');
      const report = dialog.locator('.changes-untested');
      for (const [one, words] of REPORTS) {
        changes.update('set-1', { workspace: { tried: one } });
        if (isServed) await page.reload();
        else await openWith(page, all, conversation);
        isServed = true;
        await button(page, 'Look at the changes').click();
        await expect(report).toHaveText(words);
        // Nobody has proved it, so there is neither a tick nor the colour of one.
        await expect(report.locator('svg, img')).toHaveCount(0);
        const [r, g, b] = (await report.evaluate((el) => getComputedStyle(el).color)).match(/\d+/g)!.map(Number) as [number, number, number];
        expect(g).toBeLessThanOrEqual(Math.max(r, b));
      }
      await expect(dialog).not.toContainText('Nobody has run or tested this.');
      await expect(dialog.getByRole('heading', { level: 3 })).toHaveText(['Look at these closely', 'The other files', 'Made by tools']);
      await expect(dialog).toContainText('These were written by a computer that reads the internet.');
      await expect(dialog.locator('.change-list-row')).toContainText([/package\.json/, /yarn\.lock.*Loads from a new address\./s, /cart\.ts/, /package-lock\.json/]);
      await fitsEverywhere(page, dialog);

      // Each has to be opened, those that a tool has written as well.
      await button(page, 'Start with the first file').click();
      for (const name of ['package.json', 'web/yarn.lock', 'src/cart.ts']) {
        await expect(dialog.getByRole('heading', { name })).toBeFocused();
        await button(dialog, 'Good').click();
      }
      await expect(dialog.getByRole('heading', { name: 'package-lock.json' })).toBeFocused();
      await button(dialog, 'All files').click();
      await expect(dialog).toContainText('3 of 4 files looked at');
      await expect(dialog).toContainText('1 file waits until you have looked at it.');
      await button(dialog, 'Apply 3 files to “shop”').click();
      await button(dialog, 'Yes, apply 3 files').click();
      await expect.poll(() => changes.applied.flat().map(({ path }) => path).toSorted()).toEqual(['package.json', 'src/cart.ts', 'web/yarn.lock']);
    });
  });
}

test('a new conversation takes the folder along with its first question', async ({ page }) => {
  const conversation = askedInWorkspace();
  const all = around(conversation);
  const created: unknown[] = [];
  let isOver = true;
  await all.serve(page);
  await page.route(/\/api\/threads$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    created.push(route.request().postDataJSON());
    if (isOver) {
      return route.fulfill({
        status: 403, json: { error: { code: 'FORBIDDEN', message: '“shop” stays out until you say yes to it once more.', problem: 'switch_on_again', retryable: false } },
      });
    }
    const thread: ThreadRecord = { ...conversation.thread, id: THREAD_ID };
    return route.fulfill({ status: 201, json: { thread } });
  });
  await page.goto('/');
  await all.letDeviceSayYes(page);
  await page.reload();
  const put = async () => {
    const at = await openAccess(page);
    const isOn = sheet(page).getByRole('switch', { name: 'Workspace' });
    if ((await isOn.getAttribute('aria-checked')) === 'false') await isOn.click();
    await at.getByRole('radio', { name: 'shop' }).check();
    await at.getByRole('checkbox').check();
    await button(at, /^Yes, with /).click();
    await expect(at).toContainText('Goes in with your next question.');
    await at.getByRole('switch', { name: 'Suggest file changes' }).click();
    await button(sheet(page), 'Done').click();
  };
  await put();
  expect(sentOf(all).at(-1)).toMatchObject({ what: 'POST /api/new-thread/project', body: { project: 'shop-id', media: true } });
  const ask = async () => {
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('Change the prices.');
    await button(page, 'Send prompt').click();
  };
  await ask();
  await expect(page.getByText('“shop” stays out until you say yes to it once more.')).toBeVisible();
  const machine = { knowsYou: false, project: { project: 'shop-id', media: true, suggests: true } };
  expect(created).toEqual([expect.objectContaining({ machine })]);
  // What was signed is over, so it does not go along by itself.
  const at = await openAccess(page);
  await expect(at.getByRole('radio', { name: 'None' })).toBeChecked();
  await button(sheet(page), 'Done').click();
  isOver = false;
  await put();
  const opened = page.waitForRequest((request) => request.url().endsWith('/runs') && request.method() === 'POST');
  await page.route('**/runs', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'Not here.' } } }) : route.fallback()));
  await ask();
  await opened;
  expect(created.at(-1)).toMatchObject({ machine });
});

test('the whole way with the keys alone', async ({ page, browserName }) => {
  // In Safari the Tab key alone goes only to fields.
  const next = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
  const conversation = askedInWorkspace();
  const all = around(conversation);
  await openWith(page, all, conversation);
  await all.letDeviceSayYes(page);
  await page.reload();
  const at = await openAccess(page);
  const none = at.getByRole('radio', { name: 'None' });
  await none.focus();
  await page.keyboard.press('ArrowDown');
  await expect(at.getByRole('group', { name: 'Put a copy of “shop” in?' })).toBeVisible();
  // What happens is said, and the focus stays where the owner is.
  await expect(at.getByRole('radio', { name: 'shop' })).toBeFocused();
  const yes = button(at, /^Yes, with /);
  for (let i = 0; i < 10 && !(await yes.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press(next);
  await expect(yes).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(at).toContainText('Goes in with your next question.');
  await all.stands(page, { state: 'in', putIn: { at: Date.now(), files: 412 }, inside: 'shop' });
  await button(at, 'Take it out').focus();
  await page.keyboard.press('Enter');
  const second = at.getByRole('group', { name: 'Take “shop” out?' });
  await expect(second).toBeFocused();
  await expect(button(second, 'Yes, take it out')).toBeEnabled();
  await page.keyboard.press(next);
  await page.keyboard.press(next);
  await page.keyboard.press('Enter');
  await expect(at.getByText('“shop” is out. What was said here stays.')).toBeFocused();
});

test('a device that cannot say yes is set up first', async ({ page }) => {
  const conversation = askedInWorkspace();
  const all = around(conversation);
  await openWith(page, all, conversation);
  const at = await openAccess(page);
  await at.getByRole('radio', { name: 'shop' }).check();
  await button(at, /^Yes, with /).click();
  await expect(at).toContainText('First let this device say yes.');
  expect(sentOf(all)).toEqual([]);
  await button(at, 'Set this device up').click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.locator('dialog[open]')).toContainText(/say yes|Connections/);
});

test('whoever may not read files answers without the workspace, and that is said', async ({ page }) => {
  const conversation = askedInWorkspace({ thread: { defaultAgents: ['grok'] } });
  const all = around(conversation);
  all.noFiles = ['grok'];
  all.project = projectHere();
  await openWith(page, all, conversation);
  await button(page, /^Mode: /).click();
  await page.locator('dialog[open] .option-card').filter({ has: page.getByText(/^Ask Selected/) }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: /^(Done|Close)$/ }).first().click();
  // Several side by side never use it, so nobody is left out there.
  const at = await openAccess(page);
  await expect(sheet(page)).toContainText('To use the workspace, ask one AI or a Relay.');
  await expect(at).not.toContainText('Grok answers without');
  await button(sheet(page), 'Done').click();
  for (const name of ['Antigravity', 'Claude', 'ChatGPT']) await page.locator('button[aria-pressed=true]').filter({ hasText: name }).click();
  await openAccess(page);
  await expect(at).toContainText('Grok answers without the workspace. “shop” is in it, and you have not let Grok read files.');
  const gets = sheet(page).getByRole('region', { name: 'What each agent gets' }).getByRole('listitem').filter({ hasText: 'Grok' });
  await expect(gets).toContainText('Workspace: Not while it may not read files');
  // Nobody who is asked next works there, so the box takes only what an AI can read in the message itself.
  const files = page.locator('input.hidden-file-input');
  await expect(files).toHaveAttribute('accept', /image/);
  await all.stands(page, { state: 'out', putIn: undefined });
  await expect(at).toContainText('Grok answers without the workspace. “shop” was in it, and you have not let Grok read files. Start fresh lets it in.');
  await all.stands(page, null);
  await expect(files).not.toHaveAttribute('accept');
});

test('a folder that is closed for changes says how to open it', async ({ page }) => {
  const conversation = askedInWorkspace();
  const all = around(conversation);
  all.folders = [{ ...SHOP, changes: false }];
  all.project = projectHere();
  await openWith(page, all, conversation);
  const at = await openAccess(page);
  const suggests = at.getByRole('switch', { name: 'Suggest file changes' });
  await expect(suggests).toBeDisabled();
  await expect(suggests).toHaveAttribute('aria-checked', 'false');
  await expect(at).toContainText('Allow it on the Mac first:');
  // Done on the Mac, and back to the phone.
  all.folders = [SHOP];
  await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
  await expect(suggests).toBeEnabled();
  await expect(at).not.toContainText('Allow it on the Mac first:');
});

test('the project was taken out while an answer was written, and what a stopped one changed stays', async ({ page }) => {
  const conversation = askedInWorkspace({ run: withShop(), message: { status: 'aborted' } });
  conversation.messages.push(fakeMessage({ id: 'draft-s2', content: 'It is done now.' }));
  const all = around(conversation);
  const project = { name: 'shop', files: 412, notes: [] };
  all.answers = {
    'draft-s1': { steps: someSteps(), made: [], sentBytes: null, project },
    'draft-s2': { steps: [fakeStep({ id: 'step-9' })], made: [], sentBytes: null, project },
  };
  all.project = projectHere();
  await openWith(page, all, conversation);
  await expect(page.getByText('What the stopped answer changed is still there.')).toHaveCount(1);
  await expect(answer(page)).toContainText('What the stopped answer changed is still there.');

  all.answers['draft-s2'] = { ...all.answers['draft-s2']!, endedBy: 'taken' };
  all.project = projectHere({ state: 'out', putIn: undefined });
  await page.reload();
  await expect(answer(page)).toContainText('You took “shop” out of the workspace.');
  await expect(page.getByText('What the stopped answer changed is still there.')).toHaveCount(0);
});

test('a workspace without a project looks as it did, and without a workspace there is no word of it', async ({ page }) => {
  const conversation = askedInWorkspace({ run: { configSnapshot: allowed() } });
  const all = new FakeProject(conversation);
  all.setup = null;
  await openWith(page, all, conversation);
  await openAccess(page).catch(() => {});
  await expect(sheet(page).getByText('Project folder', { exact: true })).toBeVisible();
  await expect(sheet(page)).not.toContainText(/workspace/i);
  const empty: AccessOverview['projects'] = [];
  all.setup = new FakeProject(conversation).setup;
  all.folders = empty;
  all.switchOn({}, { state: 'awake' });
  await page.reload();
  const at = await openAccess(page);
  await expect(at).toContainText('No folders yet. Add one on the Mac: npm run projects -- add <folder>');
  await expect(at.getByRole('radio')).toHaveCount(0);
  await expect(page.locator('.project-on-mac, .project-found, .project-notes')).toHaveCount(0);
  expect(all.sent).toEqual([]);
});
