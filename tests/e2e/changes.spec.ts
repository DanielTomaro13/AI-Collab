import { expect, test, type Locator, type Page } from '@playwright/test';
import type { AccessOverview } from '../../src/shared/access.js';
import type { ChangeSet } from '../../src/shared/changes.js';
import { aisSheet, openAi } from './ais.js';
import { CART, FakeChanges, HEBREW, HIDDEN, LONG, WIDE, thirtyFiles, type FakeFile } from './change-fakes.js';
import { PLAN, RUN_ID, emit, fakeRun, fakeWorkItems, openFake, teamConversation } from './fakes.js';
import { fakeWorkload } from './work-fakes.js';

const sheet = (page: Page) => page.locator('dialog.changes-dialog');
const card = (page: Page) => page.locator('.changes-card');
const button = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name });
const row = (page: Page, name: string) => sheet(page).locator('.change-list-row', { hasText: name });

const file = (path: string, rest: Partial<FakeFile> = {}): FakeFile => ({
  path,
  before: `old ${path}\n`,
  after: `new ${path}\n`,
  ...rest,
});

async function open(page: Page, files: FakeFile[], overrides: Partial<ChangeSet> = {}): Promise<FakeChanges> {
  const fake = new FakeChanges(files, overrides);
  await fake.serve(page);
  await openFake(page, fake.conversation());
  await expect(card(page).first()).toBeVisible();
  return fake;
}

const look = (page: Page) => button(page, 'Look at the changes').click();

test.describe('Changes that agents suggest', () => {
  test('the owner goes through the files, applies them with a second tap and takes them back', async ({ page }) => {
    const fake = await open(page, [CART, file('b.js'), file('c.js')]);
    await expect(card(page)).toContainText('3 files changed in a copy of “shop”');
    await expect(card(page)).toContainText('Nothing in your folder has changed yet.');
    await expect(card(page).getByRole('list', { name: 'Files per agent' })).toHaveText(/Claude 2.*Grok 1/);

    await look(page);
    await expect(sheet(page)).toContainText('Nobody has run or tested this.');
    await expect(sheet(page)).toContainText('0 of 3 files looked at');
    await expect(button(sheet(page), /^Apply/)).toHaveCount(0);

    await button(page, 'Start with the first file').click();
    await expect(sheet(page).getByRole('heading', { name: 'src/cart.js' })).toBeFocused();
    await expect(sheet(page)).toContainText('Grok: “Takes the discount off before tax.”');
    await expect(sheet(page)).toContainText('Checked by ChatGPT, nothing found.');
    await expect(sheet(page).locator('.change-block.removed')).toContainText('Before');
    await expect(sheet(page).locator('.change-block.added')).toContainText('After');
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'b.js' })).toBeFocused();
    await button(page, 'Leave out').click();
    await expect(sheet(page).getByRole('heading', { name: 'c.js' })).toBeFocused();
    await button(page, 'All files').click();

    await expect(sheet(page)).toContainText('2 of 3 files looked at');
    await expect(row(page, 'b.js')).toContainText('Left out');
    await expect(sheet(page)).toContainText('1 file waits until you have looked at it.');
    await button(sheet(page), 'Apply 1 file to “shop”').click();
    expect(fake.applied).toEqual([]);
    await expect(sheet(page)).toContainText('Programs that watch this folder use the new files at once.');
    await button(sheet(page), 'Yes, apply 1 file').click();
    await expect(sheet(page)).toBeHidden();
    expect(fake.applied).toEqual([[{ path: 'src/cart.js', digest: expect.any(String) }]]);

    const applied = card(page).filter({ hasText: 'Applied to “shop” at' });
    await expect(applied).toContainText('1 file');
    await expect(card(page).filter({ hasText: '2 files are still waiting' })).toBeVisible();
    await button(applied, 'Undo').click();
    await expect(applied).toContainText('Put 1 file back as it was before?');
    expect(fake.sets[0]!.status).toBe('applied');
    await button(applied, 'Yes, undo').click();
    await expect(card(page).filter({ hasText: 'Undone at' })).toContainText('is as it was before');
  });

  test('quick taps never say yes twice', async ({ page }) => {
    const fake = await open(page, [file('a.js'), file('b.js'), file('c.js')]);
    await look(page);
    await button(page, 'Start with the first file').click();
    const good = button(page, 'Good');
    await expect(good).toBeEnabled();
    const box = (await good.boundingBox())!;
    const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await page.mouse.click(...at);
    await page.mouse.click(...at);
    await page.mouse.click(...at);
    await expect(sheet(page).getByRole('heading', { name: 'b.js' })).toBeVisible();
    await page.waitForTimeout(200);
    expect(fake.looks.map((l) => l.path)).toEqual(['a.js']);

    await button(page, 'All files').click();
    await button(sheet(page), /^Apply 1 file/).dblclick();
    await expect(button(sheet(page), 'Yes, apply 1 file')).toBeEnabled();
    expect(fake.applied).toEqual([]);
  });

  test('an answer that the Mac could not save is taken back, and says so', async ({ page }) => {
    const fake = await open(page, [file('a.js'), file('b.js')]);
    let full = true;
    await page.route('**/api/changes/*/file', (route) =>
      full && route.request().method() === 'POST'
        ? route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'The disk of your Mac is full.' } } })
        : route.fallback(),
    );
    await look(page);
    await button(page, 'Start with the first file').click();
    await button(page, 'Good').click();
    await expect(page.getByText('The disk of your Mac is full.')).toBeVisible();
    await button(page, 'All files').click();
    await expect(sheet(page)).toContainText('0 of 2 files looked at');
    await expect(row(page, 'a.js')).not.toContainText('Good');
    await expect(button(sheet(page), /^Apply/)).toHaveCount(0);
    expect(fake.looks).toEqual([]);

    full = false;
    await row(page, 'a.js').click();
    await button(page, 'Good').click();
    await button(page, 'All files').click();
    await expect(sheet(page)).toContainText('1 of 2 files looked at');
    await expect(row(page, 'a.js')).toContainText('Good');
  });

  test('what was looked at survives a reload, and the review goes on there', async ({ page }) => {
    await open(page, [file('a.js'), file('b.js'), file('c.js'), file('d.js')]);
    await look(page);
    await button(page, 'Start with the first file').click();
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'b.js' })).toBeVisible();
    await button(page, 'Leave out').click();
    await expect(sheet(page).getByRole('heading', { name: 'c.js' })).toBeVisible();

    await page.reload();
    await expect(card(page)).toContainText('You said Good to 1 of 4.');
    await look(page);
    await expect(row(page, 'a.js')).toContainText('Good');
    await expect(row(page, 'b.js')).toContainText('Left out');
    await button(page, 'Go on: file 3 of 4').click();
    await expect(sheet(page).getByRole('heading', { name: 'c.js' })).toBeVisible();
  });

  test('a file that was opened from the list before can be read again on the way through', async ({ page }) => {
    await open(page, [file('a.js'), file('b.js'), file('c.js')]);
    await look(page);
    await row(page, 'b.js').click();
    await expect(sheet(page).locator('.change-block.added')).toContainText('new b.js');
    await button(page, 'All files').click();
    await button(page, 'Start with the first file').click();
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'b.js' })).toBeVisible();
    await expect(sheet(page).locator('.change-block.added')).toContainText('new b.js');
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'c.js' })).toBeVisible();
  });

  test('back goes from the file to the list and then to the conversation', async ({ page }) => {
    await open(page, [file('a.js'), file('b.js'), file('c.js')]);
    const url = page.url();
    await look(page);
    await button(page, 'Start with the first file').click();
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'b.js' })).toBeVisible();
    await page.goBack();
    await expect(sheet(page)).toContainText('1 of 3 files looked at');
    await page.goBack();
    await expect(sheet(page)).toBeHidden();
    expect(page.url()).toBe(url);

    // The Escape key goes the same way.
    await look(page);
    await button(page, 'Go on: file 2 of 3').click();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toContainText('1 of 3 files looked at');
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toBeHidden();
    await expect(button(page, 'Look at the changes')).toBeFocused();
  });

  test('gives the focus back to the button also where a tap gives it to the card', async ({ page }) => {
    await open(page, [file('a.js'), file('b.js')]);
    const opener = button(page, 'Look at the changes');
    await card(page).focus();
    await opener.evaluate((el: HTMLButtonElement) => el.click());
    await expect(sheet(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test('an open file says that it cannot be answered without the Mac', async ({ page }) => {
    await open(page, [file('a.js'), file('b.js')]);
    await look(page);
    await button(page, 'Start with the first file').click();
    await expect(button(sheet(page), 'Good')).toBeEnabled();
    await page.context().setOffline(true);
    await expect(sheet(page)).toContainText('Your Mac cannot be reached. You can go on when it can.');
    // Nothing else in the place of the answer, where a tap would look like one.
    await expect(sheet(page).locator('.changes-foot').getByRole('button')).toHaveCount(0);
    await page.context().setOffline(false);
    await expect(button(sheet(page), 'Good')).toBeEnabled();
  });

  test('after applying and undoing the card says it, and the keyboard goes on there', async ({ page }) => {
    await open(page, [file('a.js'), file('b.js')]);
    await look(page);
    await button(page, 'Start with the first file').click();
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'b.js' })).toBeVisible();
    await button(page, 'Good').click();
    await button(sheet(page), 'Apply 2 files to “shop”').click();
    await button(sheet(page), 'Yes, apply 2 files').click();
    await expect(card(page)).toBeFocused();
    await expect(card(page)).toHaveAccessibleName(/^Applied to “shop” at .* 2 files$/);
    // Nothing lies over the button at that moment.
    await button(card(page), 'Undo').click({ timeout: 1000 });
    await button(card(page), 'Yes, undo').click();
    await expect(card(page)).toContainText('These files in “shop” are as they were before.');
    await expect(card(page)).toBeFocused();
    await expect(page.locator('.toast-item')).toHaveCount(0);
  });

  test('the list goes on at the file that was open, and after the last answer at its top', async ({ page }) => {
    await open(page, Array.from({ length: 60 }, (_, i) => file(`page-${i + 10}.js`)));
    await look(page);
    await row(page, 'page-55.js').click();
    await button(page, 'All files').click();
    await expect(row(page, 'page-55.js')).toBeInViewport();
    await expect(sheet(page).locator('.changes-far p').first()).toBeFocused();
    await button(page, 'Close').click();
    await look(page);
    await expect(sheet(page)).toContainText('0 of 60 files looked at');
    await expect(row(page, 'page-10.js')).toBeInViewport();
  });

  test('the three answers fit on a small phone with very large text', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, [file('a.js')]);
    await look(page);
    for (const size of [16, 23, 26, 32]) {
      await page.evaluate((px) => (document.documentElement.style.fontSize = `${px}px`), size);
      for (const name of ['Leave out', 'Ask for a change', 'Good']) {
        await expect(button(sheet(page), name)).toBeInViewport({ ratio: 1 });
      }
    }
  });

  test('files that wait below the end of the screen are pointed out', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 560 });
    await open(page, [file('a.js'), file('b.js')]);
    const hint = button(page, '2 files to look at');
    await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
    await expect(hint).toBeVisible();
    await hint.click();
    await expect(button(page, 'Look at the changes')).toBeInViewport();
    await expect(hint).toHaveCount(0);
  });

  test('a deleted file says what became of it', async ({ page }) => {
    await open(page, [file('a.js'), file('old.js', { after: null })]);
    await look(page);
    await expect(row(page, 'old.js')).toContainText('Will be deleted');
    await button(page, 'Start with the first file').click();
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'old.js' })).toBeVisible();
    await button(page, 'Leave out').click();
    await expect(row(page, 'old.js')).toContainText('Stays as it is');
    await expect(row(page, 'old.js')).not.toContainText('Will be deleted');
    await row(page, 'old.js').click();
    await button(page, 'Good').click();
    await button(sheet(page), 'Apply 2 files to “shop”').click();
    await button(sheet(page), 'Yes, apply 2 files').click();
    await button(card(page), 'See what changed').click();
    await expect(row(page, 'old.js')).toContainText('Deleted');
    await expect(row(page, 'old.js')).not.toContainText('Will be deleted');
  });

  test('works with the keyboard alone', async ({ page, browserName }) => {
    // Safari goes to buttons only with this key.
    const next = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
    const fake = await open(page, [file('a.js'), file('b.js')]);
    await button(page, 'Look at the changes').focus();
    await page.keyboard.press('Enter');
    await button(page, 'Start with the first file').focus();
    await page.keyboard.press('Enter');
    for (const path of ['a.js', 'b.js']) {
      await expect(sheet(page).getByRole('heading', { name: path })).toBeFocused();
      await expect(button(page, 'Good')).toBeEnabled();
      for (let i = 0; i < 3; i += 1) await page.keyboard.press(next);
      await expect(button(page, 'Good')).toBeFocused();
      await page.keyboard.press('Enter');
    }
    await expect(sheet(page)).toContainText('You have looked at all 2 files.');
    await button(sheet(page), 'Apply 2 files to “shop”').focus();
    await page.keyboard.press('Enter');
    await expect(button(sheet(page), 'Yes, apply 2 files')).toBeEnabled();
    await page.keyboard.press(next);
    await page.keyboard.press(next);
    await page.keyboard.press('Enter');
    await expect(sheet(page)).toBeHidden();
    expect(fake.applied[0]).toHaveLength(2);
  });

  test('one file opens at once', async ({ page }) => {
    await open(page, [CART]);
    await look(page);
    await expect(sheet(page).getByRole('heading', { name: 'src/cart.js' })).toBeVisible();
    await expect(sheet(page)).toContainText('Good means that you want the file like this.');
    await page.goBack();
    await expect(sheet(page)).toContainText('0 of 1 file looked at');
    await page.goBack();
    await expect(sheet(page)).toBeHidden();
  });

  test('files that need a closer look come first, with the reason', async ({ page }) => {
    await open(page, thirtyFiles(), {
      notCopied: {
        files: [{ path: '.env', why: 'secret_name' }],
        counts: { secret_name: 1, not_text: 17 },
      },
    });
    await look(page);
    const close = sheet(page).getByRole('region', { name: 'Look at these closely' });
    await expect(close.getByRole('button')).toHaveCount(2);
    await expect(close).toContainText('Can start programs.');
    await expect(close).toContainText(
      'Grok found: Tax is taken twice. Claude changed the file after that. Nobody has checked it again.',
    );
    await expect(row(page, 'discount.js')).toContainText('New file');
    await expect(row(page, 'old-prices.js')).toContainText('Will be deleted');
    await expect(sheet(page)).toContainText('Moved here from a.js');
    await sheet(page).getByText('18 files are not in the copy').click();
    await expect(sheet(page)).toContainText('Files with this name often hold passwords or keys.');
    await expect(sheet(page)).toContainText('.env');
  });

  test('a long file is shown page by page, and only its end can be said Good to', async ({ page }) => {
    const fake = await open(page, [LONG, file('z.js')]);
    await look(page);
    await expect(sheet(page)).toContainText('3,001 lines added, 3,001 taken out');
    await expect(sheet(page)).toContainText('+3,000 −3,000');
    await button(page, 'Start with the first file').click();
    await expect(sheet(page)).toContainText('400 of 6,000 changed lines shown');
    // Old and new lines are there from the start, so that they can be compared.
    await expect(sheet(page).locator('.change-block.added .change-row')).toHaveCount(200);
    await expect(button(page, 'Good')).toHaveCount(0);
    for (let i = 2; i <= 15; i += 1) {
      await button(page, 'Show more').click();
      if (i < 15) await expect(sheet(page)).toContainText(`${(i * 400).toLocaleString('en')} of 6,000`);
    }
    await expect(sheet(page)).toContainText('End of the changes in this file');
    await expect(sheet(page).locator('.change-block.added .change-row')).toHaveCount(3000);
    expect(fake.looks).toEqual([]);
    await button(page, 'Good').click();
    await expect(sheet(page).getByRole('heading', { name: 'z.js' })).toBeVisible();
  });

  test('nothing is hidden: long lines, characters nobody sees, and text from right to left', async ({ page }) => {
    await open(page, [WIDE, HIDDEN, HEBREW]);
    await look(page);
    await row(page, 'shop.min.js').click();
    await expect(button(page, 'Good')).toHaveCount(0);
    await expect(button(page, 'Show the rest of this line').first()).toBeVisible();
    await button(page, 'Show more').click();
    await expect(button(page, 'Good')).toBeVisible();
    const wide = await sheet(page).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(wide).toBeLessThanOrEqual(0);

    await button(page, 'All files').click();
    await row(page, 'access.js').click();
    await expect(sheet(page).locator('.change-hidden').first()).toHaveText('[U+202E]');
    await expect(sheet(page)).toContainText('Has characters that nobody can see.');
    const raw = await sheet(page).evaluate((el) => /[\u202A-\u202E\u2066-\u2069\u200B]/.test(el.textContent ?? ''));
    expect(raw).toBe(false);

    await button(page, 'All files').click();
    await row(page, 'texts/').click();
    const text = sheet(page).locator('.change-block.added .change-text').first();
    expect(await text.evaluate((el) => getComputedStyle(el).direction)).toBe('rtl');
    await expect(sheet(page).locator('.change-block.added .change-mark').first()).toHaveText('+');
  });

  test('a file that changed on the Mac is shown again before anything is written', async ({ page }) => {
    const fake = await open(page, [file('src/a.js', { seen: true }), file('b.js', { seen: true })]);
    await look(page);
    fake.inTheWay = [{ path: 'src/a.js', why: 'changed_since' }];
    fake.meanwhile = file('src/a.js', { after: 'both\n', state: 'joined' });
    await button(sheet(page), 'Apply 2 files').click();
    await button(sheet(page), /^Yes, apply/).click();
    await expect(sheet(page).getByRole('alert')).toHaveText(
      'a.js was changed on the Mac meanwhile. Nothing was written. Look again.',
    );
    await expect(row(page, 'a.js')).toContainText('Both versions are joined.');
    await button(page, 'Go on: file 1 of 2').click();
    await expect(sheet(page)).toContainText('Look at it again.');
  });

  test('the question is taken back when a file changes before the answer', async ({ page }) => {
    const fake = await open(page, [file('src/a.js', { seen: true }), file('b.js', { seen: true })]);
    await look(page);
    await button(sheet(page), 'Apply 2 files').click();
    await expect(button(sheet(page), /^Yes, apply/)).toBeVisible();
    fake.replace(file('src/a.js', { after: 'both\n', state: 'joined' }));
    await emit(page, 'changes.updated', { files: 2 });
    await expect(button(sheet(page), /^Yes, apply/)).toHaveCount(0);
    await expect(sheet(page)).toContainText('1 of 2 files looked at');
    await expect(button(page, 'Go on: file 1 of 2')).toBeVisible();
    expect(fake.applied).toEqual([]);
  });

  test('a clash can be left out, or asked for again in the message box', async ({ page }) => {
    await open(page, [
      file('src/a.js', { state: 'clash', problem: 'same_lines' }),
      file('gone.js', { state: 'clash', problem: 'gone' }),
    ]);
    await look(page);
    await row(page, 'gone.js').click();
    await expect(sheet(page)).toContainText('It was deleted or moved on the Mac.');
    await expect(button(page, 'Good')).toHaveCount(0);
    await expect(button(page, /do it again/)).toHaveCount(0);
    await button(page, 'Leave out').click();
    await expect(sheet(page)).toContainText('Somebody at the Mac and Claude changed the same lines of a.js.');
    await expect(button(page, 'Good')).toHaveCount(0);
    await button(page, 'Ask Claude to do it again').click();
    await expect(sheet(page)).toBeHidden();
    const box = page.getByRole('textbox', { name: 'Message prompt' });
    await expect(box).toHaveValue(/^@Claude src\/a\.js was changed on the Mac meanwhile\./);
    await expect(box).toBeFocused();
  });

  test('asking for a change keeps what is typed already', async ({ page }) => {
    await open(page, [CART]);
    const box = page.getByRole('textbox', { name: 'Message prompt' });
    await box.fill('Also this.');
    await look(page);
    await button(page, 'Ask for a change').click();
    await expect(box).toHaveValue('Also this.\n\nsrc/cart.js: ');
    await expect(box).toBeFocused();
  });

  test('throwing away asks first', async ({ page }) => {
    const fake = await open(page, [file('a.js'), file('b.js')]);
    await look(page);
    await button(page, 'Throw everything away').click();
    await button(page, 'Not now').click();
    expect(fake.sets).toHaveLength(1);
    await button(page, 'Throw everything away').click();
    await expect(sheet(page)).toContainText('They cannot be brought back.');
    await button(page, 'Yes, throw away').click();
    await expect(sheet(page)).toBeHidden();
    await expect(card(page)).toHaveCount(0);
  });

  test('a folder that is closed on the Mac can be looked at but not written to', async ({ page }) => {
    await open(page, [file('a.js', { seen: true })], { blocked: 'folder_closed' });
    await expect(card(page)).toContainText('npm run projects -- changes shop on');
    await look(page);
    await expect(button(sheet(page), /^Apply 1 file/)).toBeDisabled();
    await expect(sheet(page).locator('.changes-foot')).toContainText('“shop” is closed for changes.');
  });

  test('undo says what is in the way, and a stop of the Mac can be tried again', async ({ page }) => {
    const fake = await open(page, [file('src/a.js')], {
      status: 'applied',
      canUndo: true,
      decidedAt: Date.now(),
    });
    fake.inTheWay = [{ path: 'src/a.js', why: 'changed_since' }];
    await button(card(page), 'Undo').click();
    await button(card(page), 'Yes, undo').click();
    await expect(card(page).getByRole('alert')).toHaveText('a.js was changed after that. Nothing was put back.');

    fake.update('set-1', { status: 'applying', canUndo: false, note: { what: 'stuck', files: ['src/a.js'] } });
    await emit(page, 'changes.updated', { files: 1 });
    await expect(card(page)).toContainText('The Mac stopped in the middle and the folder cannot be reached.');
    await button(card(page), 'Try again').click();
    await expect(card(page)).toContainText('The Mac stopped in the middle. Everything was put back.');
  });

  test('new changes show up while the conversation is open', async ({ page }) => {
    const fake = new FakeChanges([file('a.js')]);
    const [set] = fake.sets;
    fake.sets = [];
    await fake.serve(page);
    await openFake(page, fake.conversation());
    await expect(page.locator('.synthesis-card, .verdict-banner').first()).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    fake.sets = [set!];
    await emit(page, 'changes.updated', { files: 1 });
    await expect(card(page)).toContainText('1 file changed in a copy of “shop”');
  });

  test('without the Mac the saved conversation shows the card, and no text of a file is kept', async ({ page }) => {
    await open(page, [file('a.js', { before: 'secret of the old text\n', after: 'secret of the new text\n' })]);
    await look(page);
    await expect(sheet(page)).toContainText('secret of the new text');
    await sheet(page).getByRole('button', { name: 'Close' }).click();
    await expect(sheet(page)).toBeHidden();
    await page.waitForTimeout(500);
    const saved = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('ai-collab-cache');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const all: unknown[] = [];
      for (const name of Array.from(db.objectStoreNames)) {
        all.push(
          await new Promise((resolve) => {
            const request = db.transaction(name).objectStore(name).getAll();
            request.onsuccess = () => resolve(request.result);
          }),
        );
      }
      return JSON.stringify([all, { ...localStorage }, { ...sessionStorage }]);
    });
    expect(saved).toContain('a.js');
    expect(saved).not.toContain('secret of');

    await page.unroute('**/api/threads/fake-thread');
    await page.route('**/api/threads/fake-thread', (route) => route.abort());
    await page.reload();
    await expect(card(page)).toContainText('1 file changed in a copy of “shop”');
    await expect(card(page)).toContainText('You can look at them when your Mac can be reached.');
    await expect(button(page, 'Look at the changes')).toHaveCount(0);
  });

  test('Who does what says how many files each agent changed in this conversation', async ({ page }) => {
    await page.route('**/api/workload?**', (route) => route.fulfill({ json: fakeWorkload(7) }));
    await open(page, [CART, file('b.js'), file('c.js')]);
    await button(page, 'Who does what').click();
    const work = page.getByRole('dialog', { name: 'Who does what' });
    const claude = work.locator('.work-amounts li[data-agent="claude"]');
    await expect(claude).not.toContainText('files changed');
    await work.getByRole('radio', { name: 'This chat' }).click();
    await expect(claude).toContainText('2 files changed');
    await expect(work.locator('.work-amounts li[data-agent="grok"]')).toContainText('1 file changed');
  });

  test('the card can be read by its headings and buttons', async ({ page }) => {
    await open(page, [CART, file('b.js')]);
    await expect(card(page)).toHaveAttribute('aria-label', '2 files changed in a copy of “shop”');
    await look(page);
    await expect(row(page, 'cart.js')).toHaveAccessibleName(/Not looked at: cart\.js src\/ 3 added, 2 taken out Grok/);
    await row(page, 'cart.js').click();
    await expect(sheet(page).locator('.change-block.same').first()).toContainText('Not changed');
    const blocks = await sheet(page).locator('.change-block').allInnerTexts();
    expect(blocks.join('\n')).toMatch(/Before[^]*After/);
  });
});

test.describe('Allowing changes', () => {
  const may = { web: true, files: true, changes: true };
  const overview = (changes: boolean): AccessOverview => ({
    agents: [
      { provider: 'claude', limit: may, supported: may },
      { provider: 'grok', limit: { ...may, changes: false }, supported: may },
      { provider: 'codex', limit: may, supported: { web: false, files: false, changes: true } },
      { provider: 'antigravity', limit: may, supported: { web: true, files: true, changes: false } },
    ],
    projects: [
      { id: 'shop-id', name: 'shop', available: true, changes },
      { id: 'notes-id', name: 'my notes', available: true, changes: false },
    ],
  });
  const access = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });
  const chip = (page: Page) => page.locator('button.access-chip');

  test.beforeEach(async ({ page }) => {
    await page.route('**/api/usage**', (route) => route.fulfill({ json: { providers: [] } }));
    await page.route('**/api/access', (route) => route.fulfill({ json: overview(true) }));
  });

  test('the switch belongs to the folder, and another folder starts without it', async ({ page }) => {
    await page.goto('/');
    await chip(page).click();
    const suggest = access(page).getByRole('switch', { name: 'Suggest file changes' });
    await expect(suggest).toHaveCount(0);
    await access(page).getByRole('radio', { name: 'shop' }).check();
    await expect(suggest).not.toBeChecked();
    await expect(access(page)).toContainText('Agents work on a copy of “shop”. You see every change and decide.');
    await expect(access(page)).toContainText('ChatGPT cannot open the folder.');
    await expect(chip(page)).toHaveText('Reads: shop');
    await suggest.click();
    await expect(chip(page)).toHaveText('Changes: shop');
    const states = access(page).getByRole('region', { name: 'What each agent gets' });
    const of = (name: string) => states.getByRole('listitem').filter({ hasText: name });
    await expect(of('Claude')).toContainText('Changes: yes');
    await expect(of('Grok')).toContainText('Changes: Off under Your AIs');
    await expect(of('ChatGPT')).toContainText('Files: as text');

    await access(page).getByRole('radio', { name: 'my notes' }).check();
    await expect(suggest).toBeDisabled();
    await expect(suggest).not.toBeChecked();
    await expect(access(page)).toContainText("npm run projects -- changes 'my notes' on");
    await access(page).getByRole('radio', { name: 'shop' }).check();
    await expect(suggest).not.toBeChecked();
  });

  test('what agents may do is readable next to the name of a team', async ({ page }) => {
    const id = 'bakery-website-1';
    const team = { name: 'Bakery website', mode: 'council', agents: ['claude', 'grok'] };
    expect((await page.request.put(`/api/teams/${id}`, { data: { team } })).ok()).toBe(true);
    await page.goto('/');
    await page.locator('.empty-state').getByRole('button', { name: /Bakery website/ }).click();
    await chip(page).click();
    await access(page).getByRole('radio', { name: 'shop' }).check();
    await access(page).getByRole('switch', { name: 'Suggest file changes' }).click();
    await button(access(page), 'Done').click();
    // With a text, one more button is in the row.
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('Which prices are old?');
    for (const width of [320, 360, 390, 430]) {
      await page.setViewportSize({ width, height: 700 });
      for (const place of [chip(page), page.locator('button.mode-pill-btn')]) {
        const over = await place.evaluate((el) => {
          const words = document.createRange();
          words.selectNodeContents(el.querySelector('[class*="-label"]')!);
          const [inner, outer] = [words.getBoundingClientRect(), el.getBoundingClientRect()];
          return Math.max(outer.left - inner.left, inner.right - outer.right);
        });
        expect(over, `${await place.innerText()} at ${width}`).toBeLessThan(0);
      }
    }
    await page.request.delete(`/api/teams/${id}`);
  });

  test('each AI has a switch of its own for it', async ({ page }) => {
    let patch: unknown;
    await page.route('**/api/access/grok', (route) => {
      patch = route.request().postDataJSON();
      return route.fulfill({ json: overview(true) });
    });
    await page.goto('/');
    await chip(page).click();
    await button(page, 'Change this under Your AIs').click();
    const of = async (name: string) => (await openAi(page, name)).getByRole('switch', { name: `${name}: Suggest file changes` });
    const back = () => aisSheet(page).getByRole('button', { name: 'Back' }).click();
    await expect(await of('Claude')).toBeChecked();
    await back();
    await expect(await of('Antigravity')).toBeDisabled();
    await back();
    const grok = await of('Grok');
    await expect(grok).not.toBeChecked();
    await grok.click();
    await expect.poll(() => patch).toEqual({ changes: true });
  });

  test('changes that still wait hold back the switch, in the words of the server', async ({ page }) => {
    const words = 'Changes to “shop” are still waiting. Apply them or throw them away first.';
    const fake = new FakeChanges([file('a.js')]);
    await fake.serve(page);
    const base = fake.conversation();
    await openFake(page, { ...base, thread: { ...base.thread, workspaceId: 'shop-id' } });
    await page.route('**/api/threads/fake-thread', (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 409, json: { error: { code: 'CHANGES_WAITING', message: words, requestId: 'x' } } })
        : route.fallback(),
    );
    await chip(page).click();
    await access(page).getByRole('switch', { name: 'Suggest file changes' }).click();
    await expect(page.getByText(words)).toBeVisible();
    await expect(access(page).getByRole('switch', { name: 'Suggest file changes' })).not.toBeChecked();
  });

  test('the plan says which files a part changes, and who cannot do that', async ({ page }) => {
    const agents = {
      claude: { web: true, files: true, changes: true },
      grok: { web: true, files: true, changes: false },
      codex: { web: false, files: false, changes: true, text: true },
      antigravity: { web: true, files: true, changes: true },
    };
    const plan = {
      ...PLAN,
      subtasks: PLAN.subtasks.map((part, i) => ({
        ...part,
        owner: i === 0 ? ('claude' as const) : ('grok' as const),
        ...(i < 2 ? { files: [`src/part-${i + 1}.js`] } : {}),
      })),
    };
    await openFake(
      page,
      teamConversation({
        runs: [
          fakeRun({
            status: 'waiting_steer',
            planJson: JSON.stringify(plan),
            configSnapshot: { access: { web: true, projectId: 'shop-id', projectName: 'shop', changes: true, agents } },
          }),
        ],
        workItems: fakeWorkItems({}).map((item, i) => ({ ...item, owner: i === 0 ? 'claude' : 'grok' })),
      }),
    );
    const planCard = page.locator('.plan-card');
    await expect(planCard).toContainText('Will change: src/part-1.js');
    await expect(planCard).toContainText('Grok cannot change files. This part is about src/part-2.js.');
  });

  test('a conversation with waiting changes is marked in the list', async ({ page }) => {
    const fake = new FakeChanges([file('a.js')]);
    await fake.serve(page);
    const conversation = fake.conversation();
    let changedFiles = 1;
    await page.route(/\/api\/threads(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          threads: [
            {
              ...conversation.thread,
              activeRunStatus: null,
              hasPendingDecision: false,
              unreadCount: 0,
              lastRunId: RUN_ID,
              changedFiles,
            },
          ],
        },
      }),
    );
    await openFake(page, conversation);
    await button(page, 'Open conversations').click();
    const chipOf = page.locator('.thread-drawer .status-chip', { hasText: 'Check changes' });
    await expect(chipOf).toBeVisible();
    changedFiles = 0;
    await emit(page, 'changes.updated', { files: 0 });
    await expect(chipOf).toHaveCount(0);
  });
});
