import { expect, test, type Locator, type Page } from '@playwright/test';
import type { LibraryEntry } from '../../src/shared/library.js';
import type { ProviderHealth } from '../../src/shared/types.js';
import { startProxy } from './servers.js';

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const sheet = (page: Page) => page.locator('dialog[aria-labelledby="library-sheet-title"]');
const modes = (page: Page) => page.getByRole('dialog', { name: 'How should this run?' });
const title = (page: Page) => sheet(page).locator('#library-sheet-title');
const chosen = (page: Page) => page.getByRole('region', { name: 'Chosen for your message' });
const cards = (page: Page) => page.getByRole('region', { name: 'Ready to go' });
const toast = (page: Page, text: string) => page.locator('.toast-item', { hasText: text });
const row = (page: Page, name: string) => sheet(page).locator('.library-row', { has: page.getByRole('button', { name: `About ${name}`, exact: true }) });

async function list(page: Page): Promise<LibraryEntry[]> {
  return ((await (await page.request.get('/api/library')).json()) as { entries: LibraryEntry[] }).entries;
}

/** The library as it comes with the app. */
async function empty(page: Page): Promise<void> {
  for (const { item, note, from, changed } of await list(page)) {
    const address = `/api/library/${item.kind}/${encodeURIComponent(item.id)}`;
    if (from === 'own' || changed) await page.request.delete(address);
    if (from === 'app' && note) {
      const now = (await list(page)).find((one) => one.item.kind === item.kind && one.item.id === item.id);
      await page.request.put(address, { data: { note: '', basedOn: now?.updatedAt ?? undefined } });
    }
  }
}

async function openLibrary(page: Page): Promise<Locator> {
  await cards(page).getByRole('button', { name: /^See all \d+$/ }).click();
  await expect(sheet(page)).toBeVisible();
  return sheet(page);
}

async function openAbout(page: Page, name: string): Promise<Locator> {
  await openLibrary(page);
  await sheet(page).getByRole('button', { name: `About ${name}`, exact: true }).click();
  await expect(title(page)).toHaveText(name);
  return sheet(page);
}

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  const request = page.waitForRequest((r) => r.url().endsWith('/runs') && r.method() === 'POST');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  return (await request).postDataJSON() as { skills?: string[] };
}

/** Everything that can be tapped is large enough, and nothing goes past the side. */
async function expectFits(page: Page, box: Locator): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const bad = await box.evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>('button, input, textarea, select')]
      .filter((one) => one.offsetParent)
      .flatMap((one) => {
        const { width, height, left, right } = one.getBoundingClientRect();
        const isFine = width >= 43.5 && height >= 43.5 && left >= -0.5 && right <= window.innerWidth + 0.5;
        return isFine ? [] : [`${one.textContent || one.ariaLabel} ${Math.round(width)}x${Math.round(height)} at ${Math.round(left)}`];
      }),
  );
  expect(bad).toEqual([]);
  expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
}

test.beforeEach(({ page }) => empty(page));
test.afterEach(({ page }) => empty(page));

test('a new conversation offers three things, and a tap sends nothing', async ({ page }) => {
  const runs: string[] = [];
  page.on('request', (r) => r.url().endsWith('/runs') && r.method() === 'POST' && runs.push(r.url()));
  await page.goto('/');
  await expect(page.getByText('Type below, or start with something that is ready to go.')).toBeVisible();
  await expect(cards(page).locator('.option-card')).toHaveCount(3);
  await cards(page).getByRole('button', { name: 'Other ways to ask' }).click();
  await expect(page.locator('dialog[aria-labelledby="mode-sheet-title"]')).toBeVisible();
  await page.keyboard.press('Escape');

  await openLibrary(page);
  await expect(sheet(page).getByRole('heading', { level: 3 })).toHaveText([
    'For one message',
    'Roles: they stay on in a conversation',
    'Scheduled tasks: they come by themselves',
    'For code projects',
  ]);
  await expect(sheet(page).getByText('Replies, summaries, translations: just ask. Nothing ready-made does it better.')).toBeVisible();
  await expect(sheet(page).getByRole('region', { name: 'For code projects' }).locator('.library-row')).toHaveCount(6);
  await row(page, 'Complaint with a deadline').locator('.option-card').click();
  await expect(sheet(page)).toBeHidden();
  await expect(chosen(page)).toContainText('Complaint with a deadline · for your next message');
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveAttribute('placeholder', 'What went wrong, since when, and what do you want?');
  expect(runs).toEqual([]);
  expect(new URL(page.url()).pathname).toBe('/');
});

test('a role stays on in its conversation and heads the answers until it is taken off', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  await row(page, 'Critic').locator('.option-card').click();
  await expect(chosen(page)).toContainText('Critic · stays on in this conversation');
  await send(page, 'I want to open a second shop');
  await expect(page.locator('.agent-name-tag', { hasText: ' as Critic' }).first()).toBeVisible();
  await expect(chosen(page)).toContainText('Critic · stays on in this conversation');
  await expect(composer(page)).not.toHaveAttribute('placeholder', /plan/i);

  await page.reload();
  await expect(chosen(page)).toContainText('Critic');
  await chosen(page).getByRole('button', { name: 'Take Critic off' }).click();
  await expect(chosen(page)).toBeHidden();
  await expect(page.locator('button.mode-pill-btn')).toBeFocused();
  const asCritic = page.locator('.agent-name-tag', { hasText: ' as Critic' });
  const before = await asCritic.count();
  await send(page, 'And a third one?');
  await expect(page.locator('.user-bubble')).toHaveCount(2);
  await expect(page.locator('.agent-name-tag').last()).not.toContainText(' as ');
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
  await expect(asCritic).toHaveCount(before);
});

test('a skill is for one message unless it is kept', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  await row(page, 'Read before you sign').locator('.option-card').click();
  expect((await send(page, 'The contract is below')).skills).toEqual(['read-before-you-sign']);
  await expect(chosen(page)).toBeHidden();
  await expect(page.locator('.user-bubble-meta')).toHaveText(/^Read before you sign·Auto·/);

  await page.locator('button.mode-pill-btn').click();
  await modes(page).getByRole('button', { name: /^Library Roles, skills, workflows and scheduled tasks/ }).click();
  await row(page, 'Read before you sign').locator('.option-card').click();
  await chosen(page).getByRole('button', { name: 'Keep Read before you sign on' }).click();
  await expect(chosen(page)).toContainText('stays on in this conversation');
  await page.reload();
  await expect(chosen(page)).toContainText('Read before you sign · stays on in this conversation');
  expect((await send(page, 'And this one?')).skills).toBeUndefined();
  await expect(chosen(page)).toBeVisible();
});

test('what a thing works better with can be switched on beside it, and is never on by itself', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  await row(page, 'Troubleshooter').locator('.option-card').click();
  await expect(chosen(page)).toContainText('Works better with web search. It is off here.');
  await expect(page.locator('button.access-chip')).toContainText('Chat only');
  await chosen(page).getByRole('button', { name: 'Switch it on' }).click();
  await expect(chosen(page)).not.toContainText('Works better');
  await expect(page.locator('button.access-chip')).toContainText('Web');
});

test('going back leads from a page to the same place in the list, and from there to the conversation', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  const body = sheet(page).locator('.library-list .sheet-body');
  await sheet(page).getByRole('button', { name: 'About Bug hunter' }).scrollIntoViewIfNeeded();
  const place = await body.evaluate((el) => el.scrollTop);
  expect(place).toBeGreaterThan(0);
  await sheet(page).getByRole('button', { name: 'About Bug hunter' }).click();
  await expect(title(page)).toHaveText('Bug hunter');
  await expect(title(page)).toBeFocused();
  await page.goBack();
  await expect(title(page)).toHaveText('Library');
  expect(await body.evaluate((el) => el.scrollTop)).toBe(place);
  await sheet(page).getByRole('button', { name: 'Make your own', exact: true }).click();
  await sheet(page).getByRole('button', { name: /^A role/ }).click();
  await expect(title(page)).toHaveText('New role');
  await page.goBack();
  await expect(title(page)).toHaveText('Make your own');
  await sheet(page).getByRole('button', { name: 'Back', exact: true }).click();
  await expect(title(page)).toHaveText('Library');
  await page.goBack();
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
});

test('two lines are added to a role, and its example goes into the box', async ({ page }) => {
  await page.goto('/');
  const about = await openAbout(page, 'Editor');
  await expect(about.getByText('Tried with Claude models only so far.')).toBeVisible();
  await about.getByRole('button', { name: 'Show all' }).click();
  await expect(about.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  await about.getByRole('textbox', { name: 'Your two lines' }).fill('I run a small bakery.');
  await expect(about.getByText('Saved', { exact: true })).toBeVisible();
  expect((await list(page)).find(({ item }) => item.id === 'editor')).toMatchObject({ note: 'I run a small bakery.', changed: false });
  await about.getByRole('button', { name: 'Put the example in the box' }).click();
  await expect(sheet(page)).toBeHidden();
  await expect(composer(page)).toHaveValue(/invoice/);
  await expect(chosen(page)).toContainText('Editor');
});

test('what one gets is shown like an answer, with room between its paragraphs', async ({ page }) => {
  await page.goto('/');
  const about = await openAbout(page, 'Complaint with a deadline');
  await about.getByRole('button', { name: 'Show all' }).click();
  const gaps = await about.locator('.about-sample .markdown-body').evaluate((el) =>
    [...el.querySelectorAll('p')].flatMap((p) =>
      p.nextElementSibling ? [p.nextElementSibling.getBoundingClientRect().top - p.getBoundingClientRect().bottom] : [],
    ),
  );
  expect(gaps.length).toBeGreaterThan(3);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8);
});

test('ours can be changed in every word and put back', async ({ page }) => {
  await page.goto('/');
  const about = await openAbout(page, 'Sounding board');
  await about.getByRole('button', { name: 'See and change every word' }).click();
  const words = about.getByRole('textbox', { name: /What should it do/ });
  const original = await words.inputValue();
  expect(original.length).toBeGreaterThan(200);
  await words.fill('Only ask me questions.');
  await about.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(about.getByText('You changed the words. Updates of AI-Collab do not touch them.')).toBeVisible();
  await about.getByRole('button', { name: 'Back to the original' }).click();
  await expect(about.getByText('You changed the words.')).toBeHidden();
  await toast(page, 'It is the original again.').getByRole('button', { name: 'Undo' }).click();
  await expect(about.getByText('You changed the words.')).toBeVisible();
  await about.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(about.getByRole('region', { name: 'Mine' }).locator('.library-row')).toHaveCount(1);
});

test('a role of one’s own is written, used, copied and deleted', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  const box = sheet(page);
  await box.getByRole('button', { name: 'Make your own', exact: true }).click();
  await box.getByRole('button', { name: /^A role/ }).click();
  await expect(box.getByText('A role changes how an agent answers. It never lets it use more.')).toBeVisible();
  await box.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(box.getByRole('alert')).toHaveText('Give it a name.');
  await box.getByRole('textbox', { name: 'Name', exact: true }).fill('Editor');
  await box.getByRole('textbox', { name: /What should it do/ }).fill('Plan it in small steps.');
  await box.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(box.getByRole('alert')).toHaveText('"Editor" is taken already. Choose another name.');
  await box.getByRole('textbox', { name: 'Name', exact: true }).fill('Garden planner');
  await box.getByRole('textbox', { name: 'What does it ask you?' }).fill('What do you want to grow?');
  await box.getByRole('button', { name: 'Save and use' }).click();
  await expect(box).toBeHidden();
  await expect(chosen(page)).toContainText('Garden planner · stays on in this conversation');
  await expect(composer(page)).toHaveAttribute('placeholder', 'What do you want to grow?');

  await chosen(page).getByRole('button', { name: 'About Garden planner' }).click();
  await expect(title(page)).toHaveText('Garden planner');
  await box.getByRole('button', { name: 'Make a copy' }).click();
  await expect(box.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Copy of Garden planner');
  await box.getByRole('button', { name: 'Cancel' }).click();
  await box.getByRole('button', { name: 'Delete' }).click();
  await expect(title(page)).toHaveText('Library');
  await expect(row(page, 'Garden planner')).toHaveCount(0);
  await toast(page, 'Deleted "Garden planner"').getByRole('button', { name: 'Undo' }).click();
  await expect(row(page, 'Garden planner')).toHaveCount(1);
});

test('what was written and not saved can be put back', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  const box = sheet(page);
  await box.getByRole('button', { name: 'Make your own', exact: true }).click();
  await box.getByRole('button', { name: /^A skill/ }).click();
  await box.getByRole('textbox', { name: 'Name', exact: true }).fill('Recipe card');
  await box.getByRole('button', { name: 'Close' }).click();
  await toast(page, '“Recipe card” was not saved.').getByRole('button', { name: 'Put it back' }).click();
  await expect(box.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Recipe card');
});

test('a workflow of one’s own is made of steps that know each other', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  const box = sheet(page);
  await box.getByRole('button', { name: 'Make your own', exact: true }).click();
  await box.getByRole('button', { name: /^A workflow/ }).click();
  await box.getByRole('textbox', { name: 'Name', exact: true }).fill('Two looks');
  const steps = box.locator('.step-card');
  await steps.nth(0).getByRole('textbox', { name: 'Its name' }).fill('Look');
  await steps.nth(0).getByRole('textbox', { name: 'What happens in this step?' }).fill('Look at it.');
  await steps.nth(0).getByRole('radio', { name: '2', exact: true }).click();
  await box.getByRole('button', { name: 'Add a step' }).click();
  await expect(steps.nth(1)).toContainText('You read this one. Say that it should write the finished thing.');
  await expect(steps.nth(1).getByRole('combobox', { name: 'Who does it' }).locator('option:checked')).toHaveText('A different agent than for “Look”');
  const reads = steps.nth(1).getByRole('group', { name: 'What else does it read, besides the conversation?' });
  await expect(reads.getByRole('button', { name: 'Look' })).toHaveAttribute('aria-pressed', 'true');
  await expect(reads.getByRole('button', { name: 'Nothing else' })).toHaveAttribute('aria-pressed', 'false');
  await steps.nth(1).getByRole('textbox', { name: 'What happens in this step?' }).fill('Write what both saw.');
  await expect(box.locator('.step-way')).toContainText('like 3 questions');
  await box.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(toast(page, 'Saved. It stands at the top')).toBeVisible();
  const saved = (await list(page)).find(({ from }) => from === 'own')!;
  expect(saved.item).toMatchObject({
    title: 'Two looks',
    steps: [
      { title: 'Look', agents: 2, who: 'any', reads: 'conversation' },
      { title: 'Step 2', agents: 1, who: { not: [1] }, reads: [1] },
    ],
  });
});

test('a workflow for two agents says that only one can answer, and begins nothing', async ({ page }) => {
  await page.route('**/api/providers/health**', async (route) => {
    const { providers } = (await (await route.fetch()).json()) as { providers: { provider: string }[] };
    const onlyOne = providers.map((one) => ({ ...one, ready: one.provider === 'claude' }));
    await route.fulfill({ json: { providers: onlyOne } });
  });
  const made: string[] = [];
  page.on('request', (r) => r.method() === 'POST' && /\/api\/threads/.test(r.url()) && made.push(r.url()));
  await page.goto('/');
  const why = 'Fresh ideas needs 2 agents. Only Claude can answer now.';
  await openAbout(page, 'Fresh ideas');
  await expect(sheet(page).getByText(why)).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Use it', exact: true }).click();
  await expect(chosen(page)).toContainText(why);
  await expect(chosen(page)).not.toContainText('every step');
  await composer(page).fill('A name for a bakery');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(toast(page, why)).toBeVisible();
  await expect(composer(page)).toHaveValue('A name for a bakery');
  expect(made).toEqual([]);
  expect(new URL(page.url()).pathname).toBe('/');
});

test('a workflow answers in place of the agents that are chosen, until another way of asking is', async ({ page }) => {
  await page.goto('/');
  const pill = page.locator('button.mode-pill-btn');
  const agents = page.getByRole('group', { name: 'Select AI agents' });
  await pill.click();
  await modes(page).getByRole('button', { name: /^Ask Selected/ }).click();
  await page.keyboard.press('Escape');
  await expect(pill).toHaveText(/^Ask Selected/);
  await expect(agents).toBeVisible();

  await openLibrary(page);
  await row(page, 'Write, check, finish').locator('.option-card').click();
  await expect(chosen(page)).toContainText('Write, check, finish');
  await expect(pill).toHaveText(/^Workflow/);
  await expect(agents).toBeHidden();

  await pill.click();
  await expect(modes(page)).toContainText('“Write, check, finish” is chosen for your next message. What you choose below takes its place');
  await modes(page).getByRole('button', { name: /^Ask Selected/ }).click();
  await page.keyboard.press('Escape');
  await expect(chosen(page)).toBeHidden();
  await expect(pill).toHaveText(/^Ask Selected/);
  await expect(agents).toBeVisible();
});

test('a workflow says who does it when others cannot look at a picture', async ({ page }) => {
  await page.route('**/api/providers/health**', async (route) => {
    const { providers } = (await (await route.fetch()).json()) as { providers: ProviderHealth[] };
    for (const one of providers) one.capabilities.supportsImages = one.provider === 'codex';
    await route.fulfill({ json: { providers } });
  });
  await page.goto('/');
  await openLibrary(page);
  await row(page, 'Write, check, finish').locator('.option-card').click();
  await page.locator('input.hidden-file-input').setInputFiles('tests/e2e/fixtures/tiny.png');
  await expect(page.locator('.attachment-warning')).toHaveText(/cannot look at pictures, so only ChatGPT will answer\.$/);
  await chosen(page).getByRole('button', { name: 'Take Write, check, finish off' }).click();
  await expect(page.locator('.attachment-warning')).toBeHidden();
});

test('what another device deletes is named, and holds up nothing else', async ({ page }) => {
  const item = { kind: 'skill', id: 'e2e-table', title: 'Price table', description: '', card: 'A table', ask: '', example: '', sample: '', text: 'Make a table.', files: [], needs: [], helps: [], prefer: [] };
  const address = `/api/library/skill/${item.id}`;
  expect((await page.request.put(address, { data: { item } })).ok()).toBe(true);
  await page.goto('/');
  await openLibrary(page);
  await row(page, 'Price table').locator('.option-card').click();
  await chosen(page).getByRole('button', { name: 'About Price table' }).click();
  await expect(title(page)).toHaveText('Price table');
  await page.request.delete(address);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(title(page)).toHaveText('Library');
  await expect.poll(() => page.evaluate(() => (window.history.state as { panels?: number } | null)?.panels)).toBe(1);
  await page.goBack();
  await expect(sheet(page)).toBeHidden();
  await expect(chosen(page)).toContainText('This is not in your library any more.');

  await composer(page).fill('Apples and pears');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(toast(page, 'This is not in your library any more.')).toBeVisible();
  await expect(composer(page)).toHaveValue('Apples and pears');
  await chosen(page).getByRole('button', { name: 'Take Price table off' }).click();
  expect((await send(page, 'Apples and pears')).skills).toBeUndefined();
});

test('a name that is one long word stays inside its card', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const item = { kind: 'role', id: 'e2e-long', title: 'W'.repeat(40), description: '', card: 'm'.repeat(120), ask: '', example: '', sample: '', text: 'Plan it.', files: [], needs: [], helps: [], prefer: [] };
  expect((await page.request.put(`/api/library/role/${item.id}`, { data: { item } })).ok()).toBe(true);
  const isInside = (el: Element) => el.scrollWidth <= el.clientWidth;
  await page.goto('/');
  await openLibrary(page);
  const inList = row(page, item.title).locator('.option-card');
  expect(await inList.evaluate(isInside)).toBe(true);
  await expectFits(page, sheet(page));
  await inList.click();
  await expectFits(page, chosen(page));
  await send(page, 'Plan my week');
  await expect(page.locator('.agent-name-tag', { hasText: item.title }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  // What was used last is offered first.
  await page.goto('/');
  const card = cards(page).locator('.option-card', { hasText: item.title });
  await expect(card).toBeVisible();
  expect(await card.evaluate(isInside)).toBe(true);
});

test('without the Mac the library can be read, and nothing is lost', async ({ page, baseURL }) => {
  const proxy = await startProxy(baseURL!);
  try {
    await page.goto(proxy.url);
    await openAbout(page, 'Editor');
    proxy.instead = () => 'drop';
    await sheet(page).getByRole('textbox', { name: 'Your two lines' }).fill('I run a small bakery.');
    await expect(sheet(page).getByText('Not saved: your Mac cannot be reached. It stays here until it can.')).toBeVisible();
    proxy.instead = () => null;
    await expect(sheet(page).getByText('Saved', { exact: true })).toBeVisible({ timeout: 30_000 });
  } finally {
    await proxy.stop();
  }
});

for (const size of [{ width: 360, height: 640 }, { width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  for (const text of [16, 28]) {
    test(`everything fits at ${size.width} x ${size.height} with text of ${text}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto('/');
      await page.evaluate((px) => (document.documentElement.style.fontSize = `${px}px`), text);
      await expect(cards(page)).toBeVisible();
      await expectFits(page, cards(page));
      await openLibrary(page);
      await expectFits(page, sheet(page));
      await sheet(page).getByRole('button', { name: 'About Read before you sign' }).click();
      await expectFits(page, sheet(page));
      await sheet(page).getByRole('button', { name: 'Back', exact: true }).click();
      await sheet(page).getByRole('button', { name: 'About Fresh ideas' }).click();
      await sheet(page).getByRole('button', { name: 'See and change every word' }).click();
      await expectFits(page, sheet(page));
      await sheet(page).getByRole('button', { name: 'Close' }).click();
      for (const name of ['Troubleshooter', 'Read before you sign', 'Complaint with a deadline']) {
        await openLibrary(page);
        await row(page, name).locator('.option-card').click();
      }
      await expect(chosen(page)).toContainText('Complaint with a deadline');
      await expectFits(page, chosen(page));
      // The whole question can be read.
      expect(await composer(page).evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
      await expect(composer(page)).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: 'Send prompt' })).toBeInViewport({ ratio: 1 });
    });
  }
}
