import { expect, test, type Locator, type Page } from '@playwright/test';
import type { SavedTeam, TeamSettings } from '../../src/shared/saved-teams.js';
import type {
  ProviderHealth,
  ProviderId,
  RouteDecision,
  RunRecord,
  ThreadRecord,
} from '../../src/shared/types.js';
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

/** The real state of the Mac, with one agent changed. */
async function changeAgent(page: Page, agent: ProviderId, change: Partial<ProviderHealth>) {
  await page.route('**/api/providers/health**', async (route) => {
    const { providers } = (await (await route.fetch()).json()) as { providers: ProviderHealth[] };
    await route.fulfill({
      json: { providers: providers.map((p) => (p.provider === agent ? { ...p, ...change } : p)) },
    });
  });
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
  await page.waitForTimeout(300);
  await expect(page.locator('.toast-item')).toHaveText(['Saved. This conversation uses “Two views”.']);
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

  // Without the list from the Mac nobody knows whether the team is still there.
  await page.route('**/api/teams', (route) => route.abort());
  await removeTeams(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('ai-collab-cache');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const change = open.result.transaction('meta', 'readwrite');
          change.objectStore('meta').delete('savedTeams');
          change.oncomplete = () => resolve(open.result.close());
        };
      }),
  );
  await page.reload();
  await expect(note(page)).toContainText('The team “Newsletter” stays as you saved it.');
  await page.unroute('**/api/teams');
  await page.reload();
  await expect(note(page)).toContainText('Changed for this conversation.');
  await expect(note(page)).not.toContainText('stays as you saved it');
  await pill(page).click();
  const state = modeSheet(page).locator('.team-status [role="status"]');
  await expect(state).toHaveText('Changed for this conversation.');
  await modeSheet(page).getByRole('button', { name: 'Change back' }).click();
  await expect(state).toHaveText('This conversation uses “Newsletter”. The team was deleted, but it stays here.');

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
  await sheet.getByRole('button', { name: 'New team' }).click();
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Write and check');
  await sheet.getByRole('combobox', { name: 'How they work' }).selectOption('relay');
  await sheet.getByRole('button', { name: /^Remove step 3/ }).click();
  await sheet.getByRole('combobox', { name: 'Step 1 agent' }).selectOption('codex');
  await sheet.getByRole('textbox', { name: 'Step 1 role' }).fill('Write a letter to our members, warm and short');
  await sheet.getByRole('combobox', { name: 'Step 2 agent' }).selectOption('claude');
  await sheet.getByRole('textbox', { name: 'Step 2 role' }).fill('Check facts and wording, then write the final text');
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

test('an agent and a folder that are missing are named once, and the team works without them', async ({
  page,
}) => {
  await changeAgent(page, 'grok', { ready: false, authStatus: 'expired' });
  await saveTeam(page, 'newsletter-1', { ...NEWSLETTER, workspaceId: 'folder-that-is-gone' });
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Newsletter/ }).click();
  await expect(page.getByText('The project folder of this team is not there any more')).toBeVisible();
  await expect(note(page)).toHaveText('Grok needs a new login, so the others work without Grok.');
  const created = page.waitForRequest((r) => r.url().endsWith('/api/threads') && r.method() === 'POST');
  const started = page.waitForRequest((r) => r.url().endsWith('/runs') && r.method() === 'POST');
  await send(page, 'What goes into the next one?');
  expect((await created).postDataJSON()).toMatchObject({ workspaceId: null, team: { name: 'Newsletter' } });
  // The Mac decides who is ready, so it is told about everybody.
  expect((await started).postDataJSON()).toMatchObject({ selectedAgents: NEWSLETTER.agents });

  // An answer without Grok says the same, so it does not stand there twice.
  await expect(page.locator('.message-card-footer').last()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30_000 });
  await page.route(/\/api\/threads\/[^/?]+$/, async (route) => {
    const res = await route.fetch();
    const conversation = (await res.json()) as { runs?: RunRecord[] };
    for (const run of conversation.runs ?? []) {
      run.selectedAgents = run.selectedAgents.filter((id) => id !== 'grok');
      const routing = run.configSnapshot.routing as RouteDecision;
      routing.leftOut = [{ agent: 'grok', why: 'login' }];
    }
    await route.fulfill({ json: conversation });
  });
  await page.reload();
  await expect(page.locator('.stand-in-line')).toHaveText(
    'Grok needs a new login, so only Antigravity and Claude take part.',
  );
  await expect(pill(page)).toContainText('Newsletter');
  await expect(note(page)).toHaveCount(0);
});

test('one agent that is missing is said once, with the others to ask instead', async ({ page }) => {
  await changeAgent(page, 'claude', { ready: false, authStatus: 'expired' });
  await saveTeam(page, 'proofreader-1', {
    name: 'Proofreader',
    mode: 'parallel',
    agents: ['claude'],
    jobs: { claude: 'Finds mistakes and leaves the style alone' },
  });
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Proofreader/ }).click();
  await expect(page.getByText('Claude needs a new login')).toHaveCount(1);
  await page.locator('.ask-instead').getByRole('button', { name: 'Ask Grok' }).click();
  await expect(page.getByText('Claude needs a new login')).toHaveCount(0);
  await expect(note(page)).toContainText('Changed for this conversation');
});

test('a question goes back into the box with the team it was asked with', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Newsletter/ }).click();
  await send(page, 'What goes into the next one?');
  await expect(page.locator('.user-bubble-meta')).toContainText('Newsletter');
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible({ timeout: 30_000 });
  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: /^Auto/ }).click();
  await modeSheet(page).getByRole('button', { name: 'Done' }).click();
  await expect(pill(page)).not.toContainText('Newsletter');
  await removeTeams(page);

  await page.getByRole('button', { name: 'More for this message' }).click();
  await page
    .getByRole('dialog', { name: 'Your message' })
    .getByRole('button', { name: /Change and ask again/ })
    .click();
  await expect(composer(page)).toHaveValue('What goes into the next one?');
  await expect(pill(page)).toContainText('Newsletter');
  await expect(note(page)).toHaveCount(0);
  await expect(member(page, 'ChatGPT')).toHaveAttribute('aria-pressed', 'false');
  await pill(page).click();
  await expect(modeSheet(page).getByText('The team was deleted, but it stays here.')).toBeVisible();
  await modeSheet(page).getByRole('button', { name: 'Done' }).click();
  await member(page, 'Grok').click();
  await expect(note(page)).toContainText('Changed for this conversation');

  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.user-bubble-meta')).toHaveCount(2);
  await expect(page.locator('.user-bubble-meta').last()).toContainText('Newsletter');
});

test('a message for later keeps its team, also from the start screen', async ({ page }) => {
  await changeAgent(page, 'claude', {
    ready: false,
    circuitState: 'open_quota',
    resetsAtMs: Date.now() + 3_600_000,
  });
  await saveTeam(page, 'proofreader-1', { name: 'Two eyes', mode: 'collaborate', agents: ['claude', 'grok'] });
  await page.goto('/');
  await onStart(page).getByRole('button', { name: /Two eyes/ }).click();
  await composer(page).fill('Please read the invitation');
  const created = page.waitForRequest((r) => r.url().endsWith('/api/threads') && r.method() === 'POST');
  const left = page.waitForRequest((r) => r.url().endsWith('/waiting') && r.method() === 'POST');
  await page.getByRole('button', { name: /^Send when Claude is back/ }).click();
  expect((await created).postDataJSON()).toMatchObject({ team: { name: 'Two eyes' }, defaultMode: 'collaborate' });
  expect((await left).postDataJSON()).toMatchObject({ mode: 'collaborate', selectedAgents: ['claude', 'grok'] });
  // On the Mac nobody is at a limit, so it goes out at once.
  await expect(page.locator('.user-bubble-meta')).toContainText('Two eyes');
});

test('a message that waits brings its team back into the box', async ({ page }) => {
  const team = { ...NEWSLETTER, name: 'Two eyes', mode: 'collaborate', agents: ['claude', 'grok'], id: 'two-eyes-1' };
  const created = await page.request.post('/api/threads', {
    data: { title: 'Bakery', defaultMode: 'collaborate', defaultAgents: team.agents, defaultQuality: 'deep', team },
  });
  const { thread } = (await created.json()) as { thread: ThreadRecord };
  const url = `/api/threads/${thread.id}`;
  const data = { mode: 'collaborate', routing: 'manual', selectedAgents: team.agents, quality: 'fast' };
  const started = await page.request.post(`${url}/runs`, { data: { ...data, content: 'Plan it', quality: 'deep' } });
  const { run } = (await started.json()) as { run: RunRecord };
  const waiting = { ...data, content: 'And what does it cost?', id: 'later-1', waitsFor: 'answer' };
  expect((await page.request.post(`${url}/waiting`, { data: waiting })).status()).toBe(202);
  await page.request.patch(url, { data: { team: null, defaultMode: 'parallel' } });

  await page.goto(`/t/${thread.id}`);
  await page.getByRole('region', { name: 'Message for later' }).getByRole('button', { name: 'Change' }).click();
  await page.request.post(`/api/runs/${run.id}/stop`, { data: {} });
  await expect(composer(page)).toHaveValue('And what does it cost?');
  await expect(pill(page)).toContainText('Two eyes');
  await expect(member(page, 'Grok')).toHaveAttribute('aria-pressed', 'true');
});

test('back leads from the editor to the list and from there to the conversation', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await send(page, 'Hello');
  await expect(page.locator('.message-card-footer')).toBeVisible();
  const url = page.url();
  const sheet = teamsSheet(page);

  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: /^(All \d+|Change)$/ }).click();
  await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
  await expect(sheet.getByRole('textbox', { name: 'Name' })).toBeVisible();
  await page.goBack();
  await expect(sheet.getByRole('button', { name: 'Change Newsletter' })).toBeVisible();
  await page.goBack();
  await expect(sheet).toBeHidden();
  expect(page.url()).toBe(url);

  // From the mode panel the editor opens without the list, and back does not bring it up.
  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: /^Ask Selected/ }).click();
  await modeSheet(page).getByRole('button', { name: 'Save as my team' }).click();
  await expect(sheet.getByRole('textbox', { name: 'Name' })).toBeVisible();
  await page.goBack();
  await expect(sheet).toBeHidden();
  expect(page.url()).toBe(url);

  // Closed by hand, nothing is left behind that back would have to get through.
  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: /^(All \d+|Change)$/ }).click();
  await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();
  await page.waitForTimeout(200);
  await page.goBack();
  await expect(page.locator('.empty-state')).toBeVisible();
});

test('a team that was left before it was saved can be put back', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  const sheet = await openTeams(page);
  const name = sheet.getByRole('textbox', { name: 'Name' });
  const job = sheet.getByRole('textbox', { name: 'Job of Claude' });
  const lost = page.locator('.toast-item', { hasText: 'was not saved.' });

  // Nothing was typed, so nothing is lost.
  await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet.getByRole('button', { name: 'Change Newsletter' })).toBeVisible();
  await expect(lost).toHaveCount(0);

  await sheet.getByRole('button', { name: 'New team' }).click();
  await name.fill('Bakery');
  await job.fill('Writes the menu');
  await page.goBack();
  await expect(lost).toContainText('“Bakery” was not saved.');
  await lost.getByRole('button', { name: 'Put it back' }).click();
  await expect(name).toHaveValue('Bakery');
  await expect(job).toHaveValue('Writes the menu');

  // Closed as a whole, and left a second time without another word.
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();
  await lost.last().getByRole('button', { name: 'Put it back' }).click();
  await expect(sheet).toBeVisible();
  await expect(job).toHaveValue('Writes the menu');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet.getByRole('button', { name: 'Change Bakery' })).toBeVisible();
  expect((await listTeams(page)).map((team) => team.name).sort()).toEqual(['Bakery', 'Newsletter']);

  // A saved team keeps its place, and the new words go to that team.
  await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
  await job.fill('Writes the text and the title');
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await lost.last().getByRole('button', { name: 'Put it back' }).click();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect
    .poll(async () => (await listTeams(page)).find((team) => team.name === 'Newsletter')?.jobs.claude)
    .toBe('Writes the text and the title');
  expect(await listTeams(page)).toHaveLength(2);
});

const putBack = (page: Page, name: string) =>
  page
    .locator('.toast-item', { hasText: `“${name}” was not saved.` })
    .last()
    .getByRole('button', { name: 'Put it back' });
const notSaved = (page: Page) => page.locator('.toast-item', { hasText: 'was not saved.' });
/** Looks only once: a notice goes away by itself, and waiting for that would prove nothing. */
const expectNothingLost = async (page: Page) => expect(await notSaved(page).count()).toBe(0);
const editorOf = (page: Page) => {
  const sheet = teamsSheet(page);
  return {
    sheet,
    title: sheet.locator('.sheet-title'),
    name: sheet.getByRole('textbox', { name: 'Name' }),
    job: sheet.getByRole('textbox', { name: 'Job of Claude' }),
    tap: (name: string) => sheet.getByRole('button', { name, exact: true }).click(),
  };
};

/** Answers that save a team wait until the function that comes back is called. */
async function holdSaving(page: Page): Promise<(how: 'saved' | 'lost') => void> {
  let go: (how: 'saved' | 'lost') => void = () => {};
  const waited = new Promise<'saved' | 'lost'>((resolve) => (go = resolve));
  await page.route('**/api/teams/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    return (await waited) === 'lost' ? route.abort() : route.continue();
  });
  return go;
}

test('a team that is put back does not touch the one that is open', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await openTeams(page);
  const { title, name, job, tap } = editorOf(page);
  await tap('New team');
  await name.fill('Bakery');
  await job.fill('Writes the menu');
  await tap('Cancel');

  // Nothing was typed in the other team, so nothing is said about it.
  await tap('Change Newsletter');
  await expect(name).toHaveValue('Newsletter');
  await putBack(page, 'Bakery').click();
  await expect(name).toHaveValue('Bakery');
  await expect(title).toHaveText('New team');
  await expectNothingLost(page);

  // Left once more without another word, it is still there.
  await tap('Cancel');
  await tap('Change Newsletter');
  await job.fill('Writes the text and the title');
  await putBack(page, 'Bakery').click();
  await expect(job).toHaveValue('Writes the menu');
  await expect(notSaved(page)).toHaveText(/^“Newsletter” was not saved\./);
  await putBack(page, 'Newsletter').click();
  await expect(title).toHaveText('Change team');
  await expect(name).toHaveValue('Newsletter');
  await expect(job).toHaveValue('Writes the text and the title');
  await tap('Save');
  await expect(title).toHaveText('My teams');
  await putBack(page, 'Bakery').click();
  await tap('Save');
  await expect(title).toHaveText('My teams');
  expect((await listTeams(page)).map((team) => [team.name, team.jobs.claude]).sort()).toEqual([
    ['Bakery', 'Writes the menu'],
    ['Newsletter', 'Writes the text and the title'],
  ]);
});

test('a team that was opened again gets its words back, and neither version is lost', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await openTeams(page);
  const { title, job, tap } = editorOf(page);
  await tap('Change Newsletter');
  await job.fill('First words');
  await page.goBack();
  await tap('Change Newsletter');
  await expect(job).toHaveValue('Writes the text');
  await job.fill('Second words');
  await putBack(page, 'Newsletter').click();
  await expect(job).toHaveValue('First words');
  await putBack(page, 'Newsletter').click();
  await expect(job).toHaveValue('Second words');
  await tap('Save');
  await expect(title).toHaveText('My teams');
  expect((await listTeams(page)).map((team) => team.jobs.claude)).toEqual(['Second words']);
});

test('a copy takes along what was typed, and can be put back too', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await openTeams(page);
  const { title, name, job, tap } = editorOf(page);
  await tap('Change Newsletter');
  await tap('Copy this team');
  await expect(name).toHaveValue('Copy of Newsletter');
  await tap('Cancel');
  await expect(title).toHaveText('My teams');
  await expectNothingLost(page);

  await tap('Change Newsletter');
  await job.fill('Writes a longer text');
  await tap('Copy this team');
  await expect(name).toHaveValue('Copy of Newsletter');
  await expectNothingLost(page);
  await tap('Cancel');
  await putBack(page, 'Copy of Newsletter').click();
  await expect(title).toHaveText('New team');
  await expect(job).toHaveValue('Writes a longer text');
  await tap('Save');
  await expect(title).toHaveText('My teams');
  expect((await listTeams(page)).map((team) => [team.name, team.jobs.claude]).sort()).toEqual([
    ['Copy of Newsletter', 'Writes a longer text'],
    ['Newsletter', 'Writes the text'],
  ]);
});

test('a team that is left while it is being saved is not called lost, and its answer closes nothing', async ({
  page,
}) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await openTeams(page);
  const { sheet, title, name, job, tap } = editorOf(page);
  const answer = await holdSaving(page);
  await tap('New team');
  await name.fill('Bakery');
  await tap('Save');
  // What is typed now would be lost, so nothing can be typed.
  await expect(sheet.getByRole('button', { name: 'Saving…' })).toBeVisible();
  await expect(sheet.locator('.sheet-body')).toHaveAttribute('inert');
  await tap('Cancel');
  await tap('Change Newsletter');
  await job.fill('Writes the text and the title');
  await expectNothingLost(page);

  answer('saved');
  await expect(page.locator('.toast-item')).toHaveText('Saved. Tap the team to start with it.');
  await expect(title).toHaveText('Change team');
  await expect(job).toHaveValue('Writes the text and the title');
  await tap('Save');
  await expect(sheet.getByRole('button', { name: 'Change Bakery' })).toBeVisible();
  await expectNothingLost(page);
  expect((await listTeams(page)).map((team) => team.name).sort()).toEqual(['Bakery', 'Newsletter']);
});

test('a team that was left and could not be saved is offered again', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await openTeams(page);
  const { sheet, title, name, job, tap } = editorOf(page);
  const answer = await holdSaving(page);
  await tap('Change Newsletter');
  await job.fill('Writes the text and the title');
  await tap('Save');
  await page.goBack();
  await expect(title).toHaveText('My teams');
  await expectNothingLost(page);

  answer('lost');
  await expect(notSaved(page)).toHaveCount(1);
  await expect(title).toHaveText('My teams');
  await page.unroute('**/api/teams/*');
  await putBack(page, 'Newsletter').click();
  await expect(name).toHaveValue('Newsletter');
  await expect(job).toHaveValue('Writes the text and the title');
  await tap('Save');
  await expect(sheet.getByRole('button', { name: 'Change Newsletter' })).toBeVisible();
  expect((await listTeams(page))[0]?.jobs.claude).toBe('Writes the text and the title');
});

test('a team that was changed on another device is saved with a second tap', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  const sheet = await openTeams(page);
  await sheet.getByRole('button', { name: 'Change Newsletter' }).click();
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Mine');
  const [before] = await listTeams(page);
  const elsewhere = await page.request.put('/api/teams/newsletter-1', {
    data: { team: { ...NEWSLETTER, name: 'Theirs' }, basedOn: before!.updatedAt },
  });
  expect(elsewhere.ok()).toBe(true);

  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet.getByText(/Save again to keep yours/)).toBeVisible();
  expect((await listTeams(page))[0]!.name).toBe('Theirs');
  await expect(sheet.getByRole('textbox', { name: 'Name' })).toHaveValue('Mine');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(async () => (await listTeams(page)).map((team) => team.name)).toEqual(['Mine']);
});

test('a team that could not be deleted comes back, and one that was saved meanwhile stays', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await saveTeam(page, 'decisions-1', { ...NEWSLETTER, name: 'Decisions' });
  await page.goto('/');
  await openTeams(page);
  const { sheet, title, name, job, tap } = editorOf(page);
  let refuse = () => {};
  await page.route('**/api/teams/decisions-1', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    await new Promise<void>((resolve) => (refuse = resolve));
    return route.fulfill({ status: 500, json: {} });
  });
  await tap('Change Decisions');
  await job.fill('Not needed any more');
  await tap('Delete');
  await expect(title).toHaveText('My teams');
  await expectNothingLost(page);
  await expect(sheet.getByRole('button', { name: 'Change Decisions' })).toHaveCount(0);
  await tap('New team');
  await name.fill('Bakery');
  await tap('Save');
  await expect(sheet.getByRole('button', { name: 'Change Bakery' })).toBeVisible();
  refuse();
  await expect(page.getByText('Could not delete that. Try again.')).toBeVisible();
  // Sooner than the list is asked for again.
  await expect(sheet.locator('.team-row')).toHaveCount(3, { timeout: 3000 });
  await expect(sheet.getByRole('button', { name: 'Change Decisions' })).toBeVisible();
});

test('a team that is put back changes only the conversation it was made in', async ({ page }) => {
  const conversation = async (title: string) => {
    const res = await page.request.post('/api/threads', {
      data: {
        title,
        defaultMode: 'relay',
        defaultAgents: ['claude', 'grok'],
        relayConfig: [
          { agentId: 'claude', role: 'Write' },
          { agentId: 'grok', role: 'Check' },
        ],
      },
    });
    return ((await res.json()) as { thread: ThreadRecord }).thread.id;
  };
  const read = async (id: string) => {
    const { thread } = (await (await page.request.get(`/api/threads/${id}`)).json()) as { thread: ThreadRecord };
    return { mode: thread.defaultMode, agents: thread.defaultAgents, web: thread.webAccess, team: thread.team };
  };
  const plain = { mode: 'relay', agents: ['claude', 'grok'], web: false, team: null };
  const [here, there] = [await conversation('The shop'), await conversation('The garden')];
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto(`/t/${here}`);
  const { sheet, title, name, job, tap } = editorOf(page);
  const saveAsTeam = async () => {
    await pill(page).click();
    await modeSheet(page).getByRole('button', { name: 'Save as my team' }).click();
  };

  // A team of the list, although the choices of the conversation were nearly saved afterwards.
  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: 'Change', exact: true }).click();
  await tap('Change Newsletter');
  await job.fill('Writes the text and the title');
  await tap('Close');
  await saveAsTeam();
  await tap('Close');
  await putBack(page, 'Newsletter').click();
  await tap('Save');
  await expect(title).toHaveText('My teams');
  await expect.poll(async () => (await listTeams(page))[0]?.jobs.claude).toBe('Writes the text and the title');
  await tap('Close');
  await expect(pill(page)).toContainText('Relay');
  expect(await read(here)).toEqual(plain);

  // Choices of one conversation, put back in another.
  await saveAsTeam();
  await name.fill('One after the other');
  await tap('Cancel');
  await expect(sheet).toBeHidden();
  await page.getByRole('button', { name: 'Open conversations' }).click();
  await page.locator('.thread-item-title-btn', { hasText: 'The garden' }).first().click();
  await expect(page).toHaveURL(new RegExp(there));
  await putBack(page, 'One after the other').click();
  await expect(name).toHaveValue('One after the other');
  await tap('Save');
  await expect(page.locator('.toast-item').last()).toHaveText('Saved. Tap the team to start with it.');
  await tap('Close');
  expect(await read(there)).toEqual(plain);
  expect(await read(here)).toEqual(plain);

  // Where they were chosen the team is used, also after it was put back.
  await pill(page).click();
  await modeSheet(page).getByRole('button', { name: /^Ask Selected/ }).click();
  await modeSheet(page).getByRole('button', { name: 'Done' }).click();
  await saveAsTeam();
  await name.fill('Garden team');
  await page.goBack();
  await expect(sheet).toBeHidden();
  await putBack(page, 'Garden team').click();
  await tap('Save');
  await expect(sheet).toBeHidden();
  await expect(pill(page)).toContainText('Garden team');
  await expect.poll(async () => (await read(there)).team?.name).toBe('Garden team');
});

test('the notice stays in reach when a team is put back over another sheet', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  const sheet = await openTeams(page);
  const { job, tap } = editorOf(page);
  await tap('Change Newsletter');
  await job.fill('Writes the text and the title');
  await tap('Close');
  await expect(sheet).toBeHidden();
  await pill(page).click();
  await putBack(page, 'Newsletter').click();
  await expect(job).toHaveValue('Writes the text and the title');
  await tap('Cancel');
  await putBack(page, 'Newsletter').click();
  await expect(job).toHaveValue('Writes the text and the title');
  // Closed as a whole, the sheet below is on top, and the notice is there.
  await tap('Close');
  await expect(sheet).toBeHidden();
  await expect(modeSheet(page)).toBeVisible();
  await putBack(page, 'Newsletter').click();
  await expect(job).toHaveValue('Writes the text and the title');
});

test('a team with another folder switches off suggesting changes to files', async ({ page }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await send(page, 'Hello');
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
  await page.route(/\/api\/threads\/[^/?]+$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const conversation = (await (await route.fetch()).json()) as { thread: ThreadRecord };
    Object.assign(conversation.thread, { workspaceId: 'p1', changeFiles: true });
    return route.fulfill({ json: conversation });
  });
  await page.reload();
  await expect(page.locator('.user-bubble')).toContainText('Hello');
  await pill(page).click();
  const changed = page.waitForRequest((r) => r.method() === 'PATCH');
  await modeSheet(page).getByRole('button', { name: /Newsletter/ }).click();
  expect((await changed).postDataJSON()).toMatchObject({ workspaceId: null, changeFiles: false });
});

test('a team chosen where the conversation was deleted goes with the next one', async ({ page, context }) => {
  await saveTeam(page, 'newsletter-1', NEWSLETTER);
  await page.goto('/');
  await send(page, 'Hello');
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeVisible();
  const path = new URL(page.url()).pathname;
  const other = await context.newPage();
  await other.goto(path);
  await expect(other.locator('.user-bubble')).toContainText('Hello');
  expect((await page.request.delete(`/api/threads/${path.split('/').pop()}`)).ok()).toBe(true);
  await expect(other.getByText(/^This conversation was deleted on another device/)).toBeVisible();

  await pill(other).click();
  await modeSheet(other).getByRole('button', { name: /Newsletter/ }).click();
  await expect(pill(other)).toContainText('Newsletter');
  await send(other, 'What goes into the next one?');
  await expect(other).not.toHaveURL(new RegExp(path));
  await expect(other.locator('.user-bubble-meta')).toContainText('Newsletter');
  await expect(pill(other)).toContainText('Newsletter');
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

  test('with the keyboard one never has to look for where one is', async ({ page }) => {
    await saveTeam(page, 'newsletter-1', NEWSLETTER);
    await page.goto('/');
    const sheet = await openTeams(page);
    const { title, job } = editorOf(page);
    const press = async (button: Locator) => {
      await button.focus();
      await page.keyboard.press('Enter');
    };
    await press(sheet.getByRole('button', { name: 'Change Newsletter' }));
    await expect(title).toHaveText('Change team');
    await expect(title).toBeFocused();
    await job.fill('Writes the text and the title');
    await press(sheet.getByRole('button', { name: 'Cancel' }));
    await expect(title).toHaveText('My teams');
    await expect(title).toBeFocused();
    await press(putBack(page, 'Newsletter'));
    await expect(title).toHaveText('Change team');
    await expect(title).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(onStart(page).getByRole('button', { name: 'Change' })).toBeFocused();
    // The button in the notice is gone afterwards, so there is no going back to it.
    await press(putBack(page, 'Newsletter'));
    await expect(title).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(pill(page)).toBeFocused();
  });
});
