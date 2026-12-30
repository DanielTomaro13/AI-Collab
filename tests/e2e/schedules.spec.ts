import { expect, test, type Locator, type Page } from '@playwright/test';
import type { SchedulesOverview } from '../../src/shared/schedules.js';
import { fakeMessage } from './fakes.js';
import { fakeNews, fakeSchedules, fakeTask, line, missed, morning, openTask } from './schedule-fakes.js';

const cards = (page: Page) => page.getByRole('region', { name: 'Ready to go' });
const library = (page: Page) => page.locator('dialog[aria-labelledby="library-sheet-title"]');
const sheet = (page: Page) => page.locator('dialog[aria-labelledby="schedule-sheet-title"]');
const box = (page: Page) => sheet(page).getByRole('region', { name: 'What will happen' });
const taskLine = (page: Page) => page.getByRole('region', { name: 'Scheduled task', exact: true });
const news = (page: Page) => page.getByRole('region', { name: 'Since you were here' });
const headings = (page: Page) => page.locator('.task-heading');
const toast = (page: Page, text: string | RegExp) => page.locator('.toast-item', { hasText: text });
const button = (inside: Locator, name: string | RegExp) => inside.getByRole('button', { name, exact: typeof name === 'string' });

const stored = async (page: Page): Promise<SchedulesOverview> => (await (await page.request.get('/api/schedules')).json()) as SchedulesOverview;

/** No task is left from another test, and none goes on while this one looks. */
async function empty(page: Page): Promise<void> {
  for (const { id } of (await stored(page)).tasks) await page.request.delete(`/api/schedules/${id}`);
}

async function openLibrary(page: Page): Promise<void> {
  await cards(page).getByRole('button', { name: /^See all \d+$/ }).click();
  await expect(library(page)).toBeVisible();
}

async function setUp(page: Page, name = 'Morning briefing'): Promise<void> {
  await page.goto('/');
  await openLibrary(page);
  await library(page).locator('.library-row .option-card', { hasText: name }).click();
  await expect(sheet(page).getByRole('heading', { name, level: 2 })).toBeVisible();
}

/** Pretended as a whole, because some browsers do not let a test change a part of the real one. */
const setPermission = (page: Page, permission: NotificationPermission) =>
  page.addInitScript((value) => {
    Object.assign(window, { Notification: { permission: value, requestPermission: async () => value } });
    // Whoever was not asked yet has to be able to get messages. Safari's engine has no part for that in these tests.
    if (value === 'default' && !('PushManager' in window)) Object.assign(window, { PushManager: class {} });
  }, permission);

/** Everything that can be tapped is large enough, and nothing goes past the side. */
async function expectFits(page: Page, part: Locator): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const bad = await part.evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>('button, input, textarea, select')]
      .filter((one) => one.offsetParent)
      .flatMap((one) => {
        const { width, height, left, right } = one.getBoundingClientRect();
        const isFine = width >= 43.5 && height >= 43.5 && left >= -0.5 && right <= window.innerWidth + 0.5;
        return isFine ? [] : [`${one.textContent || one.ariaLabel} ${Math.round(width)}x${Math.round(height)} at ${Math.round(left)}`];
      }),
  );
  expect(bad).toEqual([]);
  expect(await part.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
}

test.beforeEach(({ page }) => empty(page));
test.afterEach(({ page }) => empty(page));

test.describe('setting a task up', () => {
  test('says what will happen, and nothing goes on before the yes', async ({ page }) => {
    await setPermission(page, 'granted');
    await setUp(page);
    await expect(sheet(page).getByText('At most five short lines each morning on what matters to you.')).toBeVisible();
    await expect(sheet(page).getByText('It needs web search.')).toBeVisible();
    await expect(button(sheet(page), 'Switch it on')).toBeDisabled();
    await expect(button(sheet(page), 'Try it once')).toBeDisabled();
    await expect(box(page)).toContainText('It cannot search the web, change files, send anything or use a paid API.');

    await sheet(page).getByRole('switch', { name: 'Web search' }).click();
    await expect(sheet(page).getByText('It needs web search.')).toBeHidden();
    await expect(box(page)).toContainText(/Every weekday at 6:50.*, time in .+\. Like 22 questions a month from your plans\./);
    await expect(box(page)).toContainText(/Next: .+ · .+ · .+\./);
    await expect(box(page)).toContainText('It may search the web. It cannot change files, send anything or use a paid API.');
    await expect(box(page)).toContainText('A MacBook sleeps when its lid is closed or when it runs on battery.');

    await button(sheet(page), 'Switch it on').click();
    await expect(sheet(page).getByRole('alert')).toHaveText('Answer this first: What should it look at?');
    const question = sheet(page).getByRole('textbox', { name: 'What should it look at?' });
    await expect(question).toBeFocused();
    expect((await stored(page)).tasks).toEqual([]);
    await question.fill('The weather in Leeds, cycling news');
    await button(sheet(page), 'Switch it on').click();
    await expect(sheet(page)).toBeHidden();
    await expect(toast(page, /^On\. The first one comes .+ at 6:50/)).toBeVisible();

    const { tasks } = await stored(page);
    expect(tasks).toMatchObject([{ fromId: 'morning-briefing', state: 'on', history: [], task: { web: true, question: 'The weather in Leeds, cycling news' } }]);
    expect(await page.locator('.user-bubble').count()).toBe(0);
  });

  test('asks once whether this device may tell, where it was not asked yet', async ({ page }) => {
    await setPermission(page, 'default');
    await setUp(page, 'Learn a little');
    await sheet(page).getByRole('textbox', { name: 'What do you want to learn, and what for?' }).fill('Spanish');
    await button(sheet(page), 'Switch it on').click();
    await expect(sheet(page).getByText(/^On\. The first one comes (today|tomorrow) at 6:30/)).toBeVisible();
    await expect(button(sheet(page), 'Allow notifications')).toBeVisible();
    await button(sheet(page), 'Not now').click();
    await expect(sheet(page)).toBeHidden();
    await expect(toast(page, 'was not saved')).toHaveCount(0);
  });

  test('asks the same after a try that was switched on with one tap', async ({ page }) => {
    await setPermission(page, 'default');
    await setUp(page, 'Learn a little');
    await sheet(page).getByRole('textbox', { name: 'What do you want to learn, and what for?' }).fill('Spanish');
    await button(sheet(page), 'Try it once').click();
    await button(taskLine(page), 'Switch it on').click();
    const said = toast(page, /On\. The first one comes (today|tomorrow) at 6:30.*\. Shall this device tell you\?/);
    await expect(button(said, 'Allow notifications')).toBeVisible();
  });

  test('takes any time, down to a single day', async ({ page }) => {
    await setUp(page, 'Learn a little');
    await sheet(page).getByRole('radio', { name: 'Other' }).click();
    await expect(box(page)).toContainText('Choose at least one day.');
    await button(sheet(page), 'Thursday').click();
    await button(sheet(page), 'Monday').click();
    await sheet(page).getByLabel('At', { exact: true }).fill('07:15');
    await expect(box(page)).toContainText(/Every Monday and Thursday at 7:15/);
    await sheet(page).getByRole('radio', { name: 'Once a month' }).click();
    await sheet(page).getByLabel('Day', { exact: true }).selectOption('last');
    await expect(box(page)).toContainText(/On the last day of each month at 7:15.*Like 1 question a month/);
    await sheet(page).getByRole('radio', { name: 'Once', exact: true }).click();
    await expect(box(page)).toContainText(/Once, on .+ at 7:15.*Like 1 question from your plans/);
    await sheet(page).getByLabel('Day', { exact: true }).fill('2020-01-01');
    await expect(box(page)).toContainText('This time is over. Choose another one.');
  });

  test('gives back what was typed when the sheet was closed too early', async ({ page }) => {
    await setUp(page, 'Learn a little');
    const question = sheet(page).getByRole('textbox', { name: 'What do you want to learn, and what for?' });
    await question.fill('Knots for sailing');
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toBeHidden();
    await toast(page, '“Learn a little” was not saved.').getByRole('button', { name: 'Put it back' }).click();
    await expect(question).toHaveValue('Knots for sailing');
  });

  test('begins with a message that was sent before', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Message prompt' }).fill('Which of my plants need water today?');
    await page.getByRole('button', { name: 'Send prompt' }).click();
    await page.getByRole('button', { name: 'More for this message' }).click();
    await page.getByRole('button', { name: 'Do this regularly…' }).click();
    await expect(sheet(page).getByRole('heading', { name: 'New scheduled task' })).toBeVisible();
    await expect(sheet(page).getByRole('textbox', { name: 'What should it do each time?' })).toHaveValue('Which of my plants need water today?');
    await expect(sheet(page).getByRole('textbox', { name: 'Name' })).toHaveValue('Which of my plants need water today?');
  });
});

test('says that what was chosen for a message does not come along into a task', async ({ page }) => {
  await page.goto('/');
  await openLibrary(page);
  await library(page).getByRole('button', { name: /^Critic/ }).click();
  await page.getByRole('textbox', { name: 'Message prompt' }).fill('A stall at the fair every week');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await page.getByRole('button', { name: 'More for this message' }).click();
  await page.getByRole('button', { name: 'Do this regularly…' }).click();
  await expect(sheet(page)).toContainText('“Critic” does not come along. Write here what counts each time.');
});

test.describe('a task that is set up', () => {
  test('is tried once, switched on, told what should be different, and deleted', async ({ page }) => {
    await setPermission(page, 'granted');
    await setUp(page, 'Learn a little');
    await sheet(page).getByRole('textbox', { name: 'What do you want to learn, and what for?' }).fill('Spanish for a holiday in May');
    await button(sheet(page), 'Try it once').click();
    await expect(page).toHaveURL(/\/t\//);
    await expect(headings(page)).toHaveCount(1);
    await expect(page.locator('.user-bubble')).toHaveCount(0);
    await expect(taskLine(page)).toContainText('This was a try. It is not switched on yet.');
    await button(taskLine(page), 'Switch it on').click();
    await expect(taskLine(page)).toContainText(/Every day, 6:30.* · next (today|tomorrow)/);
    await expect(toast(page, /^On\. The first one comes (today|tomorrow) at 6:30/)).toBeVisible();
    await expect(toast(page, 'Shall this device tell you?')).toHaveCount(0);

    await page.getByRole('button', { name: 'Different next time…' }).click();
    const wish = page.getByRole('textbox', { name: 'What should be different from now on?' });
    await wish.fill('only words for eating out');
    await page.getByRole('dialog', { name: 'Different next time' }).getByRole('button', { name: 'Save' }).click();
    const added = toast(page, 'From now on: only words for eating out');
    await expect(added).toBeVisible();
    expect((await stored(page)).tasks[0]!.wishes).toEqual(['only words for eating out']);
    await added.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => (await stored(page)).tasks[0]!.wishes).toEqual([]);

    await button(taskLine(page), 'Change').click();
    await expect(sheet(page).getByRole('region', { name: 'So far' }).getByRole('listitem')).toHaveCount(1);
    await button(sheet(page), 'Delete this task').click();
    await button(sheet(page), 'Tap again to delete it').click();
    await expect(sheet(page)).toBeHidden();
    await expect(taskLine(page)).toBeHidden();
    // The result stays.
    await expect(headings(page)).toHaveCount(1);
  });

  test('is paused and goes on, alone and with all others', async ({ page }) => {
    await setPermission(page, 'granted');
    await setUp(page, 'Learn a little');
    await sheet(page).getByRole('textbox', { name: 'What do you want to learn, and what for?' }).fill('Spanish');
    await button(sheet(page), 'Switch it on').click();
    await expect(sheet(page)).toBeHidden();
    await openLibrary(page);
    const list = library(page).locator('.task-list');
    await expect(list).toContainText('Today: 0 of 30 questions used');
    const its = list.getByRole('switch', { name: 'Learn a little' });
    await expect(its).toBeChecked();
    await its.click();
    await expect(its).not.toBeChecked();
    await expect(list).toContainText('You paused it.');
    await its.click();
    await expect(its).toBeChecked();
    await button(list, 'Pause all').click();
    await expect(its).not.toBeChecked();
    await button(list, 'Go on with all').click();
    await expect(its).toBeChecked();
    expect((await stored(page)).tasks[0]!.history).toEqual([]);

    await list.locator('.option-card').click();
    await expect(sheet(page).getByRole('heading', { name: 'Learn a little' })).toBeVisible();
    await sheet(page).getByLabel('At', { exact: true }).fill('19:05');
    await button(sheet(page), 'Save').click();
    await expect(sheet(page)).toBeHidden();
    await expect(list).toContainText('Every day, 7:05');
  });

  test('is not written over when another device changed it', async ({ page }) => {
    await setPermission(page, 'granted');
    await setUp(page, 'Learn a little');
    const question = sheet(page).getByRole('textbox', { name: 'What do you want to learn, and what for?' });
    await question.fill('Spanish');
    await button(sheet(page), 'Switch it on').click();
    await openLibrary(page);
    await library(page).locator('.task-list .option-card').click();
    const { id, task, updatedAt } = (await stored(page)).tasks[0]!;
    await page.request.put(`/api/schedules/${id}`, { data: { task: { ...task, question: 'French' }, on: true, basedOn: updatedAt } });
    await question.fill('Italian');
    await button(sheet(page), 'Save').click();
    await expect(sheet(page).getByRole('alert')).toHaveText(
      'This was changed on another device a moment ago. Save again to keep yours, or close this to keep the other one.',
    );
    await expect(question).toHaveValue('Italian');
    expect((await stored(page)).tasks[0]!.task.question).toBe('French');
    await button(sheet(page), 'Save').click();
    await expect(sheet(page)).toBeHidden();
    expect((await stored(page)).tasks[0]!.task.question).toBe('Italian');
  });
});

test.describe('what came, and what did not', () => {
  test('stands on the empty screen until it was looked at', async ({ page }) => {
    const dinner = fakeTask({
      id: 'dinner', task: { title: 'Dinner plan for the week', rule: { every: 'week', days: [4], at: '17:00' } },
      history: [missed(1, 'asleep')],
    });
    const { asked } = await fakeSchedules(page, [fakeTask({ history: [line(0)] }), dinner], [
      fakeNews(),
      fakeNews({ taskId: 'dinner', title: 'Dinner plan for the week', state: 'missed', why: 'asleep' }),
    ]);
    await page.goto('/');
    await expect(news(page)).toContainText(/Morning briefing · ready since .*6:53/);
    await expect(news(page)).toContainText('Dinner plan for the week did not run: Mac asleep');
    await expect(page.locator('.empty-state-logo')).toHaveCount(0);
    await expectFits(page, news(page));

    await button(news(page), 'Why: Dinner plan for the week').click();
    await expect(sheet(page).getByText(/^\w+ .*6:50.* missed, Mac asleep · next/)).toBeVisible();
    expect(asked).toEqual([{ what: 'POST dinner/seen', body: {} }]);
    await button(sheet(page), 'Do it now').click();
    await expect.poll(() => asked.at(-1)).toMatchObject({ what: 'POST dinner/now', body: { dueAt: morning(1) } });
  });

  test('says there that a task is paused, and why', async ({ page }) => {
    const paused = fakeTask({ state: 'paused', why: 'device_signed_out', nextDueAt: null });
    await fakeSchedules(page, [paused], [fakeNews({ state: 'paused', why: 'device_signed_out' })]);
    await page.goto('/');
    await expect(news(page)).toContainText('Morning briefing is paused');
    await button(news(page), 'Why: Morning briefing').click();
    await expect(sheet(page).getByText('Paused, because the device that switched it on was signed out.')).toBeVisible();
    await button(sheet(page), 'Close').click();
    await expect(news(page)).toBeHidden();
  });

  test('comes by itself to an empty conversation that stays open', async ({ page }) => {
    await page.clock.install();
    const { overview } = await fakeSchedules(page, [fakeTask({ history: [line(0)] })]);
    await page.goto('/');
    await button(page.locator('body'), 'Open conversations').click();
    await button(page.locator('body'), 'New conversation').click();
    await expect(page).toHaveURL(/\/t\//);
    await expect(page.locator('.empty-state-logo')).toBeVisible();
    overview.news = [fakeNews()];
    await page.clock.runFor(20_000);
    await expect(news(page)).toContainText(/Morning briefing · ready since .*6:53/);
  });

  test('can be put away', async ({ page }) => {
    const { asked } = await fakeSchedules(page, [fakeTask({ history: [line(0)] })], [fakeNews()]);
    await page.goto('/');
    await button(news(page), 'Put the news away').click();
    await expect(news(page)).toBeHidden();
    await expect(page.locator('.empty-state-logo')).toBeVisible();
    expect(asked).toEqual([{ what: 'POST fake-task/seen', body: {} }]);
  });

  test('heads each result with its time, and says why one came late', async ({ page }) => {
    const late = line(0, { why: 'asleep', startedAt: morning(0) + 142 * 60_000 });
    await fakeSchedules(page, []);
    await openTask(
      page,
      fakeTask({ history: [late, missed(1, 'offline'), line(2)], wishes: ['no football'] }),
      [fakeMessage({ id: 'own', runId: null, role: 'user', kind: 'prompt', agentId: null, content: 'Shorter, please', createdAt: Date.now() })],
    );
    await expect(headings(page)).toHaveCount(2);
    await expect(headings(page).last()).toContainText(/, 6:50.* · ran at 9:12.*, your Mac was asleep/);
    await expect(headings(page).first()).not.toContainText('ran at');
    await expect(page.getByRole('button', { name: 'Different next time…' })).toHaveCount(1);
    await page.getByRole('button', { name: 'Different next time…' }).click();
    // What the owner has just written may well be the wish.
    const wish = page.getByRole('textbox', { name: 'What should be different from now on?' });
    await expect(wish).toHaveValue('Shorter, please');
    // Going back closes only this, and the conversation stays.
    await page.goBack();
    await expect(wish).toBeHidden();
    await expect(page).toHaveURL(/\/t\//);
    await expect(headings(page)).toHaveCount(2);
  });

  test('says of a result only when it came itself, and not of the try before it', async ({ page }) => {
    await fakeSchedules(page, []);
    const again = line(0, { startedAt: morning(0) + 142 * 60_000 });
    await openTask(page, fakeTask({ history: [again] }), [], [{ ...again, runId: 'first-try', startedAt: morning(0) + 60_000 }]);
    await expect(headings(page)).toHaveCount(2);
    await expect(headings(page).first()).toHaveText(/, 6:50(\sAM)?$/);
    await expect(headings(page).last()).toContainText('ran at 9:12');
  });

  test('is one line when there was nothing new, and opens with a tap', async ({ page }) => {
    await fakeSchedules(page, []);
    await openTask(page, fakeTask({ history: [line(0, { state: 'nothing_new' }), line(1)] }));
    await expect(headings(page).last()).toContainText(/, 6:50.* · nothing new$/);
    await expect(page.getByText('NOTHING NEW', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Different next time…' })).toBeVisible();
    const row = headings(page).last().getByRole('button');
    const left = (heading: Locator) => heading.locator('svg').first().evaluate((icon) => icon.getBoundingClientRect().left);
    expect(await left(headings(page).last())).toBe(await left(headings(page).first()));
    await expectFits(page, headings(page).last());
    await row.click();
    await expect(row).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByText('NOTHING NEW', { exact: true })).toBeVisible();
  });

  test('is not offered twice when it did not work', async ({ page }) => {
    await fakeSchedules(page, []);
    const failed = line(0, { state: 'failed', why: 'agent_failed' });
    await openTask(page, fakeTask({ history: [failed] }));
    await expect(page.getByRole('button', { name: 'Do it now' })).toHaveCount(1);
    await expect(button(taskLine(page), 'Do it now')).toBeVisible();
    await openTask(page, fakeTask({ history: [failed], state: 'paused', why: 'failed_3', about: { last: 'agent_failed' }, nextDueAt: null }));
    await expect(button(taskLine(page), 'Go on')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Do it now' })).toHaveCount(1);
  });

  test('is told in the conversation with what helps', async ({ page }) => {
    const { asked } = await fakeSchedules(page, [fakeTask()]);
    await openTask(page, fakeTask({ history: [line(0, { state: 'waiting', why: 'left_for_you', runId: null }), line(1)] }));
    await expect(taskLine(page)).toContainText('Your plans are more than 85% used. The rest is left for you.');
    await button(taskLine(page), 'Do it anyway').click();
    await expect.poll(() => asked.at(-1)).toMatchObject({ what: 'POST fake-task/now', body: { anyway: true } });
  });

  test('is all in the history, with many misses in one line', async ({ page }) => {
    const history = [
      line(0), line(1, { state: 'nothing_new' }), missed(2, 'asleep'), line(3, { state: 'failed', why: 'agent_failed' }),
      missed(8, 'off', { times: 4, lastDueAt: morning(5) }),
    ];
    await fakeSchedules(page, [fakeTask({ history })]);
    await page.goto('/');
    await openLibrary(page);
    await library(page).locator('.task-list .option-card').click();
    const rows = sheet(page).getByRole('region', { name: 'So far' }).getByRole('listitem');
    await expect(rows).toHaveText([/ ready$/, / nothing new$/, / missed, Mac asleep$/, / did not work, no answer$/, /^Missed 4 times, .+ to .+: your Mac was off$/]);
  });
});

test('whoever travels is asked which time counts', async ({ page }) => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Tokyo' ? 'Europe/London' : 'Asia/Tokyo';
  const { asked } = await fakeSchedules(page, [fakeTask({ task: { zone } })], [fakeNews({ zone })]);
  await openTask(page, fakeTask({ task: { zone }, history: [line(0)] }));
  await expect(taskLine(page)).toContainText(/6:50.* is the time in (Tokyo|London), where you set this up\./);
  await taskLine(page).getByRole('button', { name: /^Use the time here, / }).click();
  await expect.poll(() => asked.at(-1)).toMatchObject({ what: 'PUT fake-task', body: { on: true, basedOn: 1 } });
  expect((asked.at(-1)!.body as { task: { zone: string } }).task.zone).not.toBe(zone);
  await page.goto('/');
  await expect(news(page).getByRole('button', { name: /^Use the time here, / })).toBeVisible();
});

for (const size of [{ width: 360, height: 640 }, { width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  for (const text of [16, 28]) {
    test(`everything fits at ${size.width} x ${size.height} with text of ${text}`, async ({ page }) => {
      await page.setViewportSize(size);
      const history = [missed(0, 'asleep'), line(1), missed(8, 'off', { times: 4, lastDueAt: morning(5) })];
      const paused = fakeTask({
        id: 'paused', state: 'paused', why: 'not_allowed', about: { need: 'web' }, nextDueAt: null, task: { title: 'What is new in my software' },
      });
      await fakeSchedules(page, [fakeTask({ history, wishes: ['no football'] }), paused], [
        fakeNews(),
        fakeNews({ taskId: 'paused', title: 'What is new in my software', state: 'missed', why: 'not_allowed' }),
        fakeNews({ taskId: 'other', title: 'Dinner plan for the week', state: 'missed', why: 'off', times: 4 }),
      ]);
      const grow = () => page.evaluate((px) => (document.documentElement.style.fontSize = `${px}px`), text);
      await page.goto('/');
      await grow();
      await expect(news(page)).toBeVisible();
      await expectFits(page, news(page));
      await openLibrary(page);
      await expectFits(page, library(page));
      await library(page).locator('.task-list .option-card').first().click();
      await expect(sheet(page)).toBeVisible();
      await expectFits(page, sheet(page));
      await sheet(page).getByRole('radio', { name: 'Other' }).click();
      await expectFits(page, sheet(page));
      await sheet(page).getByRole('radio', { name: 'Once', exact: true }).click();
      await expectFits(page, sheet(page));

      await openTask(page, fakeTask({ history: [line(1)], wishes: [] }));
      await grow();
      await expectFits(page, taskLine(page));
      await expectFits(page, page.locator('.turn-block').last());
    });
  }
}

