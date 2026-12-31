import { expect, test, type Locator, type Page } from '@playwright/test';
import { openConnections, setUpYes, startConnectedServer, type ConnectedServer, type Phone } from './connected.js';
import { FakeConnections, connectedConversation, fakeCall, fakeConnection } from './connection-fakes.js';
import { emit, fakeThread, openFake, type FakeConversation } from './fakes.js';

/** A device only signs for a name, never for a number. */
const LOCALHOST = `http://localhost:${process.env.AI_COLLAB_E2E_PORT ?? '18787'}`;
test.use({ baseURL: LOCALHOST });

const card = (page: Page): Locator => page.locator('.question-card');
const waiting = (page: Page): Locator => page.locator('.question-card.waiting');
const press = (page: Page, name: string): Locator => page.getByRole('button', { name, exact: true });
const isInSight = (one: Locator) => expect(one).toBeInViewport({ ratio: 1 });
/** Until a frame is on the screen. The app makes up for new text within the frame that shows it, so before that nobody sees where things stand. */
const isPainted = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done))));

async function open(page: Page, fake: FakeConnections, conversation: FakeConversation = connectedConversation()): Promise<void> {
  await fake.serve(page);
  await openFake(page, conversation);
}

const notion = () => ({ connections: [fakeConnection()], yesKey: { credentialId: 'a2V5' } });
const short = { args: [['Title', 'Plan for the heating'], ['Where', 'Projects 2027']] as [string, string][], webInTurn: 0, digest: 'd-1', challenges: { once: 'b25jZQ', always: 'YWx3YXlz' } };

/** Buttons and fields that the owner can reach now, with one that is too small for a finger. */
const tooSmall = (one: Locator) =>
  one.evaluate((el) =>
    [...el.querySelectorAll('button, input, select, summary, [role="switch"]')]
      .map((control) => ({ name: control.textContent || control.tagName, box: (control.closest('label') ?? control).getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && (box.height < 43.5 || box.width < 43.5))
      .map(({ name }) => name),
  );

test.describe('the question of an agent', () => {
  for (const { width, height, text } of [
    { width: 390, height: 844, text: '100%' },
    { width: 360, height: 640, text: '100%' },
    { width: 320, height: 568, text: '100%' },
    { width: 360, height: 640, text: '150%' },
  ]) {
    test(`says at once who wants what, and can be refused, at ${width} x ${height} with text of ${text}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const fake = new FakeConnections({ ...notion(), calls: [fakeCall({ id: 'q-1', because: 'secret' })] });
      await page.addInitScript((size) => {
        document.addEventListener('DOMContentLoaded', () => (document.documentElement.style.fontSize = size));
      }, text);
      await open(page, fake);

      await isInSight(card(page).getByRole('heading', { name: 'Claude wants to use Notion' }));
      await isInSight(press(page, 'No'));
      await isInSight(press(page, 'Allow once'));
      expect(await tooSmall(card(page))).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      await press(page, 'No').click();
      await expect(card(page).locator('.question-outcome')).toHaveText('Refused. Claude goes on without it.');
      expect(fake.answers).toEqual([{ id: 'q-1', body: { answer: 'no' } }]);
    });
  }

  test('is only allowed after everything that is sent was seen', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    const fake = new FakeConnections({ ...notion(), calls: [fakeCall({ because: 'secret' })] });
    await open(page, fake);
    await expect(card(page)).toContainText('To allow it, read the long text to its end first.');
    await expect(press(page, 'Allow once')).toBeDisabled();
    await card(page).locator('.question-text').evaluate((box) => box.scrollTo(0, box.scrollHeight));
    await expect(card(page)).toContainText('scroll down and look at all of it first');
    await expect(press(page, 'Allow once')).toBeDisabled();
    await press(page, 'No, and say why').scrollIntoViewIfNeeded();
    await expect(card(page)).toContainText('You have seen all of it.');
    await expect(press(page, 'Allow once')).toBeEnabled();
  });

  test('is not allowed by opening a long text, but by looking at all of it', async ({ page }) => {
    // High enough for the end of the card to be on screen before.
    await page.setViewportSize({ width: 390, height: 844 });
    const lines = Array.from({ length: 80 }, (_, i) => `${i + 1}. Ask one more company for an offer.`).join('\n');
    const long = { ...short, args: [...short.args, ['Content', lines] as [string, string]] };
    await open(page, new FakeConnections({ ...notion(), calls: [fakeCall({ question: long })] }));
    await expect(press(page, 'Allow once')).toBeDisabled();
    // In the first moment nothing can be allowed anyway.
    await page.waitForTimeout(800);
    await press(page, 'Show all').click();
    await expect(card(page)).toContainText('scroll down and look at all of it first');
    await expect(press(page, 'Allow once')).toBeDisabled();
    await isInSight(press(page, 'No'));
    await press(page, 'No, and say why').scrollIntoViewIfNeeded();
    await expect(press(page, 'Allow once')).toBeEnabled();
  });

  for (const height of [640, 900]) {
    test(`stays where it is while others go on writing, and after it ended, on a screen ${height} high`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height });
      const fake = new FakeConnections({ ...notion(), calls: [fakeCall({ id: 'q-1', question: short })] });
      await open(page, fake);
      // Not every browser keeps what is on screen in its place by itself.
      await page.locator('.feed-container').evaluate((feed) => (feed.style.overflowAnchor = 'none'));
      await isInSight(press(page, 'No'));
      const before = (await press(page, 'No').boundingBox())!;
      const write = async (from: number, to: number) => {
        for (let i = from; i < to; i += 1) {
          await emit(page, 'message.delta', { messageId: 'm-claude', delta: `\n\nParagraph ${i} of a text that others can still write.` });
        }
        await expect(page.getByText(`Paragraph ${to - 1}`)).toBeAttached();
        await isPainted(page);
      };
      await write(0, 12);
      expect(Math.abs((await press(page, 'No').boundingBox())!.y - before.y)).toBeLessThan(2);

      const cardHeight = (await card(page).boundingBox())!.height;
      fake.change('q-1', { state: 'refused', reason: 'nobody', endedAt: Date.now() });
      await fake.tell(page);
      await expect(card(page).locator('.question-outcome')).toHaveText('Nobody answered in time, so this was not done.');
      await expect(press(page, 'No')).toBeHidden();
      expect(Math.abs((await card(page).boundingBox())!.height - cardHeight)).toBeLessThan(2);

      // What was kept free for it below is filled again.
      await write(12, 40);
      const emptyBelow = () =>
        page.locator('.feed-container').evaluate((feed) => {
          const end = feed.querySelector('.feed-inner > :last-child')!.getBoundingClientRect().bottom;
          return feed.scrollHeight - feed.scrollTop + feed.getBoundingClientRect().top - end;
        });
      await expect.poll(emptyBelow).toBeLessThan(40);
    });
  }

  for (const helps of [true, false]) {
    test(`stays where it is also when a scroll is reported in the middle of new text, in a browser that ${helps ? 'makes' : 'does not make'} up for it`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 900 });
      await open(page, new FakeConnections({ ...notion(), calls: [fakeCall({ id: 'q-1', question: short })] }));
      const feed = page.locator('.feed-container');
      if (!helps) await feed.evaluate((el) => (el.style.overflowAnchor = 'none'));
      await isInSight(press(page, 'No'));
      const before = (await press(page, 'No').boundingBox())!;
      // The text is on the page, and nothing has made up for its height yet.
      await feed.evaluate((el) => {
        new MutationObserver(() => el.dispatchEvent(new Event('scroll'))).observe(el, { subtree: true, childList: true, characterData: true });
      });
      for (let i = 0; i < 12; i += 1) {
        await emit(page, 'message.delta', { messageId: 'm-claude', delta: `\n\nParagraph ${i} of a text that others can still write.` });
      }
      await expect(page.getByText('Paragraph 11')).toBeAttached();
      await isPainted(page);
      expect(Math.abs((await press(page, 'No').boundingBox())!.y - before.y)).toBeLessThan(2);

      // The owner moves the page, and that is where it stays from then on.
      await feed.evaluate((el) => el.scrollBy(0, -60));
      await expect.poll(async () => (await press(page, 'No').boundingBox())!.y - before.y).toBeCloseTo(60, 0);
      await emit(page, 'message.delta', { messageId: 'm-claude', delta: '\n\nParagraph 12 of a text that others can still write.' });
      await expect(page.getByText('Paragraph 12')).toBeAttached();
      await isPainted(page);
      expect(Math.abs((await press(page, 'No').boundingBox())!.y - before.y - 60)).toBeLessThan(2);
    });
  }

  test('is not covered by what the run says meanwhile, which comes when it is over', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 640 });
    const fake = new FakeConnections({ ...notion(), calls: [fakeCall({ id: 'q-1', question: short })] });
    await open(page, fake);
    const deadline = card(page).getByText(/^Without your answer by/);
    await deadline.scrollIntoViewIfNeeded();
    const words = 'This run can use Notion and Tracker. Words from one could end up in the other.';
    const notice = page.locator('.toast-item', { hasText: words });
    await emit(page, 'run.notice', { message: words });
    await emit(page, 'message.delta', { messageId: 'm-claude', delta: '\n\nThis came after it.' });
    await expect(page.getByText('This came after it.')).toBeAttached();
    // Looks only once: it goes away by itself, and waiting for that would prove nothing.
    expect(await notice.count()).toBe(0);
    const isOnTop = await deadline.evaluate((line) => {
      const { left, width, top, height } = line.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2) === line;
    });
    expect(isOnTop).toBe(true);

    fake.change('q-1', { state: 'refused', reason: 'nobody', endedAt: Date.now() });
    await fake.tell(page);
    await expect(notice).toBeVisible();
  });

  test('is found again from further up and from another conversation', async ({ page }) => {
    const long = connectedConversation({ content: 'A long text.\n\n'.repeat(60) });
    const elsewhere = { ...fakeThread({ id: 'other', title: 'The garden' }), waitingCalls: 1 };
    await page.route('**/api/threads?**', (route) => route.fulfill({ json: { threads: [elsewhere] } }));
    await page.route(/\/api\/threads$/, (route) => route.fulfill({ json: { threads: [elsewhere] } }));
    await page.route('**/api/threads/other', (route) =>
      route.fulfill({ json: { thread: elsewhere, runs: [], rounds: [], messages: [], workItems: [], latestSeq: 1 } }),
    );
    await open(page, new FakeConnections({ ...notion(), calls: [fakeCall({ question: short })] }), long);
    await isInSight(press(page, 'No'));
    const pill = press(page, 'Claude has a question for you');
    await expect(pill).toBeHidden();
    await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
    await pill.click();
    await isInSight(press(page, 'No'));
    await expect(card(page)).toBeFocused();
    await expect(pill).toBeHidden();
    await page.getByRole('button', { name: 'A question for you in “The garden”' }).click();
    await expect(page).toHaveURL(/\/t\/other$/);
  });

  test('comes back with the reason after a yes, when the same was done meanwhile', async ({ page }) => {
    const long = connectedConversation({ content: 'A long text.\n\n'.repeat(60) });
    const fake = new FakeConnections({ ...notion(), calls: [fakeCall({ id: 'q-1', question: short })] });
    await open(page, fake, long);
    await expect(press(page, 'Allow once')).toBeEnabled();
    fake.change('q-1', { because: 'again', doneBeforeAt: Date.now(), askedAt: Date.now() });
    await fake.tell(page);
    await expect(card(page)).toContainText('The same was already done in this conversation');
    await isInSight(press(page, 'No'));
    await expect(press(page, 'Allow once')).toBeEnabled();
    await expect(page.locator('.dock-inner [role="status"]').filter({ hasText: 'Claude wants to use Notion once more: Create page.' })).toBeAttached();
    const pill = press(page, 'Claude has a question for you');
    await expect(pill).toBeHidden();
    await page.locator('.feed-container').evaluate((feed) => feed.scrollTo(0, 0));
    await pill.click();
    await expect(card(page)).toBeFocused();
    await expect(pill).toBeHidden();
  });

  test('stays in its place with several of them, when it comes once more', async ({ page }) => {
    const fake = new FakeConnections({ ...notion(), calls: ['q-1', 'q-2', 'q-3'].map((id) => fakeCall({ id, question: short })) });
    await open(page, fake);
    const ids = () => card(page).evaluateAll((cards) => cards.map(({ id }) => id));
    await expect(card(page)).toHaveCount(3);
    fake.change('q-1', { because: 'again', doneBeforeAt: Date.now(), askedAt: Date.now() });
    fake.calls = [...fake.calls.slice(1), fake.calls[0]!];
    await fake.tell(page);
    await expect(card(page).first()).toContainText('The same was already done in this conversation');
    expect(await ids()).toEqual(['question-q-1', 'question-q-2', 'question-q-3']);
  });

  for (const { width, height, text } of [{ width: 390, height: 844, text: '100%' }, { width: 360, height: 640, text: '150%' }]) {
    test(`leads to where this device is set up, at ${width} x ${height} with text of ${text}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript((size) => {
        document.addEventListener('DOMContentLoaded', () => (document.documentElement.style.fontSize = size));
      }, text);
      const connections = ['Notion', 'Linear', 'GitHub', 'Sentry'].map((name) => fakeConnection({ id: `c-${name}`, name }));
      const fake = new FakeConnections({ connections, calls: [fakeCall({ question: { ...short, challenges: null } })] });
      await open(page, fake);
      await press(page, 'Set this device up').click();
      await isInSight(page.locator('.saying-yes input'));
      await page.keyboard.press('Escape');

      // Also from the switch, however many there are below it.
      fake.isOnHere.clear();
      await page.locator('.access-chip').click();
      for (let i = 0; i < 2; i += 1) {
        await page.getByRole('switch', { name: /^Notion/ }).click();
        await isInSight(page.locator('.connection-switches').getByText('First let this device say yes.'));
        await isInSight(press(page, 'Set this device up').last());
      }
    });
  }

  test('keeps the field for the reason in view when the keyboard takes half of the screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, new FakeConnections({ ...notion(), calls: [fakeCall({ question: short })] }));
    await press(page, 'No, and say why').click();
    const field = page.getByLabel('Tell Claude why, or what to do instead');
    await expect(field).toBeFocused();
    await page.setViewportSize({ width: 390, height: 460 });
    await isInSight(field);
    await isInSight(press(page, 'Send my no'));
  });

  test('announces itself and leaves the text field alone', async ({ page }) => {
    const fake = new FakeConnections(notion());
    await open(page, fake);
    const box = page.locator('.composer-textarea');
    await box.fill('Half a thought');
    fake.calls = [fakeCall({ question: short })];
    await fake.tell(page);
    await expect(page.locator('.dock-inner [role="status"]').filter({ hasText: 'Claude wants to use Notion: Create page.' })).toBeAttached();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('Half a thought');
  });
});

test('with nothing connected nothing is asked for, and the empty tab says how to start', async ({ page }) => {
  const fake = new FakeConnections({});
  const conversation = connectedConversation({ status: 'completed' });
  conversation.thread = fakeThread();
  conversation.runs = conversation.runs.map((run) => ({ ...run, status: 'completed', configSnapshot: {}, finishedAt: Date.now() }));
  await open(page, fake, conversation);
  await expect(page.getByText('now create the page')).toBeVisible();
  await page.waitForTimeout(400);
  expect(fake.asked).toEqual({ overview: 0, calls: 0 });

  await page.locator('.access-chip').click();
  await expect(page.getByRole('dialog', { name: 'What agents can use here' })).toBeVisible();
  await expect(page.locator('.connection-switches')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Open Settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings.getByText('Notifications', { exact: true })).toBeVisible();
  await expect(settings.getByText('Connections', { exact: true })).toHaveCount(0);
  await settings.getByRole('button', { name: 'Close' }).first().click();

  await page.getByRole('button', { name: 'Open conversations' }).click();
  await press(page, 'Library').click();
  await page.getByRole('tab', { name: 'Connections' }).or(press(page, 'Connections')).first().click();
  await expect(page.getByText('Nothing is connected yet.')).toBeVisible();
  await expect(page.locator('.command-line')).toContainText('npm run connections');
});

test.describe('with a notebook that is connected on the Mac', () => {
  test.describe.configure({ mode: 'serial' });
  let mac: ConnectedServer;
  let phone: Phone;
  test.beforeAll(async ({ browser }) => {
    mac = await startConnectedServer();
    phone = await mac.pair(browser);
  });
  test.afterAll(async () => {
    await phone.context.close();
    await mac.stop();
  });

  const chip = (page: Page) => page.locator('.access-chip');
  const notes = (page: Page) => page.getByRole('switch', { name: /^Notes/ });
  const outcome = (page: Page) => card(page).locator('.question-outcome');
  const created = () => mac.notebook.calls.filter(({ tool }) => tool === 'create_page').map(({ args }) => args.title);
  const createPage = (title: string) => `Note this. [[tool notes_create_page {"title":"${title}","content":"Bring good shoes."}]]`;

  async function send(page: Page, text: string): Promise<void> {
    await page.locator('.composer-textarea').fill(text);
    await press(page, 'Send prompt').click();
  }

  /** Begins a conversation in which the notebook is on. */
  async function begin(page: Page, text: string): Promise<void> {
    await page.goto(mac.url);
    await chip(page).click();
    await notes(page).click();
    await expect(notes(page)).toBeChecked();
    await press(page, 'Done').click();
    await send(page, text);
  }

  test('a device is let say yes with the number from the Mac, and only then switches something on', async () => {
    const { page, key } = phone;
    await chip(page).click();
    await notes(page).click();
    await expect(page.getByText('First let this device say yes. It takes a minute at your Mac.')).toBeVisible();
    await press(page, 'Set this device up').click();
    const code = mac.code();
    const wrong = `${(Number(code[0]) + 1) % 10}${code.slice(1)}`;
    // The button names the way of this device, such as Touch ID.
    const setUp = page.locator('.saying-yes').getByRole('button', { name: /^Set up/ });
    await page.locator('.saying-yes input').fill(wrong);
    await setUp.click();
    await expect(page.locator('.saying-yes [role="alert"]')).toBeVisible();
    await page.locator('.saying-yes input').fill(`${code.slice(0, 3)} ${code.slice(3)}`);
    await setUp.click();
    await expect(page.getByText(/^This device can say yes with/)).toBeVisible();
    expect(await key.ids()).toHaveLength(1);
    await page.keyboard.press('Escape');

    await chip(page).click();
    await key.confirm(false);
    await notes(page).click();
    await expect(notes(page)).toBeEnabled({ timeout: 30_000 });
    await expect(notes(page)).not.toBeChecked();
    await key.confirm(true);
    await notes(page).click();
    await expect(notes(page)).toBeChecked();
    await press(page, 'Done').click();
    await expect(chip(page)).toHaveText('Notes');
  });

  test('less is allowed at once, and more only on the Mac', async () => {
    const { page } = phone;
    await openConnections(page);
    await page.locator('.connection-head').click();
    const rule = page.getByRole('combobox', { name: 'Search', exact: true });
    await rule.selectOption('Asks first');
    await expect(rule.locator('option')).toHaveText(['Asks first', 'Off']);
    await expect(page.locator('.connection-head')).toContainText('1 runs without asking');
    await page.keyboard.press('Escape');
  });

  test('an agent goes on only after a yes with the key of the device', async () => {
    const { page } = phone;
    await begin(page, createPage('Offsite in June'));
    await expect(card(page).getByRole('heading', { name: 'Claude wants to use Notes' })).toBeVisible();
    await expect(card(page).locator('.question-args')).toHaveText(/title\s*Offsite in June\s*content\s*Bring good shoes\./);
    await expect(page.getByText('Waits for your yes')).toBeVisible();
    expect(created()).toEqual([]);

    await press(page, 'Allow once').click();
    await expect(outcome(page)).toContainText('Allowed');
    const used = page.locator('.used-call', { hasText: 'Notes: Create page · you allowed it' });
    await expect(used).toBeVisible();
    expect(created()).toEqual(['Offsite in June']);
    await used.locator('summary').click();
    await expect(used).toContainText('This came from Notes. It may be wrong.');
    await expect(used).toContainText('Created "Offsite in June" (note 8).');
    // Nothing of it is asked again, and the next time there is no old question.
    await page.reload();
    await expect(used).toBeVisible();
    await expect(card(page)).toHaveCount(0);
  });

  test('a no needs no key, and brings the agent the reason', async () => {
    const { page, key } = phone;
    await key.confirm(false);
    await send(page, createPage('Party'));
    await press(page, 'No, and say why').click();
    await page.getByLabel('Tell Claude why, or what to do instead').fill('That is a secret');
    await press(page, 'Send my no').click();
    await expect(outcome(page)).toHaveText('Refused. Claude goes on without it.');
    await expect(page.locator('.used-call', { hasText: 'Not done: Notes, Create page · you said no' })).toBeVisible();
    await expect(page.locator('.message-card').last()).toContainText('That is a secret');
    expect(created()).toEqual(['Offsite in June']);
  });

  test('turning away from the device allows nothing, and the question waits through a reload', async () => {
    const { page, key } = phone;
    await send(page, createPage('Second offsite'));
    await press(page, 'Allow once').click();
    await expect(card(page).getByRole('alert')).toContainText('so nothing was allowed', { timeout: 30_000 });
    await page.reload();
    await isInSight(press(page, 'No'));
    expect(created()).toEqual(['Offsite in June']);
    await key.confirm(true);
    await press(page, 'Allow once').click();
    await expect(outcome(page)).toContainText('Allowed');
    await expect.poll(created).toEqual(['Offsite in June', 'Second offsite']);
  });

  test('always counts for the conversation, after a second look at what that means', async () => {
    const { page } = phone;
    await expect(press(page, 'Send prompt')).toBeAttached();
    await send(page, createPage('Third offsite'));
    await press(page, 'Always in this conversation').click();
    // The question before this one keeps its place above it.
    await expect(waiting(page)).toContainText('You are still asked when that holds something like a password, a mail address that you did not name,');
    await press(page, 'Yes, always here').click();
    await expect.poll(created).toContain('Third offsite');
    await expect(press(page, 'Send prompt')).toBeAttached();
    await send(page, createPage('Fourth offsite'));
    await expect.poll(created).toContain('Fourth offsite');
    await expect(waiting(page)).toHaveCount(0);
  });

  test('what the library needs can be switched on beside it, with one tap to the switch', async () => {
    const { page } = phone;
    const steps = [{ title: 'Look', who: 'any', agents: 1, reads: 'conversation', text: 'Look it up in the notes.' }];
    const item = { kind: 'workflow', id: 'own-from-notes', title: 'From my notes', card: 'Looks it up.', description: '', ask: 'What about?', example: '', sample: '', needs: ['connection:notes'], helps: [], prefer: [], text: '', steps };
    const isSaved = await page.evaluate(
      async (body) => (await fetch('/api/library/workflow/own-from-notes', { method: 'PUT', headers: { 'content-type': 'application/json' }, body })).ok,
      JSON.stringify({ item }),
    );
    expect(isSaved).toBe(true);
    await page.goto(mac.url);
    await page.getByRole('button', { name: /^See all \d+$/ }).click();
    await page.getByRole('button', { name: /^From my notes/ }).first().click();
    const line = page.getByRole('region', { name: 'Chosen for your message' });
    await expect(line).toContainText('Needs the connection Notes. It is off here.');
    await press(page, 'Switch it on').click();
    await notes(page).click();
    await expect(notes(page)).toBeChecked();
    await press(page, 'Done').click();
    await expect(line).toContainText('From my notes');
    await expect(line).not.toContainText('Needs');
    // It is off again for the next one.
    await chip(page).click();
    await notes(page).click();
    await expect(notes(page)).not.toBeChecked();
    await press(page, 'Done').click();
  });

  test('two devices see the same question, and the first answer counts', async ({ browser }) => {
    const { page } = phone;
    const other = await mac.pair(browser);
    try {
      await begin(page, createPage('Fifth offsite'));
      await expect(press(page, 'Allow once')).toBeEnabled();
      await other.page.goto(page.url());
      await expect(card(other.page)).toContainText('This device cannot say yes yet.');
      await setUpYes(other, mac.code());
      await page.waitForURL(/\/t\//);
      await other.page.goto(page.url());
      await expect(press(other.page, 'Allow once')).toBeEnabled();

      await press(other.page, 'No').click();
      await expect(outcome(other.page)).toHaveText('Refused. Claude goes on without it.');
      await expect(outcome(page)).toContainText(/^Already answered on .+ Claude goes on without it\.$/);
      await expect(press(page, 'Allow once')).toBeHidden();
      expect(created()).not.toContain('Fifth offsite');
    } finally {
      await other.context.close();
    }
  });
});
