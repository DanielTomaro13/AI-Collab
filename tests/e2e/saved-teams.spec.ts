import { expect, test, type Locator, type Page } from '@playwright/test';
import type { SavedTeam, TeamSettings } from '../../src/shared/saved-teams.js';
import type { ProviderHealth, ProviderId } from '../../src/shared/types.js';
import { expectSavedOnDevice } from './saved.js';
import { startProxy } from './servers.js';

const NEWSLETTER = {
  name: 'Newsletter',
  mode: 'council',
  agents: ['antigravity', 'claude', 'grok'],
  jobs: { claude: 'Writes the text', grok: 'Checks numbers and sources' },
  webAccess: true,
} as const;

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const pill = (page: Page) => page.locator('button.mode-pill-btn');
const note = (page: Page) => page.locator('.team-note');
const modeSheet = (page: Page) => page.locator('dialog[aria-labelledby="mode-sheet-title"]');
const teamsSheet = (page: Page) => page.locator('dialog[aria-labelledby="teams-sheet-title"]');
const onStart = (page: Page) => page.locator('.empty-state').getByRole('region', { name: 'My teams' });
const member = (page: Page, name: string) =>
  page.locator('.agent-picker-row').getByRole('button', { name: new RegExp(name) });

async function listTeams(page: Page): Promise<SavedTeam[]> {
  return ((await (await page.request.get('/api/teams')).json()) as { teams: SavedTeam[] }).teams;
}

async function removeTeams(page: Page): Promise<void> {
  for (const team of await listTeams(page)) await page.request.delete(`/api/teams/${team.id}`);
}

async function saveTeam(page: Page, id: string, team: Partial<Record<keyof TeamSettings, unknown>>) {
  const res = await page.request.put(`/api/teams/${id}`, { data: { team } });
  expect(res.ok()).toBe(true);
}

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
}

async function openTeams(page: Page): Promise<Locator> {
  await onStart(page).getByRole('button', { name: /^(All \d+|Change)$/ }).click();
  await expect(teamsSheet(page)).toBeVisible();
  return teamsSheet(page);
}

async function expectNoSidewaysScroll(page: Page, box: Locator): Promise<void> {
  expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

test.beforeEach(async ({ page }) => {
  await removeTeams(page);
  await page.route('**/api/usage**', (route) => route.fulfill({ json: { providers: [] } }));
});
test.afterEach(({ page }) => removeTeams(page));

test('a combination is saved once and starts with one tap afterwards', async ({ page }) => {
  await page.goto('/');
  await expect(onStart(page).getByRole('button', { name: /Make your own team/ })).toBeVisible();

  await pill(page).click();
  await expect(modeSheet(page).getByRole('button', { name: 'Save as my team' })).toHaveCount(0);
  await modeSheet(page).getByRole('button', { name: /^Ask Selected/ }).click();
  await modeSheet(page).getByRole('button', { name: 'Save as my team' }).click();
  await expect(modeSheet(page)).toBeHidden();

  const editor = teamsSheet(page);
  await expect(editor.getByRole('combobox', { name: 'How they work' })).toHaveValue('parallel');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor.getByRole('alert')).toHaveText('Give the team a name.');
  await editor.getByRole('textbox', { name: 'Name' }).fill('Two views');
  await editor.getByRole('switch', { name: 'Antigravity' }).click();
  await editor.getByRole('switch', { name: 'ChatGPT' }).click();
  await editor.getByRole('textbox', { name: 'Job of Claude' }).fill('Says what speaks for it');
  await editor.getByRole('textbox', { name: 'Job of Grok' }).fill('Says what speaks against it');
  await editor.getByRole('switch', { name: /Web search/ }).click();
  await expectNoSidewaysScroll(page, editor.locator('.sheet-body'));
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(pill(page)).toContainText('Two views');
  await expect(page.locator('button.access-chip')).toHaveText('Web');

  // Later, in a new conversation.
  await page.goto('/');
  await expect(pill(page)).not.toContainText('Two views');
  await onStart(page).getByRole('button', { name: /Two views/ }).click();
  await expect(pill(page)).toContainText('Two views');
  await expect(member(page, 'Claude')).toHaveAttribute('aria-pressed', 'true');
  await expect(member(page, 'Antigravity')).toHaveAttribute('aria-pressed', 'false');
  await expect(note(page)).toHaveCount(0);

  const started = page.waitForRequest((r) => r.url().endsWith('/runs') && r.method() === 'POST');
  await send(page, 'Should we open a second shop?');
  expect((await started).postDataJSON()).toMatchObject({
    routing: 'manual',
    mode: 'parallel',
    selectedAgents: ['claude', 'grok'],
  });
  await expect(page.locator('.user-bubble-meta')).toContainText('Two views');
  await expect(page.locator('.message-card-footer')).toHaveCount(2);

  // It stays with the conversation, and so do the jobs after the team is gone.
  await removeTeams(page);
  await page.reload();
  await expect(pill(page)).toContainText('Two views');
  const strip = page.getByRole('region', { name: 'Who did what' });
  await strip.getByRole('button', { name: /Who did what/ }).click();
  await expect(strip.locator('button[data-agent="claude"]')).toContainText('Says what speaks for it');
  await expect(strip.locator('button[data-agent="grok"]')).toContainText('Says what speaks against it');
});

test('what is changed afterwards counts only here, and there is a way back', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Newsletter/ }).click();
  await expect(member(page, 'Grok')).toHaveAttribute('aria-pressed', 'true');
  await member(page, 'Grok').click();
  await expect(note(page)).toContainText('Changed for this conversation. The team “Newsletter” stays as you saved it.');
  await note(page).getByRole('button', { name: 'Change back' }).click();
  await expect(note(page)).toHaveCount(0);
  await expect(member(page, 'Grok')).toHaveAttribute('aria-pressed', 'true');

  await send(page, 'What goes into the next one?');
  await expect(page.locator('.user-bubble-meta')).toContainText('Newsletter');
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30_000 });
  await member(page, 'Grok').click();
  await expect(note(page)).toContainText('Changed for this conversation');
  await page.reload();
  await expect(note(page)).toContainText('Changed for this conversation');
  expect((await listTeams(page))[0]).toMatchObject({ name: 'Newsletter', agents: NEWSLETTER.agents });

  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: 'Go on without it' }).click();
  await modeSheet(page).getByRole('button', { name: 'Done' }).click();
  await expect(note(page)).toHaveCount(0);
  await expect(pill(page)).toContainText('Work It Out');
});

test('the chosen team is taken out by a second tap', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  const card = onStart(page).getByRole('button', { name: /Newsletter/ });
  await card.click();
  await expect(card).toHaveAttribute('aria-pressed', 'true');
  await card.click();
  await expect(card).toHaveAttribute('aria-pressed', 'false');
  await expect(pill(page)).toContainText('Auto');
  await expect(page.locator('button.access-chip')).toHaveText('Chat only');
});

test('teams are renamed, copied and deleted, and deleting can be undone', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await saveTeam(page, 'decisions-1', { ...NEWSLETTER, name: 'Decisions' });
  await page.goto('/');
  const sheet = await openTeams(page);
  const name = sheet.getByRole('textbox', { name: 'Name' });
  const save = sheet.getByRole('button', { name: 'Save', exact: true });

  await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
  await name.fill('decisions ');
  await save.click();
  await expect(sheet.getByRole('alert')).toContainText('You already have a team called');
  await name.fill('Weekly letter');
  await save.click();
  await expect(sheet.getByRole('button', { name: 'Change Weekly letter' })).toBeVisible();

  await sheet.getByRole('button', { name: 'Change Weekly letter' }).click();
  await sheet.getByRole('button', { name: 'Copy this team' }).click();
  await expect(name).toHaveValue('Copy of Weekly letter');
  await expect(sheet.getByRole('textbox', { name: 'Job of Claude' })).toHaveValue('Writes the text');
  await save.click();
  await expect(sheet.locator('.team-row')).toHaveCount(3);

  await sheet.getByRole('button', { name: 'Change Decisions' }).click();
  await sheet.getByRole('button', { name: 'Delete' }).click();
  await expect(sheet.locator('.team-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(sheet.locator('.team-row')).toHaveCount(3);
  await expect(sheet.getByRole('button', { name: 'Change Decisions' })).toBeVisible();
  expect((await listTeams(page)).map((team) => team.name).sort()).toEqual([
    'Copy of Weekly letter',
    'Decisions',
    'Weekly letter',
  ]);
});

test('a relay keeps its steps and what each of them is for', async ({ page }) => {
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Make your own team/ }).click();
  const sheet = teamsSheet(page);
  await sheet.getByRole('button', { name: /Write and check/ }).click();
  await sheet.getByRole('textbox', { name: 'Step 1 role' }).fill('Write a letter to our members, warm and short');
  await expectNoSidewaysScroll(page, sheet.locator('.sheet-body'));
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await sheet.getByRole('button', { name: /^Write and check/ }).click();
  await expect(sheet).toBeHidden();
  await expect(pill(page)).toContainText('Write and check');

  const started = page.waitForRequest((r) => r.url().endsWith('/runs') && r.method() === 'POST');
  await send(page, 'The summer party is on 12 July');
  expect((await started).postDataJSON()).toMatchObject({
    mode: 'relay',
    relayConfig: [
      { agentId: 'codex', job: 'Write a letter to our members, warm and short' },
      { agentId: 'claude', job: 'Check facts and wording, then write the final text' },
    ],
  });
});

test('an agent and a folder that are missing are named, and the team works without them', async ({
  page,
}) => {
  await page.route('**/api/providers/health**', async (route) => {
    const res = await route.fetch();
    const { providers } = (await res.json()) as { providers: ProviderHealth[] };
    const out: ProviderId = 'grok';
    await route.fulfill({
      json: {
        providers: providers.map((p) => (p.provider === out ? { ...p, ready: false, authStatus: 'expired' } : p)),
      },
    });
  });
  await saveTeam(page, 'newsletter-1', { ...NEWSLETTER, workspaceId: 'folder-that-is-gone' });
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Newsletter/ }).click();
  await expect(page.getByText('The project folder of this team is not there any more')).toBeVisible();
  await expect(note(page)).toHaveText('Grok is not signed in. The others work without Grok.');
  const created = page.waitForRequest((r) => r.url().endsWith('/api/threads') && r.method() === 'POST');
  const started = page.waitForRequest((r) => r.url().endsWith('/runs') && r.method() === 'POST');
  await send(page, 'What goes into the next one?');
  expect((await created).postDataJSON()).toMatchObject({ workspaceId: null, team: { name: 'Newsletter' } });
  // The Mac decides who is ready, so it is told about everybody.
  expect((await started).postDataJSON()).toMatchObject({ selectedAgents: NEWSLETTER.agents });
});

test('a change on one device is seen on the other', async ({ page, context }) => {
  await page.goto('/');
  await send(page, 'Hello');
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
  const url = page.url();

  const other = await context.newPage();
  await other.goto(url);
  await expect(other.locator('.user-bubble')).toContainText('Hello');

  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.bringToFront();
  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: /Newsletter/ }).click();
  await expect(modeSheet(page)).toBeHidden();
  await expect(pill(other)).toContainText('Newsletter');
  await expect(member(other, 'Grok')).toHaveAttribute('aria-pressed', 'true');

  // The saved team changes meanwhile. The conversation keeps its own version until it is told.
  const [saved] = await listTeams(page);
  await page.request.put(`/api/teams/${saved!.id}`, {
    data: { team: { ...NEWSLETTER, quality: 'deep' }, basedOn: saved!.updatedAt },
  });
  await pill(other).click();
  await expect(modeSheet(other).getByText('was changed since. This conversation keeps the earlier version.')).toBeVisible();
  await modeSheet(other).getByRole('button', { name: 'Use the new version' }).click();
  await modeSheet(other).getByRole('button', { name: 'Done' }).click();
  await expect(pill(other)).toContainText('Deep');
  await expect(pill(page)).toContainText('Deep');
});

test('without the Mac teams can be chosen, and saving says what is needed', async ({
  page,
  baseURL,
}) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  const proxy = await startProxy(baseURL!);
  try {
    await page.goto(proxy.url);
    await send(page, 'Hello');
    await expect(page.locator('.message-card-footer')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
    const id = page.url().split('/').pop()!;

    proxy.instead = (path) => (path.startsWith('/api/') ? 'drop' : null);
    await pill(page).click();
    await modeSheet(page).getByRole('button', { name: /Newsletter/ }).click();
    await expect(pill(page)).toContainText('Newsletter');

    await pill(page).click();
    await modeSheet(page).getByRole('button', { name: /^(All \d+|Change)$/ }).click();
    await teamsSheet(page).getByRole('button', { name: 'Change Newsletter' }).click();
    await teamsSheet(page).getByRole('textbox', { name: 'Name' }).fill('Weekly letter');
    await teamsSheet(page).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(teamsSheet(page).getByRole('alert')).toContainText('Your Mac is needed to save a team');
    await teamsSheet(page).getByRole('button', { name: 'Close' }).click();

    proxy.instead = () => null;
    await expect.poll(() => page.locator('.status-banner').count()).toBe(0);
    await send(page, 'And now together');
    await expect(page.locator('.user-bubble-meta').last()).toContainText('Newsletter');
    const { thread } = (await (await page.request.get(`/api/threads/${id}`)).json()) as {
      thread: { team: { name: string } | null; webAccess: boolean };
    };
    expect(thread).toMatchObject({ team: { name: 'Newsletter' }, webAccess: true });

    // Opened again while the Mac is away, the app still knows the teams.
    await expectSavedOnDevice(page);
    proxy.instead = (path) => (path.startsWith('/api/') ? 'drop' : null);
    await page.reload();
    await expect(pill(page)).toContainText('Newsletter');
    await expect(note(page)).toHaveCount(0);
    await pill(page).click();
    await expect(modeSheet(page).getByRole('button', { name: /Newsletter/ })).toBeVisible();
  } finally {
    await proxy.stop();
  }
});

test.describe('on a computer', () => {
  test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });

  test('teams are chosen and changed beside the list of conversations', async ({ page }) => {
    await saveTeam(page, 'newsletter-1', NEWSLETTER);
    await page.goto('/');
    await expect(page.locator('[aria-label="Conversations"]')).toBeVisible();
    const sheet = await openTeams(page);
    await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
    await expectNoSidewaysScroll(page, sheet.locator('.sheet-body'));
    await sheet.getByRole('radio', { name: 'Deep' }).click();
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await sheet.getByRole('button', { name: /^Newsletter/ }).click();
    await expect(pill(page)).toContainText('Newsletter');
    await expect(pill(page)).toContainText('Deep');
  });
});
