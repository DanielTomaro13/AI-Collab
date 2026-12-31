import { expect, test, type Locator, type Page } from '@playwright/test';
import type { BackTo, MachineAnswer, MachineDetail, Moment } from '../../src/shared/machines.js';
import { formatMoment } from '../../src/shared/wording.js';
import { aiRow, aisSheet, openAis } from './ais.js';
import { fakeMade, FakeMachines, fakeMoment, someSteps } from './fakes-machines.js';
import { FakeProject, openWith, projectHere, withShop } from './fakes-project.js';
import { fakeMessage, openFake, type FakeConversation } from './fakes.js';
import { askedInWorkspace, misfitsIn } from './workspaces.js';

/** Going back to how a workspace was before an answer: every sentence and every button of it, on a phone and on a large screen. */

const MINUTE = 60_000;
const BACK = '/api/machines/m-1/back';
const TAKEN = 'Taken back. What it did in the workspace is not there any more.';
const button = (at: Page | Locator, name: string | RegExp) => at.getByRole('button', { name, exact: typeof name === 'string' });
const card = (page: Page, id = 'draft-s1') => page.locator(`.message-card[data-message-id="${id}"]`);
const asked = (at: Page | Locator, name: string) => at.getByRole('group', { name });
const time = (at: number): string => formatMoment(at, at);
const back = (more: Partial<BackTo & { canTryAgain: boolean }> = {}) => ({ at: Date.now() - 2 * MINUTE, answers: 3, steps: 27, canTryAgain: false, ...more });
const answered = (more: Partial<MachineAnswer> = {}): MachineAnswer => ({ steps: someSteps(), made: [fakeMade()], sentBytes: null, back: back(), ...more });
const backs = (all: FakeMachines) => all.sent.filter(({ what }) => what === `POST ${BACK}`).map(({ body }) => body);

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

/** A conversation whose one answer can be gone back from. */
async function open(page: Page, answer: Partial<MachineAnswer> = {}, conversation: FakeConversation = askedInWorkspace(), made: Partial<MachineDetail> = {}): Promise<FakeMachines> {
  const all = new FakeMachines(conversation).switchOn({}, made);
  all.answers = { 'draft-s1': answered(answer) };
  await all.serve(page);
  await openFake(page, conversation);
  return all;
}

async function openPage(page: Page): Promise<Locator> {
  await openAis(page);
  await aiRow(page, 'Workspaces').click();
  await aiRow(page, 'A price list as a PDF').click();
  return aisSheet(page);
}
const fold = (sheet: Locator) => sheet.locator('details', { has: sheet.page().locator('summary', { hasText: 'Go back' }) });

for (const size of ['phone', 'desktop'] as const) {
  test.describe(`on a ${size}`, () => {
    if (size === 'desktop') test.use({ viewport: { width: 1280, height: 860 } });
    // One large screen is like another.
    test.beforeEach(({ page: _page }, info) => test.skip(size === 'desktop' && info.project.name === 'Pixel 7'));

    test('goes back after a second tap, and undoes it', async ({ page }) => {
      const conversation = askedInWorkspace({ run: withShop() });
      const all = new FakeProject(conversation).switchOn();
      all.project = projectHere();
      all.add();
      const then = back({ canTryAgain: true, project: { name: 'shop', isAnew: true } });
      const film = fakeMade({ id: 'film', name: 'film.mp4', bytes: 340 * 1024 ** 2, isHere: false });
      all.answers = { 'draft-s1': answered({ back: then, made: [fakeMade(), film] }) };
      await openWith(page, all, conversation);
      const at = card(page);
      await expect(button(at, 'Let Grok try it')).toBeVisible();
      await button(at, 'Go back').click();
      const box = asked(at, 'Go back to before this answer?');
      await expect(box).toBeFocused();
      await expect(box).toContainText(`The workspace will be as it was at ${time(then.at)}. That takes back what 3 answers did in it since: 27 steps.`);
      await expect(box).toContainText('It does not take back what was sent out or done on the internet, the files under “Made for you”, and what is written in this conversation.');
      await expect(box).toContainText('What you applied to “shop” on your Mac stays applied. What waits for you on the card stays too. “shop” goes in anew with your next question.');
      await expect(box).toContainText('How it is now is kept, so you can undo this.');
      await expect(box.getByRole('button')).toHaveText(['Not now', 'Go back and try again', 'Go back']);
      await fitsEverywhere(page, at);
      expect(backs(all)).toEqual([]);

      await button(box, 'Not now').click();
      await expect(box).toHaveCount(0);
      await expect(button(at, 'Go back')).toBeFocused();
      expect(backs(all)).toEqual([]);

      let end!: () => void;
      const ends = new Promise<void>((resolve) => (end = resolve));
      await page.route(`**${BACK}`, async (route) => {
        await ends;
        await route.fallback();
      });
      await button(at, 'Go back').click();
      await button(box, 'Go back').click();
      await expect(at.getByRole('status').filter({ hasText: 'Going back…' })).toBeFocused();
      await expect(button(at, 'Go back')).toHaveCount(0);
      end();
      await expect(page.getByText(`The workspace is as it was at ${time(then.at)}.`)).toBeVisible();
      expect(backs(all)).toEqual([{ to: 'draft-s1' }]);
      await expect(at).toContainText(TAKEN);
      await expect(button(at, /try it$/)).toHaveCount(0);
      await expect(button(at, 'Go back')).toHaveCount(0);
      await expect(button(at, 'Save prices.pdf')).toBeVisible();
      await expect(button(at, 'Save film.mp4')).toHaveCount(0);
      await expect(at).toContainText('This file is not there any more.');
      // The keyboard goes on where the button was.
      await expect(button(at, 'Undo')).toBeFocused();
      await fitsEverywhere(page, at);

      await page.keyboard.press('Enter');
      const undo = asked(at, 'Undo going back?');
      await expect(undo).toContainText(/The workspace will be as it was at .+, before you went back\./);
      await expect(undo.getByRole('button')).toHaveText(['Not now', 'Undo']);
      await fitsEverywhere(page, at);
      expect(backs(all)).toHaveLength(1);
      await button(undo, 'Undo').click();
      await expect(page.getByText(/^Undone\. The workspace is as it was at .+\.$/)).toBeVisible();
      expect(backs(all)).toEqual([{ to: 'draft-s1' }, { undo: true }]);
      await expect(at).not.toContainText(TAKEN);
      await expect(button(at, 'Let Grok try it')).toBeVisible();
      await expect(button(at, 'Go back')).toBeFocused();
    });

    test('the page of a workspace lists the moments', async ({ page }) => {
      const conversation = askedInWorkspace({ run: withShop() });
      const all = new FakeProject(conversation).switchOn();
      all.project = projectHere();
      const list: Moment[] = [
        fakeMoment('draft-s1', 1, { title: 'Make a PDF of three pages out of these prices, with a page for each country.' }),
        fakeMoment('older', 9 * 24 * 60, { agent: 'grok', title: 'Look at my shop', answers: 2, steps: 34 }),
      ];
      all.add({ project: projectHere(), moments: { list, bytes: 2 * 1024 ** 3 } });
      all.answers = { 'draft-s1': answered() };
      await openWith(page, all, conversation);
      const sheet = await openPage(page);
      const at = fold(sheet);
      await expect(at.locator('summary')).toContainText(`2 moments, the last from ${time(list[0]!.at)}`);
      await expect(sheet).toContainText('The moments you can go back to take up to 2 GB more.');
      await expect(sheet).toContainText('What the app keeps to compare “shop” takes 8.6 MB.');
      await at.locator('summary').click();
      await expect(at.getByRole('listitem').nth(1)).toContainText('Before “Look at my shop”');
      await expect(at.getByRole('listitem').nth(1)).toContainText('Grok · ');
      await expect(at).toContainText('At most 5 are kept, for at most 14 days. If room runs out, the oldest goes first.');
      await expect(at).toContainText('If something in the workspace may have tricked an AI, do not go back. Start fresh.');
      await fitsEverywhere(page, sheet);
      await button(at, 'Go back: Before “Look at my shop”').click();
      const box = asked(at, 'Go back to before this answer?');
      await expect(box).toContainText('That takes back what 2 answers did in it since: 34 steps.');
      await expect(box.getByRole('button')).toHaveText(['Not now', 'Go back']);
      await fitsEverywhere(page, sheet);
      expect(backs(all)).toEqual([]);
      await button(box, 'Go back').click();
      await expect(at).toContainText(/You went back at .+\./);
      expect(backs(all)).toEqual([{ to: 'older' }]);
      await expect(at.getByRole('listitem')).toHaveCount(0);
      await button(at, 'Undo').click();
      await button(asked(at, 'Undo going back?'), 'Undo').click();
      await expect(at.getByRole('listitem')).toHaveCount(2);
      await expect(button(at, 'Undo')).toHaveCount(0);

      await button(sheet, 'Start fresh').click();
      const fresh = asked(sheet, 'Start fresh?');
      await expect(fresh).toContainText(
        'A new copy of “shop” goes in with your next question. Changes that are only in the workspace are gone. Those on the card stay. The moments you can go back to go too.',
      );
      await button(fresh, 'Not now').click();
      await button(sheet, 'Delete').click();
      await expect(asked(sheet, 'Delete this workspace?')).toContainText(
        'The copy of “shop” goes too. Your folder on the Mac stays as it is. The moments you can go back to go too.',
      );
      await button(sheet, 'Not now').click();
      await button(sheet, 'Start fresh').click();
      await button(fresh, 'Start fresh').click();
      await expect(at.locator('summary')).toContainText('Nothing yet');
      await expect(sheet).not.toContainText('take up to');
    });
  });
}

test('a question is asked again after it', async ({ page }) => {
  const all = await open(page, { back: back({ canTryAgain: true }) });
  await button(card(page), 'Go back').click();
  await button(card(page), 'Go back and try again').click();
  await expect(card(page)).toContainText(TAKEN);
  expect(backs(all)).toEqual([{ to: 'draft-s1', again: true }]);
  // The new run is on screen.
  await expect(button(page, /^Stop/).first()).toBeVisible();
});

test('when the question was not asked again, that is said', async ({ page }) => {
  const all = await open(page, { back: back({ canTryAgain: true }) });
  all.cannotAskAgain = true;
  await button(card(page), 'Go back').click();
  await button(card(page), 'Go back and try again').click();
  await expect(page.getByText(/^The workspace is as it was at .+\. The question was not asked again\. Send it once more\.$/)).toBeVisible();
});

test('a refusal is said, and nothing on screen is taken back', async ({ page }) => {
  const all = await open(page);
  all.notBack = 'Not enough room to keep how it is now, so nothing was changed. Make room on your Mac, or tap Start fresh.';
  await button(card(page), 'Go back').click();
  await button(card(page), 'Go back').click();
  await expect(page.getByText(all.notBack)).toBeVisible();
  await expect(card(page)).not.toContainText(TAKEN);
  await expect(button(card(page), 'Go back')).toBeFocused();
});

test('the keyboard goes on where the button was, also where the screen is drawn late', async ({ page }) => {
  // Safari may run a timer before React draws. Here it always does.
  await page.addInitScript(() => {
    const send = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...args: unknown[]) {
      setTimeout(() => Reflect.apply(send, this, args), 50);
    };
  });
  const all = await open(page);
  all.notBack = 'Not enough room to keep how it is now, so nothing was changed. Make room on your Mac, or tap Start fresh.';
  await button(card(page), 'Go back').click();
  await button(asked(card(page), 'Go back to before this answer?'), 'Go back').click();
  await expect(page.getByText(all.notBack)).toBeVisible();
  await expect(button(card(page), 'Go back')).toBeFocused();

  all.notBack = null;
  await button(card(page), 'Go back').click();
  await button(asked(card(page), 'Go back to before this answer?'), 'Go back').click();
  await expect(card(page)).toContainText(TAKEN);
  await expect(button(card(page), 'Undo')).toBeFocused();
});

test('it is not possible while an answer is written, and that is said at once', async ({ page }) => {
  const all = await open(page, {}, askedInWorkspace(), { state: 'working', work: { agent: 'claude', since: Date.now() - MINUTE, why: '' } });
  await button(card(page), 'Go back').click();
  await expect(page.getByText('An answer is being written. Stop it or wait for it.')).toBeVisible();
  await expect(asked(card(page), 'Go back to before this answer?')).toHaveCount(0);
  expect(backs(all)).toEqual([]);
});

test('it is not possible while the app looks for changes, and nobody is told of an answer', async ({ page }) => {
  // Then the Mac names no agent that is at work.
  const all = await open(page, {}, askedInWorkspace(), { state: 'working' });
  await button(card(page), 'Go back').click();
  await expect(page.getByText('The app is looking for changes in this workspace. Try again in a moment.')).toBeVisible();
  await expect(asked(card(page), 'Go back to before this answer?')).toHaveCount(0);
  expect(backs(all)).toEqual([]);
});

test('an answer that failed has it in its box, and a Relay goes back to before its question', async ({ page }) => {
  const conversation = askedInWorkspace({
    message: { status: 'error', content: '', errorCode: 'MACHINE_ENDED', errorDetail: 'You stopped the workspace. The files are still there.' }, run: { status: 'failed' },
  });
  await open(page, { endedBy: 'stopped', back: back({ isRelay: true }) }, conversation);
  const at = card(page);
  await expect(at.getByRole('alert').getByRole('button')).toHaveText(['Go on', 'Retry', 'Go back']);
  await expect(button(at, 'Go back')).toHaveCount(1);
  await button(at, 'Go back').click();
  const box = asked(at, 'Go back to before this question?');
  await fitsEverywhere(page, at);
  await button(box, 'Go back').click();
  await expect(at).toContainText(TAKEN);
  await expect(at.getByRole('alert').getByRole('button')).toHaveText(['Retry']);
  await expect(at.getByRole('alert')).not.toContainText('The files are still there.');
  await expect(button(at, 'Undo')).toBeFocused();
});

test('what was done on another device shows here too, and Undo is only at the newest answer', async ({ page }) => {
  const conversation = askedInWorkspace();
  conversation.messages.push(fakeMessage({ id: 'second', content: 'Now with the colours of the shop.' }));
  const all = await open(page, {}, conversation);
  all.answers.second = answered({ back: back({ answers: 1, steps: 4 }) });
  await page.reload();
  await expect(button(card(page, 'second'), 'Go back')).toBeVisible();
  await expect(button(card(page), 'Go back')).toHaveCount(0);

  all.answer(`POST ${BACK}`, { to: 'draft-s1' });
  await all.tell(page);
  for (const id of ['draft-s1', 'second']) await expect(card(page, id)).toContainText(TAKEN);
  await expect(button(card(page, 'second'), 'Undo')).toBeVisible();
  await expect(button(card(page), 'Undo')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /try it$/ })).toHaveCount(0);
});

test('why there is no way back stands in the details', async ({ page }) => {
  await open(page, { back: { why: 'no_room' } });
  const words = card(page).getByText('There was no room to keep how it was before this answer.');
  await expect(words).toBeHidden();
  await card(page).locator('summary', { hasText: 'In the workspace' }).click();
  await expect(words).toBeVisible();
  await expect(button(card(page), 'Go back')).toHaveCount(0);
});

test('where nothing is kept, nothing speaks of it', async ({ page }) => {
  await open(page, { back: undefined });
  await expect(button(card(page), /try it$/)).toBeVisible();
  await expect(card(page)).not.toContainText(/go back|taken back/i);
  const sheet = await openPage(page);
  await expect(sheet).toContainText('On your Mac');
  await expect(sheet).not.toContainText(/go back/i);
  await button(sheet, 'Delete').click();
  await expect(asked(sheet, 'Delete this workspace?')).not.toContainText(/go too|goes too/);
});
