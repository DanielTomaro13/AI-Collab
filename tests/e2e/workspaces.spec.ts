import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { MACHINES_COMMAND } from '../../src/shared/machines.js';
import type { ProviderHealth, ThreadRecord } from '../../src/shared/types.js';
import { aiRow, aisSheet, misfits, openAi, openAis } from './ais.js';
import { FakeConnections, fakeConnection } from './connection-fakes.js';
import { fakeMade, FakeMachines, fakeStep, SETUP, someMachines, someSteps, WALL } from './fakes-machines.js';
import { emit, openFake, RUN_ID, THREAD_ID } from './fakes.js';
import { startOwnServer } from './servers.js';
import { allowed, askedInWorkspace, misfitsIn, workingInWorkspace } from './workspaces.js';

const PNG = fs.readFileSync('tests/e2e/fixtures/tiny.png');
const accessSheet = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });
const box = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const answer = (page: Page) => page.locator('.message-card').last();
const chip = (page: Page) => page.locator('.access-chip');
const theSwitch = (page: Page) => accessSheet(page).getByRole('switch', { name: 'Workspace' });

async function openAccess(page: Page) {
  await chip(page).click();
  await expect(accessSheet(page)).toBeVisible();
  return accessSheet(page);
}

async function setMode(page: Page, name: RegExp) {
  await page.getByRole('button', { name: /^Mode: / }).click();
  await page.locator('dialog[open] .option-card').filter({ has: page.getByText(name) }).first().click();
  await page.locator('dialog[open]').getByRole('button', { name: /^(Done|Close)$/ }).first().click();
}

test('without one there is only a fold at the end of Your AIs', async ({ page }) => {
  const conversation = askedInWorkspace({ run: { configSnapshot: allowed() } });
  const machines = new FakeMachines(conversation);
  machines.setup = null;
  await machines.serve(page);
  await openFake(page, conversation);
  await expect(answer(page)).toContainText('The price list is ready');
  await expect(page.locator('body')).not.toContainText(/workspace|computer of their own/i);

  const access = await openAccess(page);
  await expect(access.getByRole('switch', { name: 'Web search' })).toBeVisible();
  await expect(access).not.toContainText(/workspace/i);
  await access.getByRole('button', { name: 'Close' }).click();

  const sheet = await openAis(page);
  await expect(sheet.getByText('Their computer')).toHaveCount(0);
  const fold = sheet.locator('.give-them-one');
  await expect(fold.locator('summary')).toHaveText('Give them a computer of their own');
  expect(await sheet.locator('.sheet-body:not([hidden]) > *').last().evaluate((el) => el.classList.contains('give-them-one'))).toBe(true);
  await fold.locator('summary').click();
  await expect(fold.getByText(MACHINES_COMMAND)).toBeVisible();
  expect(await misfits(page)).toEqual([]);
  await openAi(page, 'Claude');
  await expect(sheet.locator('.sheet-body:not([hidden])')).not.toContainText(/workspace/i);
  // Not even the rest of the app was told apart by it.
  expect(machines.sent).toEqual([]);
});

test('it is switched on, and what goes off with it is said at once', async ({ page }) => {
  const conversation = askedInWorkspace({ run: { configSnapshot: allowed() }, thread: { webAccess: true } });
  const machines = new FakeMachines(conversation);
  await machines.serve(page);
  await new FakeConnections({ connections: [fakeConnection()] }).serve(page);
  await openFake(page, conversation);
  const access = await openAccess(page);
  await expect(access.getByRole('radio', { name: 'None' })).toBeVisible();
  await expect(access.getByText('A computer of their own on your Mac.')).toBeVisible();
  await theSwitch(page).click();
  await expect(theSwitch(page)).toHaveAttribute('aria-checked', 'true');

  await expect(access.getByText('What they know about you stays out.')).toBeVisible();
  await expect(access.getByText('What was already said here goes along.')).toBeVisible();
  await expect(access.getByText('Connections', { exact: true })).toBeVisible();
  await expect(access.getByText('Not together with the workspace.')).toBeVisible();
  await expect(access.getByRole('radio')).toHaveCount(0);
  const gets = access.getByRole('region', { name: 'What each agent gets' });
  await expect(gets.getByRole('listitem').filter({ hasText: 'Claude' })).toContainText('Workspace: yes');
  await expect(access.getByText(/closed off from your Mac/)).toBeVisible();
  await expect.poll(() => machines.sent).toEqual([{ what: `PUT /api/threads/${THREAD_ID}/machine`, body: { knowsYou: false } }]);
  expect(await misfitsIn(access)).toEqual([]);
  // The longest name and the longest word do not fit beside each other in a small window with large text.
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height });
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  expect(await misfitsIn(gets)).toEqual([]);
  await page.evaluate(() => (document.documentElement.style.fontSize = ''));
  await page.setViewportSize({ width, height });

  await access.getByRole('button', { name: 'Let it in' }).click();
  await expect(access.getByText('What they know about you goes along.')).toBeVisible();
  await expect.poll(() => machines.sent.at(-1)?.body).toEqual({ knowsYou: true });
  await access.getByRole('button', { name: 'Keep it out' }).click();
  await expect.poll(() => machines.sent.at(-1)?.body).toEqual({ knowsYou: false });

  await access.getByRole('button', { name: 'Done' }).click();
  await expect(chip(page)).toHaveText('Web + workspace');
  await openAccess(page);
  await theSwitch(page).click();
  await expect(access.getByRole('radio', { name: 'None' })).toBeVisible();
  await expect.poll(() => machines.sent.at(-1)?.what).toBe(`DELETE /api/threads/${THREAD_ID}/machine`);
});

test('the Mac says no, so the switch goes back and the reason is there', async ({ page }) => {
  const conversation = askedInWorkspace({ run: { configSnapshot: allowed() } });
  const machines = new FakeMachines(conversation);
  machines.hasUsed = 'Letters';
  await machines.serve(page);
  await openFake(page, conversation);
  await openAccess(page);
  await theSwitch(page).click();
  await expect(page.getByText('This conversation has used Letters, and that could leave from there.')).toBeVisible();
  await expect(theSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await expect(chip(page)).toHaveText('Chat only');
});

test('what never goes together goes on in a new conversation, with the text from the box', async ({ page }) => {
  const conversation = askedInWorkspace({ run: { configSnapshot: allowed({ connections: [{ id: 'c-mail', name: 'Letters' }] }) } });
  const machines = new FakeMachines(conversation);
  const created: unknown[] = [];
  await machines.serve(page);
  await page.route(/\/api\/threads$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    created.push(route.request().postDataJSON());
    const thread: ThreadRecord = { ...conversation.thread, id: 'new-one', title: 'New conversation', machine: { isOn: true, knowsYou: false } };
    return route.fulfill({ status: 201, json: { thread } });
  });
  await page.route('**/api/threads/new-one', (route) =>
    route.fulfill({ json: { ...conversation, runs: [], messages: [], latestSeq: 1, thread: { ...conversation.thread, id: 'new-one', machine: { isOn: true, knowsYou: false } } } }));
  await openFake(page, conversation);
  await box(page).fill('Sort these photos.');
  const access = await openAccess(page);
  await expect(theSwitch(page)).toHaveCount(0);
  await expect(access.getByText('This conversation has used Letters, and that could leave from there.')).toBeVisible();
  await access.getByRole('button', { name: 'New conversation with the workspace' }).click();
  await expect(page).toHaveURL(/\/t\/new-one$/);
  await expect(accessSheet(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('Sort these photos.');
  await expect(chip(page)).toHaveText('Workspace');
  expect(created).toEqual([expect.objectContaining({ machine: {} })]);
  expect(created[0]).not.toHaveProperty('connections');
});

test('where it was used, no folder and no connection can be chosen any more', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({ isOn: false }, {});
  await machines.serve(page);
  await openFake(page, conversation);
  const access = await openAccess(page);
  await expect(theSwitch(page)).toHaveAttribute('aria-checked', 'false');
  await expect(access.getByText('Not together with the workspace.')).toBeVisible();
  await expect(access.getByRole('radio')).toHaveCount(0);
  await expect(access.getByRole('button', { name: 'New conversation', exact: true })).toBeEnabled();
});

test('a way of working that never uses it says so', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn();
  await machines.serve(page);
  await openFake(page, conversation);
  await setMode(page, /^Work Together/);
  const access = await openAccess(page);
  await expect(access.getByText('To use the workspace, ask one AI or a Relay.')).toBeVisible();
  await access.getByRole('button', { name: 'Close' }).click();
  await setMode(page, /^Auto/);
  await openAccess(page);
  await expect(access.getByText('What they know about you stays out.')).toBeVisible();
  await expect(access.getByText('To use the workspace, ask one AI or a Relay.')).toHaveCount(0);
});

test('a file that is chosen before the conversation has arrived goes where it belongs', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, {});
  await machines.serve(page);
  await page.addInitScript(() => {
    const send = window.fetch;
    const arrived = new Promise<void>((resolve) => ((window as unknown as { arrives: () => void }).arrives = resolve));
    window.fetch = async (at, init) => {
      if (/\/api\/threads(?:\/fake-thread)?(?:\?|$)/.test(String(at))) await arrived;
      return send(at, init);
    };
  });
  const opened = openFake(page, conversation);
  await page.locator('input.hidden-file-input').setInputFiles([{ name: 'prices.xlsx', mimeType: '', buffer: Buffer.from('PK') }]);
  await expect(chip(page)).toHaveText('Loading…');
  await expect(page.locator('.attachment-chip')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { arrives: () => void }).arrives());
  await opened;
  await expect(page.locator('.attachment-chip')).toContainText('prices.xlsx');
});

test('while it works: who, since when, what, and the steps before', async ({ page }) => {
  const conversation = workingInWorkspace();
  const machines = someMachines(conversation);
  await machines.serve(page);
  await openFake(page, conversation);
  const card = answer(page);
  await expect(card.getByText('In the workspace · 9 min')).toBeVisible();
  await expect(card.locator('.machine-why')).toHaveText('Making the PDF');
  await expect(card.getByText('Still running for 3 min')).toBeVisible();
  await expect(card.getByRole('button', { name: /^Stop/ })).toBeVisible();

  await card.getByText('6 steps before this').click();
  const failed = card.locator('.machine-step', { hasText: 'Trying it for the first time' });
  await expect(failed).toContainText('Ended with error 1 after 8 s');
  await failed.locator('summary').click();
  await expect(failed.getByLabel('The command')).toHaveText('python3 list.py');
  await expect(failed.getByLabel('The last lines')).toHaveText("KeyError: 'Price'");
  expect(await misfitsIn(card)).toEqual([]);

  // The next step begins, and what the last one said is there.
  const last = machines.answers['draft-s1']!.steps.at(-1)!;
  await machines.tellStep(page, { ...last, state: 'done', exitCode: 0, endedAt: Date.now(), tail: 'Three pages.\n' });
  await expect(card.locator('.machine-why')).not.toHaveText('Making the PDF');
  await expect(card.getByText('7 steps before this')).toBeVisible();
  await machines.tellStep(page, fakeStep({ id: 'step-8', why: 'Counting the pages', state: 'running', endedAt: null, exitCode: null, startedAt: Date.now() }));
  await expect(card.locator('.machine-why')).toHaveText('Counting the pages');

  await card.getByRole('button', { name: 'Open the workspace' }).click();
  await expect(aisSheet(page).getByRole('heading', { name: 'Workspace', level: 2 })).toBeVisible();
  await expect(aisSheet(page).getByRole('region', { name: 'Now' })).toContainText('Claude is working');
});

test('it waits for the workspace, wakes it, and can go on without', async ({ page }) => {
  const conversation = workingInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, {});
  machines.wait({ behind: { threadId: 'garden', title: 'Garden plan', agent: 'grok' } });
  await machines.serve(page);
  await openFake(page, conversation);
  const card = answer(page);
  await expect(card).toContainText('Waits for the workspace. Grok is still at work there, in Garden plan.');

  machines.waits = [];
  machines.machines[0]!.state = 'waking';
  await machines.tell(page);
  await expect(card).toContainText('Waking up the workspace…');
  await expect(card.getByRole('button', { name: 'Answer without it' })).toHaveCount(0);

  machines.machines[0]!.state = 'asleep';
  machines.wait({ behind: null });
  await machines.tell(page);
  await card.getByRole('button', { name: 'Answer without it' }).click();
  await expect.poll(() => machines.sent.map(({ what }) => what)).toEqual([`POST /api/runs/${RUN_ID}/without-machine`]);
  await expect(card).not.toContainText(/workspace/i);
  // From now on this answer has nothing to do with it.
  await expect(page.locator('.user-bubble-meta')).not.toContainText('Workspace');
});

test('what was made can be opened and saved, and the steps are below the answer', async ({ page }) => {
  // Without a sheet for sharing, which would cover the page, it goes to the downloads.
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', { value: undefined }));
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, { state: 'asleep' });
  machines.files['results/film.mp4'] = 'a long film';
  machines.answers = {
    'draft-s1': {
      steps: someSteps(), sentBytes: 14 * 1024 ** 2, moreMade: 3,
      made: [
        fakeMade({ id: 'made-t', name: 'out/<b>notes</b>.html', bytes: 900 }), fakeMade({ id: 'made-p', name: 'house.png', bytes: PNG.length }),
        fakeMade({ id: 'made-z', name: 'all.zip', bytes: 4_000_000 }), fakeMade({ id: 'made-f', name: 'film.mp4', bytes: 340 * 1024 ** 2, isHere: false }),
      ],
    },
  };
  await machines.serve(page);
  await page.route('**/api/made/made-t', (route) => route.fulfill({ contentType: 'application/octet-stream', body: '<script>document.title = "no"</script>Hello\u202e there' }));
  await page.route('**/api/made/made-p', (route) => route.fulfill({ contentType: 'application/octet-stream', body: PNG }));
  await openFake(page, conversation);
  const made = answer(page).getByRole('region', { name: 'Made for you' });
  await expect(made.getByRole('listitem')).toHaveCount(4);
  await expect(made.getByText('3 more are only in the workspace.')).toBeVisible();
  // Only what the app can show itself has "Open".
  await expect(made.getByRole('button', { name: /^Open (?!the)/ })).toHaveCount(2);

  await made.getByRole('button', { name: 'Open out/<b>notes</b>.html' }).click();
  const shown = page.locator('dialog[open]').last();
  await expect(shown.locator('pre')).toContainText('<script>document.title = "no"</script>Hello');
  await expect(shown.locator('pre')).toContainText('U+202E');
  await expect(page).not.toHaveTitle('no');
  await shown.getByRole('button', { name: 'Close' }).click();

  await made.getByRole('button', { name: 'Open house.png' }).click();
  await expect(page.locator('dialog[open] img')).toHaveJSProperty('complete', true);
  expect(await page.locator('dialog[open] img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await page.locator('dialog[open]').last().getByRole('button', { name: 'Close' }).click();

  const [saved] = await Promise.all([page.waitForEvent('download'), made.getByRole('button', { name: 'Save all.zip' }).click()]);
  expect(saved.suggestedFilename()).toBe('all.zip');
  // Too large for a copy on the Mac: it is taken out of the workspace, which wakes up for it.
  const [film] = await Promise.all([page.waitForEvent('download'), made.getByRole('button', { name: 'Save film.mp4' }).click()]);
  expect(film.suggestedFilename()).toBe('film.mp4');
  expect(machines.sent.map(({ what }) => what)).toEqual(['POST /api/machines/m-1/wake']);

  await answer(page).getByText('In the workspace: 7 steps · 6 min · sent 14 MB').click();
  await expect(answer(page).getByText('The words are of the AI, the rest is what the workspace reports.')).toBeVisible();
  await expect(answer(page).locator('.machine-step')).toHaveCount(7);
  // Nobody has proved any of it.
  await expect(answer(page).locator('.machine-steps svg')).toHaveCount(0);
  expect(await misfitsIn(answer(page))).toEqual([]);
  // With large text the line breaks, and its icon stays as it is.
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height });
  await page.evaluate(() => (document.documentElement.style.fontSize = '150%'));
  expect(await misfitsIn(answer(page))).toEqual([]);
  expect((await answer(page).locator('.machine-done > summary > svg').first().boundingBox())!.width).toBe(14);
  await page.evaluate(() => (document.documentElement.style.fontSize = ''));
  await page.setViewportSize({ width, height });

  await answer(page).getByRole('button', { name: 'Let Antigravity try it' }).click();
  await expect(box(page)).toHaveValue('@antigravity Try out what Claude made in the workspace. Run it, look for mistakes, say what you found.');
  await expect(box(page)).toBeFocused();
  // Another one who is only asked beside does not get it.
  await expect(page.getByText('Without the workspace:')).toBeVisible();
});

test('an answer whose workspace ended says why, and has the one button that helps', async ({ page }) => {
  const conversation = askedInWorkspace({
    message: { status: 'error', content: 'First I looked at it.', errorCode: 'MACHINE_ENDED', errorDetail: 'Stopped after 60 minutes. The files are still there.' },
    run: { status: 'failed' },
  });
  const machines = new FakeMachines(conversation).switchOn({}, {});
  machines.answers = { 'draft-s1': { steps: someSteps(), made: [], sentBytes: null } };
  await machines.serve(page);
  const asked: unknown[] = [];
  await page.route(`**/api/threads/${THREAD_ID}/runs`, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: 'Nothing answers here.', retryable: true } } });
  });
  await openFake(page, conversation);
  const error = answer(page).locator('.error-box');
  await expect(error).toContainText('Stopped after 60 minutes.');
  await expect(error).not.toContainText(/API/);
  await error.getByRole('button', { name: 'Go on' }).click();
  await expect.poll(() => asked).toEqual([expect.objectContaining({ prompt: '@claude Go on' })]);
  await expect(answer(page).getByText('In the workspace: 7 steps · 6 min')).toBeVisible();

  // With something in the box it is not sent by itself.
  await box(page).fill('And with tax.');
  await error.getByRole('button', { name: 'Go on' }).click();
  await expect(box(page)).toHaveValue(/And with tax\.[\s\S]*Go on|Go on[\s\S]*And with tax\./);
  expect(asked).toHaveLength(1);
});

test('all of them in one list, and what can be done with one', async ({ page }) => {
  const conversation = workingInWorkspace();
  const machines = someMachines(conversation);
  await machines.serve(page);
  await openFake(page, conversation);
  await openAis(page);
  await expect(aiRow(page, 'Workspaces')).toContainText('Claude is working');
  await expect(page.locator('.give-them-one')).toHaveCount(0);
  await aiRow(page, 'Workspaces').click();
  const sheet = aisSheet(page);
  await expect(sheet.getByText('Together 9.3 GB of the 40 GB they may take.')).toBeVisible();
  await expect(aiRow(page, 'A program that sorts the photos of the last ten years')).toContainText('Not used for 41 days · 7.4 GB. You could delete it.');
  expect(await misfits(page)).toEqual([]);

  await aiRow(page, 'A price list as a PDF').click();
  const now = sheet.getByRole('region', { name: 'Now' });
  await expect(now).toContainText('Claude is working · 9 min');
  await expect(now.getByLabel('The last lines')).toHaveText('Page 1 of 3\nPage 2 of 3');
  await expect(sheet.getByText('It takes 1.3 GB, and can grow to 20 GB.')).toBeVisible();
  await sheet.getByText('Closed off', { exact: true }).click();
  await expect(sheet.getByText('Cannot reach your home network')).toBeVisible();
  await expect(sheet.locator('.machine-fold').getByRole('button', { name: 'Check again' })).toBeDisabled();
  expect(await misfits(page)).toEqual([]);

  await now.getByRole('button', { name: 'Stop' }).click();
  await expect(now).toContainText('Asleep');
  expect(machines.sent.map(({ what }) => what)).toEqual(['POST /api/machines/m-1/stop']);

  await aiRow(page, 'Files').click();
  await expect(sheet.getByText('Asleep.', { exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Wake it' }).click();
  await expect(aiRow(page, 'from-you')).toContainText('What you sent');
  await aiRow(page, 'list.py').click();
  await expect(sheet.locator('.machine-file')).toHaveText('print("prices")');
  const [saved] = await Promise.all([page.waitForEvent('download'), sheet.getByRole('button', { name: 'Save' }).click()]);
  expect(saved.suggestedFilename()).toBe('list.py');
  for (let i = 0; i < 2; i += 1) await sheet.getByRole('button', { name: 'Back' }).click();

  await sheet.getByRole('button', { name: 'Switch off' }).click();
  await expect(now).toContainText('It is switched off in its conversation. Everything in it stays.');
  await sheet.getByRole('button', { name: 'Switch on' }).click();
  await expect(now).toContainText('Asleep');

  await sheet.getByRole('button', { name: 'Start fresh' }).click();
  await expect(sheet.getByText(/also all programs the AIs installed/)).toBeVisible();
  await sheet.getByRole('button', { name: 'Start fresh' }).click();
  await expect(sheet.getByText('It takes 0 KB.')).toBeVisible();

  await sheet.getByRole('button', { name: 'Delete' }).click();
  await sheet.getByRole('button', { name: 'Delete' }).click();
  await expect(sheet.getByRole('heading', { name: 'Workspaces', level: 2 })).toBeVisible();
  await expect(aiRow(page, 'A price list as a PDF')).toHaveCount(0);
  expect(machines.machines.map(({ id }) => id)).toEqual(['m-2', 'm-3']);
});

test('a text that is read there stays on screen while the next question gets the workspace ready', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, { state: 'awake' });
  const machine = machines.machines[0]!;
  machines.files['notes.txt'] = Array.from({ length: 300 }, (_, i) => `Line ${i + 1}`).join('\n');
  await machines.serve(page);
  await openFake(page, conversation);
  await openAis(page);
  for (const name of ['Workspaces', 'A price list as a PDF', 'Files', 'notes.txt']) await aiRow(page, name).click();
  const text = aisSheet(page).locator('.machine-file');
  await expect(text).toContainText('Line 300');
  // How far down it is, whatever it is that scrolls.
  const top = () => text.evaluate((one) => Math.round(one.getBoundingClientRect().top - one.scrollTop));
  const before = await top();
  await text.evaluate((one) => {
    for (let at: Element | null = one; at; at = at.parentElement) if (at.scrollHeight > at.clientHeight + 200) at.scrollTop = 3_000;
  });
  const read = await top();
  expect(read).toBeLessThan(before - 500);
  for (const state of ['waking', 'working'] as const) {
    machine.state = state;
    // The page asks how it stands, and has drawn that.
    await Promise.all([page.waitForResponse(/\/api\/machines$/), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
    await page.waitForTimeout(300);
    await expect(text).toContainText('Line 300');
    expect(await top()).toBe(read);
  }
  // Asleep for longer, it says so.
  machine.state = 'asleep';
  await expect(text).toHaveCount(0);
});

test('a conversation takes its workspace along when it is deleted, and says so', async ({ page }) => {
  const conversation = askedInWorkspace();
  await new FakeMachines(conversation).switchOn({}, {}).serve(page);
  await openFake(page, conversation);
  await expect(chip(page)).toHaveText('Workspace');
  await page.getByTitle('Rename, save, archive or delete').click();
  const remove = page.getByRole('button', { name: /^Delete/ });
  await expect(remove).toContainText('With its workspace and everything in it');
  await remove.click();
  await expect(page.getByText(/^Deleted ".*", with its workspace$/)).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
});

test('everything stops with one tap, and all of them go off with two', async ({ page }) => {
  const conversation = workingInWorkspace();
  const machines = someMachines(conversation);
  machines.wait({ threadId: 'garden', runId: 'r-2', agent: 'grok' });
  await machines.serve(page);
  await openFake(page, conversation);
  await openAis(page);
  await aiRow(page, 'Workspaces').click();
  const sheet = aisSheet(page);
  await expect(aiRow(page, 'Garden plan')).toContainText('Grok waits for it');
  await sheet.getByRole('button', { name: 'Stop everything' }).click();
  await expect(sheet.getByRole('button', { name: 'Stop everything' })).toHaveCount(0);
  await expect(aiRow(page, 'Garden plan')).not.toContainText('waits');

  await sheet.getByRole('button', { name: 'Switch all off' }).click();
  await sheet.getByRole('button', { name: 'Switch off', exact: true }).click();
  await expect(sheet.getByText('Workspaces are switched off.')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /Switch (all )?o(n|ff)/ })).toHaveCount(0);
  expect(machines.sent.map(({ what }) => what)).toEqual(['POST /api/machines/stop', 'PATCH /api/machines']);
  // A question here does not go into one any more.
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(chip(page)).toHaveText('Chat only');
});

test('one AI loses it on its own page, and only the Mac gives it back', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn();
  await machines.serve(page);
  await openFake(page, conversation);
  await openAis(page);
  const sheet = await openAi(page, 'Claude');
  await expect(sheet.getByText('May use it, where you switch it on.')).toBeVisible();
  await sheet.getByRole('button', { name: 'Take away: Workspace' }).click();
  await sheet.getByRole('button', { name: 'Take away', exact: true }).click();
  await expect(sheet.getByText(`Allow it on your Mac: ${MACHINES_COMMAND}`)).toBeVisible();
  await expect(sheet.getByRole('heading', { name: 'Workspace', level: 4 })).toBeFocused();
  expect(machines.sent).toEqual([{ what: 'PATCH /api/machines', body: { withoutAgents: ['claude'] } }]);
  await sheet.getByRole('button', { name: 'Back' }).click();
  await openAi(page, 'ChatGPT');
  await expect(sheet.getByRole('button', { name: 'Take away: Workspace' })).toHaveCount(0);
});

test('files of any kind go with a message, and only into the workspace', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, {});
  machines.sizes = { 'prices.xlsx': 84_000, 'house.png': PNG.length };
  await machines.serve(page);
  const asked: { prompt: string; givenFiles?: string[]; attachments?: unknown[] }[] = [];
  let failing = true;
  await page.route(`**/api/threads/${THREAD_ID}/runs`, (route) => {
    asked.push(route.request().postDataJSON() as (typeof asked)[number]);
    if (failing) return route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'Not now.', retryable: true } } });
    const run = { ...conversation.runs[0]!, id: 'r-2', triggerMsgId: 'p-2', status: 'running', finishedAt: null };
    return route.fulfill({ status: 201, json: { run, promptMessage: { ...conversation.messages[0]!, id: 'p-2', runId: 'r-2', content: asked.at(-1)!.prompt } } });
  });
  await openFake(page, conversation);
  const input = page.locator('input.hidden-file-input');
  await expect(page.getByRole('button', { name: 'Add files for the workspace' })).toBeVisible();
  await expect(input).not.toHaveAttribute('accept', /./);
  await input.setInputFiles([
    { name: 'prices.xlsx', mimeType: '', buffer: Buffer.alloc(84_000) }, { name: 'house.png', mimeType: 'image/png', buffer: PNG },
    { name: 'empty.bin', mimeType: '', buffer: Buffer.alloc(0) },
  ]);
  await expect(page.getByText('"empty.bin" is empty.')).toBeVisible();
  const chips = page.locator('.attachment-chip');
  await expect(chips).toHaveText(['prices.xlsx82 KB', /^house\.png/]);
  expect(await misfitsIn(page.locator('.composer-container, .field-group').last())).toEqual([]);

  // Another way of working cannot take them.
  await setMode(page, /^Work Together/);
  await box(page).fill('What does this cost?');
  await expect(page.getByText('These files can only go into the workspace. To use it, ask one AI that may, or a Relay.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send prompt' })).toBeDisabled();
  await setMode(page, /^Auto/);

  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.getByText(/^Not now\./)).toBeVisible();
  await expect(chips).toHaveCount(2);
  failing = false;
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(chips).toHaveCount(0);
  // The second attempt did not bring them again.
  expect(machines.sent.map(({ what, body }) => [what, (body as { name: string }).name])).toEqual([
    [`POST /api/threads/${THREAD_ID}/machine/files`, 'prices.xlsx'], [`POST /api/threads/${THREAD_ID}/machine/files`, 'house.png'],
  ]);
  expect(asked.map(({ givenFiles, attachments }) => [givenFiles, attachments ?? []])).toEqual(Array(2).fill([['given-1', 'given-2'], []]));
  const list = page.locator('.user-bubble').last().getByRole('list', { name: 'Your files for the workspace' });
  await expect(list.getByRole('listitem')).toHaveText([/^prices\.xlsx82 KB/, /^house\.png/]);
});

test('a file that waited with its message comes back into the box and is not brought again', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, {});
  machines.given = [{ id: 'given-1', messageId: null, name: 'plan.docx', bytes: 84_000 }];
  await machines.serve(page);
  const waiting = { id: 'w1', text: 'What is this?', pictures: 0, files: 1, waitsFor: 'agents', agents: ['claude'], untilMs: null, problem: 'Claude is signed out.' };
  await page.route(`**/api/threads/${THREAD_ID}/waiting`, (route) => route.fulfill({ json: { waiting } }));
  await page.route(`**/api/threads/${THREAD_ID}/waiting/w1`, (route) =>
    route.fulfill({ json: { message: { content: waiting.text, mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], quality: 'fast', givenFiles: ['given-1'] } } }));
  const asked: { givenFiles?: string[] }[] = [];
  await page.route(`**/api/threads/${THREAD_ID}/runs`, (route) => {
    asked.push(route.request().postDataJSON() as (typeof asked)[number]);
    return route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'Not now.', retryable: true } } });
  });
  await openFake(page, conversation);
  await emit(page, 'waiting.updated', {});
  await page.getByRole('region', { name: 'Message for later' }).getByRole('button', { name: 'Put it back' }).click();
  await expect(page.locator('.attachment-chip')).toHaveText(['plan.docx82 KB']);
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.getByText(/^Not now\./)).toBeVisible();
  expect(asked.map(({ givenFiles }) => givenFiles)).toEqual([['given-1']]);
  expect(machines.sent).toEqual([]);
  // Taken out of the box, the Mac does not keep it either.
  await page.getByRole('button', { name: 'Remove plan.docx' }).click();
  await expect.poll(() => machines.sent.map(({ what }) => what)).toEqual([`DELETE /api/threads/${THREAD_ID}/machine/files/given-1`]);
});

test('without the Mac it can be read, and nothing pretends to work', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, { state: 'asleep' });
  machines.answers = { 'draft-s1': { steps: someSteps(), made: [fakeMade()], sentBytes: 5 } };
  await machines.serve(page);
  await openFake(page, conversation);
  await expect(answer(page).getByRole('button', { name: 'Open prices.pdf' })).toBeEnabled();
  await openAis(page);
  await aiRow(page, 'Workspaces').click();
  machines.isAway = true;
  await page.context().setOffline(true);
  await aiRow(page, 'A price list as a PDF').click();
  await expect(aisSheet(page).getByText('Needs your Mac.')).toBeVisible();
  await aisSheet(page).getByRole('button', { name: 'Close' }).click();
  await expect(answer(page).getByRole('button', { name: 'Open prices.pdf' })).toBeDisabled();
  await expect(answer(page).getByText(/^In the workspace: 7 steps/)).toBeVisible();
  await page.context().setOffline(false);
});

test('something open from inside keeps it closed, and the page says so', async ({ page }) => {
  const conversation = askedInWorkspace();
  const machines = new FakeMachines(conversation).switchOn({}, {});
  machines.setup = { ...SETUP, wall: { ...WALL, lines: WALL.lines.map((line) => (line.to === 'home_network' ? { ...line, found: 'open' as const } : line)) } };
  await machines.serve(page);
  await openFake(page, conversation);
  const access = await openAccess(page);
  await expect(access.getByText('The workspace can reach your home network, so it stays closed.')).toBeVisible();
  await access.getByRole('button', { name: 'Close' }).click();
  await openAis(page);
  await aiRow(page, 'Workspaces').click();
  const sheet = aisSheet(page);
  await expect(sheet.getByRole('button', { name: 'Check again' }).last()).toBeVisible();
  expect(await misfits(page)).toEqual([]);
  await aiRow(page, 'A price list as a PDF').click();
  await expect(sheet.getByText(/^It stays closed for now\. Last used/)).toBeVisible();
  await sheet.getByText('What it can reach').click();
  await expect(sheet.getByRole('listitem').filter({ hasText: 'The workspace can reach your home network' }).last()).toHaveClass('bad');
  await sheet.getByRole('button', { name: 'Check again' }).last().click();
  await expect(sheet.getByText('Cannot reach your home network')).toBeVisible();
});

test('another device switches it on, and this one shows it', async ({ page }) => {
  const conversation = askedInWorkspace({ run: { configSnapshot: allowed() } });
  const machines = new FakeMachines(conversation);
  await machines.serve(page);
  await openFake(page, conversation);
  await expect(chip(page)).toHaveText('Chat only');
  machines.switchOn({}, {});
  await emit(page, 'thread.updated', { thread: conversation.thread });
  await expect(chip(page)).toHaveText('Workspace');
});

test('from the switch to the steps with a server that has made-up workspaces', async ({ page }) => {
  test.setTimeout(120_000);
  const server = await startOwnServer({ AI_COLLAB_PRETEND_WORKSPACES: 'true' });
  try {
    await page.goto(server.url);
    await openAccess(page);
    await theSwitch(page).click();
    await accessSheet(page).getByRole('button', { name: 'Done' }).click();
    await expect(chip(page)).toHaveText('Workspace');
    await page.locator('input.hidden-file-input').setInputFiles([{ name: 'prices.xlsx', mimeType: '', buffer: Buffer.from('PK') }]);
    await box(page).fill('Look around. [[tool workspace_run {"command":"echo hello; echo made > note.txt","why":"Saying hello"}]]');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await expect(page.locator('.user-bubble').getByRole('list', { name: 'Your files for the workspace' })).toContainText('prices.xlsx');
    const steps = answer(page).getByText(/^In the workspace: 1 step/);
    await expect(steps).toBeVisible({ timeout: 45_000 });
    await steps.click();
    const step = answer(page).locator('.machine-step', { hasText: 'Saying hello' });
    await step.locator('summary').click();
    await expect(step.getByLabel('The last lines')).toHaveText('hello');

    await openAis(page);
    await aiRow(page, 'Workspaces').click();
    await aisSheet(page).locator('.sheet-body:not([hidden]) .ai-row').first().click();
    await aiRow(page, 'Files').click();
    // It falls asleep only minutes after the answer.
    await aiRow(page, 'note.txt').click();
    await expect(aisSheet(page).locator('.machine-file')).toHaveText('made');
    await page.goBack();
    await page.goBack();
    const now = aisSheet(page).getByRole('region', { name: 'Now' });
    await now.getByRole('button', { name: 'Let it sleep' }).click();
    await expect(now).toContainText('Asleep');

    await page.reload();
    await expect(answer(page).getByText(/^In the workspace: 1 step/)).toBeVisible();
    await expect(page.getByRole('list', { name: 'Your files for the workspace' })).toContainText('prices.xlsx');

    // A file waits together with its message. Here the Mac sends it at once, because nobody is at a limit there.
    await page.route('**/api/providers/health**', async (route) => {
      const response = await route.fetch();
      const { providers, ...rest } = (await response.json()) as { providers: ProviderHealth[] };
      const atLimit = { ready: false, circuitState: 'open_quota', resetsAtMs: Date.now() + 3_600_000 };
      await route.fulfill({ response, json: { ...rest, providers: providers.map((one) => (one.provider === 'claude' ? { ...one, ...atLimit } : one)) } });
    });
    await page.reload();
    await expect(page.getByRole('button', { name: 'Add files for the workspace' })).toBeVisible();
    await page.locator('input.hidden-file-input').setInputFiles([{ name: 'plan.docx', mimeType: '', buffer: Buffer.from('PK') }]);
    await expect(page.locator('.attachment-chip')).toContainText('plan.docx');
    await box(page).fill('@claude And what is this?');
    await page.getByRole('button', { name: /^Send when Claude is back/ }).click();
    await expect(page.locator('.user-bubble')).toHaveCount(2);
    await expect(page.locator('.user-bubble').last().getByRole('list', { name: 'Your files for the workspace' })).toContainText('plan.docx');
    await expect(page.locator('.attachment-chip')).toHaveCount(0);
    // To its end, so that nothing is at work any more when the server goes.
    await expect(answer(page)).toContainText('I would ship the lean core first');
    await expect(page.getByRole('button', { name: 'Stop the answer' })).toHaveCount(0);
  } finally {
    await server.stop();
  }
});
