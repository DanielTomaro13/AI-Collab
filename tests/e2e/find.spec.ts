import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { SearchAnswer, SearchHit } from '../../src/shared/search.js';
import {
  THREAD_ID,
  emit,
  fakeMessage,
  fakeRun,
  fakeThread,
  finishedTeamConversation,
  openFake,
  teamConversation,
  type FakeConversation,
} from './fakes.js';

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const field = (page: Page) => page.getByRole('searchbox', { name: 'Search your conversations' });
const row = (page: Page, text: string) => page.locator('.thread-item', { hasText: text });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** Asks on the real server and names the conversation after the question. */
async function ask(page: Page, text: string): Promise<string> {
  await page.goto('/');
  await composer(page).fill(text);
  await button(page, 'Send prompt').click();
  await expect(page.locator('.message-card-footer').first()).toBeVisible();
  await expect(composer(page)).toBeVisible();
  const id = new URL(page.url()).pathname.replace('/t/', '');
  await page.request.patch(`/api/threads/${id}`, { data: { title: text } });
  await page.reload();
  await expect(page.locator('.top-bar-title')).toHaveText(text);
  return id;
}

/** A word that no other test and no earlier run has used, because they share one server. */
const newWord = () => `w${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;

const openList = (page: Page) => button(page, 'Open conversations').click();
const openMenu = (page: Page) => page.locator('.top-bar-title').getByRole('button').click();

/** The search of a conversation that only the test knows. */
async function findOnly(page: Page, hit: Partial<SearchHit>, terms: string[]): Promise<void> {
  const answer: SearchAnswer = {
    terms,
    more: false,
    conversations: [
      {
        threadId: THREAD_ID,
        title: 'Plan the shop launch',
        archived: false,
        updatedAt: Date.now(),
        moreHits: 0,
        hits: [
          {
            messageId: '',
            role: 'assistant',
            kind: 'reply',
            agentId: 'claude',
            stepRoleLabel: null,
            createdAt: Date.now(),
            excerpt: '',
            ...hit,
          },
        ],
      },
    ],
  };
  await page.route('**/api/search?**', (route) => route.fulfill({ json: answer }));
}

/** Twelve questions with long answers, and one word that is only in the middle of one of them. */
function longConversation(): FakeConversation {
  const filler = (n: number) =>
    Array.from({ length: 12 }, (_, i) => `### Point ${n}.${i}\n\n${'A sentence that takes some room. '.repeat(6)}`).join('\n\n');
  const start = Date.now() - 3_600_000;
  const turns = Array.from({ length: 12 }, (_, i) => i);
  return teamConversation({
    thread: fakeThread({ defaultMode: 'parallel' }),
    runs: turns.map((i) =>
      fakeRun({
        id: `run-${i}`,
        mode: 'parallel',
        status: 'completed',
        selectedAgents: ['claude'],
        triggerMsgId: `question-${i}`,
        startedAt: start + i * 60_000,
        finishedAt: start + i * 60_000 + 30_000,
      }),
    ),
    messages: turns.flatMap((i) => [
      fakeMessage({
        id: `question-${i}`,
        runId: `run-${i}`,
        role: 'user',
        kind: 'prompt',
        agentId: null,
        content: `Question number ${i}?`,
        createdAt: start + i * 60_000,
      }),
      fakeMessage({
        id: `answer-${i}`,
        runId: `run-${i}`,
        content: i === 5 ? `${filler(i)}\n\nThe **lighthouse** is open.\n\n${filler(i)}` : filler(i),
        createdAt: start + i * 60_000 + 1000,
      }),
    ]),
  });
}

/** Where the found word is, in parts of the height of the conversation. */
const wordPosition = (page: Page) =>
  page.evaluate(() => {
    const feed = document.querySelector('.feed-container')!.getBoundingClientRect();
    const [word] = [...(CSS.highlights.get('found-words') ?? [])] as Range[];
    return word ? (word.getBoundingClientRect().top - feed.top) / feed.height : -1;
  });

test.describe('Search', () => {
  test('finds a word in a question and opens the conversation there', async ({ page }) => {
    const word = newWord();
    await ask(page, `Where do ${word}s sleep`);
    await ask(page, 'Where do otters sleep');
    await openList(page);
    await field(page).fill(word.toUpperCase());
    const hit = page.locator('.found-hit', { hasText: 'You' });
    await expect(hit).toContainText(`Where do ${word}s sleep`);
    await expect(hit.locator('mark')).toHaveText(word);
    await expect(page.locator('.thread-item:visible')).toHaveCount(0);
    await hit.click();
    await expect(page.locator('.user-bubble')).toBeInViewport();
    await expect(page.locator('.user-bubble')).toContainText(`Where do ${word}s sleep`);
    await expect(page.locator('.thread-drawer')).not.toBeInViewport();

    // The results are still there for the next one, until they are cleared.
    await openList(page);
    await expect(hit).toBeVisible();
    await button(page, 'Clear the search').click();
    await expect(field(page)).toBeFocused();
    await expect(row(page, 'Where do otters sleep').first()).toBeVisible();
  });

  test('says when there is nothing, and that every word counts', async ({ page }) => {
    await page.goto('/');
    await openList(page);
    await field(page).fill('qqqxyz "');
    await expect(page.getByText('Nothing found')).toBeVisible();
    await field(page).fill('qqqxyz zzzyx');
    await expect(page.getByText('All the words have to be in one conversation.')).toBeVisible();
    await field(page).fill('?');
    await expect(page.getByText('Type a little more.')).toBeVisible();
    await field(page).press('Escape');
    await expect(field(page)).toHaveValue('');
    await expect(page.locator('.thread-drawer')).toBeInViewport();
  });

  test('shows the word in the middle of a long answer, and stays there until the owner moves', async ({ page, browserName }) => {
    await findOnly(page, { messageId: 'answer-5', excerpt: 'The lighthouse is open.' }, ['lighthouse']);
    await openFake(page, longConversation());
    await openList(page);
    await field(page).fill('lighthouse');
    await page.locator('.found-hit').click();
    await expect.poll(() => wordPosition(page)).toBeGreaterThan(0.1);
    expect(await wordPosition(page)).toBeLessThan(0.7);
    await expect(page.getByRole('button', { name: 'New text' })).toHaveCount(0);

    // Something above it grows, as a picture does that is loaded late.
    const before = await wordPosition(page);
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('.user-bubble')!.style.minHeight = '700px';
    });
    await page.waitForTimeout(200);
    expect(await wordPosition(page)).toBeCloseTo(before, 1);

    const feed = page.locator('.feed-container');
    await feed.hover();
    if (browserName === 'webkit') {
      // There is no wheel on a phone. A finger first presses, then the page moves.
      await feed.dispatchEvent('pointerdown');
      await feed.evaluate((el) => el.scrollBy(0, 5000));
    } else {
      await page.mouse.wheel(0, 5000);
    }
    await expect.poll(() => wordPosition(page)).toBeLessThan(0);
    const scrolled = await wordPosition(page);
    await emit(page, 'message.started', {
      message: fakeMessage({ id: 'late', runId: 'run-11', agentId: 'grok', content: 'One more answer.' }),
    });
    await expect(page.getByText('One more answer.')).toBeAttached();
    expect(await wordPosition(page)).toBeCloseTo(scrolled, 1);
  });

  test('opens a part of the work of a team that the page does not show', async ({ page }) => {
    const hit = { messageId: 'draft-s2', kind: 'subtask', agentId: 'codex', stepRoleLabel: 'Accountant' } as const;
    await findOnly(page, { ...hit, excerpt: 'Hosting costs 40 euros a month.' }, ['hosting']);
    await openFake(page, finishedTeamConversation());
    await openList(page);
    await field(page).fill('hosting');
    await expect(page.locator('.found-hit')).toContainText('ChatGPT · Accountant');
    await page.locator('.found-hit').click();
    const text = page.getByRole('dialog', { name: 'ChatGPT · Accountant' });
    await expect(text).toContainText('Hosting costs 40 euros a month.');
    expect(await page.evaluate(() => CSS.highlights.get('found-words')?.size)).toBe(1);
  });

  test('is not offered without the Mac, which does the searching', async ({ page }) => {
    await ask(page, 'Where do badgers sleep');
    await page.route('**/api/**', (route) => route.abort('internetdisconnected'));
    await page.context().setOffline(true);
    await expect(page.getByText('No internet connection.')).toBeVisible();
    await openList(page);
    await expect(page.getByText('Searching needs your Mac.')).toBeVisible();
    await expect(field(page)).toHaveCount(0);
    await page.getByRole('tab', { name: 'Archived' }).click();
    await expect(page.getByText('Archived conversations are kept on your Mac.')).toBeVisible();
    await button(page, 'Close conversations').click();
    await openMenu(page);
    await expect(page.getByText('This works again when your Mac can be reached.')).toBeVisible();
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Archive' })).toBeDisabled();
  });
});

test.describe('The list', () => {
  test('has an archive that conversations go to and come back from', async ({ page }) => {
    const word = newWord();
    const name = `Where do ${word} sleep`;
    await ask(page, name);
    await openMenu(page);
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText(`Archived "${name}"`)).toBeVisible();

    await openList(page);
    await expect(page.getByRole('heading', { name: 'Today' })).toHaveCount(1);
    await expect(row(page, name)).toHaveCount(0);
    await field(page).fill(word);
    await expect(page.locator('.found-item').first()).toContainText('Archived');
    await field(page).fill('');

    await page.getByRole('tab', { name: 'Archived' }).click();
    await row(page, name).getByRole('button', { name: 'Bring back' }).click();
    await expect(row(page, name)).toHaveCount(0);
    await page.getByRole('tab', { name: 'All' }).click();
    await expect(row(page, name)).toHaveCount(1);
  });

  test('takes a deleted conversation out of the archive and of the search at once, and back', async ({ page, browserName }) => {
    const word = newWord();
    const name = `Where do ${word} sleep`;
    const id = await ask(page, name);
    await page.request.patch(`/api/threads/${id}`, { data: { archived: true } });
    await page.goto('/');
    await openList(page);
    await page.getByRole('tab', { name: 'Archived' }).click();
    const listed = row(page, name);
    await listed.getByRole('button', { name: 'Delete conversation' }).click();
    await expect(listed).toHaveCount(0);
    await field(page).fill(word);
    await expect(page.getByText('Nothing found')).toBeVisible();
    await button(page, 'Undo').click();
    // The message is outside of the list, so the list closes where a tapped button gets the focus.
    if (browserName !== 'webkit') {
      await expect(page.locator('.thread-drawer')).not.toBeInViewport();
      await openList(page);
    }
    await expect(page.locator('.found-title', { hasText: name })).toBeVisible();
    await field(page).fill('');
    await expect(listed).toHaveCount(1);
    await page.getByRole('tab', { name: 'All' }).click();
    await expect(listed).toHaveCount(0);
  });

  test('goes on at the next conversation when one is archived with the keyboard', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const word = newWord();
    for (const title of [`First ${word}`, `Second ${word}`, `Third ${word}`]) {
      await page.request.post('/api/threads', { data: { title } });
    }
    await page.goto('/');
    await row(page, `Second ${word}`).getByRole('button', { name: 'Archive conversation' }).focus();
    await page.keyboard.press('Enter');
    await expect(row(page, `Second ${word}`)).toHaveCount(0);
    await expect(row(page, `First ${word}`).locator('.thread-item-title-btn')).toBeFocused();
  });

  test('does not archive a conversation while agents work in it', async ({ page }) => {
    await openFake(page, teamConversation());
    await openMenu(page);
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByText('Agents are still at work here.')).toBeVisible();
    await expect(page).toHaveURL(/fake-thread/);
  });
});

test('a phone is asked where to put a saved conversation', async ({ page }) => {
  await page.addInitScript(() => {
    const shared: { name: string; text: string }[] = [];
    Object.assign(window, { shared });
    Object.defineProperty(navigator, 'canShare', { value: () => true });
    Object.defineProperty(navigator, 'share', {
      value: async ({ files }: { files: File[] }) => {
        shared.push({ name: files[0]!.name, text: await files[0]!.text() });
      },
    });
  });
  await ask(page, 'Where do otters sleep');
  await openMenu(page);
  await page.getByRole('dialog').getByRole('button', { name: 'Save as a file' }).click();
  const shared = () => page.evaluate(() => (window as unknown as { shared: { name: string; text: string }[] }).shared);
  await expect.poll(async () => (await shared()).length).toBe(1);
  const [file] = await shared();
  expect(file!.name).toMatch(/\.md$/);
  expect(file!.text).toContain('Where do otters sleep');
  await expect(page.getByText('Saved in your downloads')).toHaveCount(0);
});

test('the menu of a conversation renames it and saves it as a file with its name', async ({ page }) => {
  // Without a sheet for sharing, which would cover the page, it goes to the downloads.
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', { value: undefined }));
  await ask(page, 'Where do foxes sleep');
  await openMenu(page);
  await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'New name' }).fill('Foxes: where & when?');
  await button(page, 'Save').click();
  await expect(page.locator('.top-bar-title')).toHaveText('Foxes: where & when?');

  await openMenu(page);
  const saving = page.waitForEvent('download');
  await page.getByRole('dialog').getByRole('button', { name: 'Save as a file' }).click();
  const file = await saving;
  expect(file.suggestedFilename()).toBe('Foxes where & when.md');
  const text = await readFile((await file.path())!, 'utf8');
  expect(text).toMatch(/^# Foxes: where & when\?\n/);
  expect(text).toMatch(/## Question 1 · \d+ \w+ \d{4}, \d\d:\d\d\n\nWhere do foxes sleep\n/);
  expect(text).toMatch(/### Answer · \w+ · \d\d:\d\d\n/);
  await expect(page.getByText('Saved in your downloads')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
