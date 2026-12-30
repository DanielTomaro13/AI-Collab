import { expect, test, type Page } from '@playwright/test';
import { beginning, betweenSteps, checking, finished, finishing, ideasFromOne, openWorkflow, stoppedAgain, stuck, type FakeWorkflow } from './workflow-fakes.js';

const block = (page: Page) => page.getByRole('region', { name: 'Write, check, finish' });
const steps = (page: Page) => block(page).locator('.workflow-step');

test.describe('The block of a workflow', () => {
  test('shows who does what now and next, and stops all of it', async ({ page }) => {
    const { asked, goTo } = await openWorkflow(page, checking());
    await expect(page.locator('.user-bubble')).toHaveCount(1);
    await expect(block(page).getByRole('status')).toHaveText('Step 2 of 3');
    await expect(steps(page)).toHaveText(['DoneWriteClaude', 'NowCheckGrok is writing', 'NextFinishClaude']);

    const write = block(page).getByRole('button', { name: 'Write' });
    await write.click();
    await expect(write).toHaveAttribute('aria-expanded', 'true');
    await expect(block(page).getByText('10:00 to 11:00: Ada, Dora')).toBeVisible();
    await write.click();

    await goTo(finishing());
    await expect(block(page).getByRole('status')).toHaveText('Step 3 of 3');
    await expect(block(page).getByText('School fair, Saturday 12 June')).toBeVisible();
    await expect(block(page).getByText('How it came about: 2 texts')).toBeVisible();

    await block(page).getByRole('button', { name: 'Stop' }).click();
    await expect.poll(() => asked).toEqual([{ do: 'stop' }]);
  });

  test('leaves a note alone that is being written while a step ends, and takes it between two steps', async ({ page }) => {
    const { asked, goTo } = await openWorkflow(page, checking());
    const sent = page.waitForRequest((request) => request.url().includes('/interject'));
    const note = page.getByRole('textbox', { name: 'Note for the agents' });
    await note.fill('In a table, please');
    await goTo(betweenSteps());
    await expect(block(page).getByRole('status')).toHaveText('Step 3 of 3');
    await expect(note).toHaveValue('In a table, please');
    await page.getByRole('button', { name: 'Stop the answer' }).click();
    await expect.poll(() => asked).toEqual([{ do: 'stop' }]);

    await page.getByRole('button', { name: 'Send note' }).click();
    const request = await sent;
    expect(request.url()).toContain('/api/runs/part-2/interject');
    expect(request.postDataJSON()).toMatchObject({ content: 'In a table, please' });
    await goTo(finished());
    await expect(page.getByRole('textbox', { name: 'Message prompt' })).toBeVisible();
  });

  test('has the box for notes from the start, and keeps a note until the first step can take it', async ({ page }) => {
    const { goTo } = await openWorkflow(page, beginning());
    await expect(block(page).getByRole('status')).toHaveText('Step 1 of 3');
    const note = page.getByRole('textbox', { name: 'Note for the agents' });
    await note.fill('In a table, please');
    await page.getByRole('button', { name: 'Send note' }).click();
    await expect(page.getByText('The first step begins in a moment. Send your note then.')).toBeVisible();
    await expect(note).toHaveValue('In a table, please');
    await goTo(checking());
    await expect(block(page).getByRole('status')).toHaveText('Step 2 of 3');
    await expect(note).toHaveValue('In a table, please');
  });

  test('has the finished text on top, and how it came about below', async ({ page }) => {
    const { asked } = await openWorkflow(page, finished());
    await expect(block(page).getByRole('status')).toHaveText('Ready');
    await expect(block(page).locator('.message-card')).toHaveCount(1);
    await expect(block(page).getByText('Please check')).toBeVisible();
    for (const words of [/^\+ Ask/, 'Retry', 'Try again', 'Stop']) {
      await expect(block(page).getByRole('button', { name: words })).toHaveCount(0);
    }

    await block(page).getByText('How it came about: 2 texts').click();
    await expect(steps(page)).toHaveCount(3);
    await block(page).getByRole('button', { name: 'Check Grok' }).click();
    await expect(block(page).getByText('Everything else holds')).toBeVisible();
    await block(page).getByRole('button', { name: 'Do it again from here: Check' }).click();
    await expect.poll(() => asked).toEqual([{ do: 'from', part: 2 }]);
  });

  test('says why it is stuck, and goes on as the owner taps', async ({ page }) => {
    const { asked } = await openWorkflow(page, stuck());
    const problem = block(page).getByRole('alert');
    await expect(problem).toContainText(/Stopped at step 2 of 3: Grok is at its limit until .*\. What is done stays\./);
    await problem.getByRole('button', { name: 'Go on with Antigravity' }).click();
    await problem.getByRole('button', { name: 'Try again' }).click();
    await problem.getByRole('button', { name: 'Stop here' }).click();
    await expect.poll(() => asked).toEqual([{ do: 'from', part: 2, agent: 'antigravity' }, { do: 'from', part: 2 }, { do: 'stop' }]);
  });

  test('shows the finished text from before when it was done again and stopped', async ({ page }) => {
    await openWorkflow(page, stoppedAgain());
    await expect(block(page).getByText('You stopped it at step 3 of 3. What is done stays.')).toBeVisible();
    await expect(block(page).getByText('The finished text from before')).toBeVisible();
    await expect(block(page).getByText('Please check')).toBeVisible();
  });

  test('says who did not answer', async ({ page }) => {
    await openWorkflow(page, ideasFromOne());
    await expect(page.getByText('Collect: Only 1 of 2 answered here. Grok did not answer.')).toBeVisible();
  });

  for (const [width, height] of [[390, 844], [360, 640], [1280, 800]] as const) {
    test(`fits a screen of ${width} x ${height}, and every button is large enough`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const moments: [FakeWorkflow, string][] = [[checking(), 'Step 2 of 3'], [stuck(), ''], [stoppedAgain(), ''], [finished(), 'Ready']];
      const { goTo } = await openWorkflow(page, checking());
      for (const [moment, words] of moments) {
        await goTo(moment);
        await expect(block(page).getByRole('status')).toHaveText(words);
        const fold = block(page).locator('summary');
        if (await fold.isVisible()) await fold.click();
        expect(await tooSmall(page)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      }
    });
  }
});

/** Whatever can be tapped in the block and is too small, or goes past the side. */
const tooSmall = (page: Page) =>
  block(page).evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>('button, summary')]
      .filter((one) => one.offsetParent)
      .flatMap((one) => {
        const { width, height, left, right } = one.getBoundingClientRect();
        const isFine = width >= 43.5 && height >= 43.5 && left >= -0.5 && right <= window.innerWidth + 0.5;
        return isFine ? [] : [`${one.textContent} ${Math.round(width)}x${Math.round(height)}`];
      }),
  );

test('a workflow from the library writes, checks and finishes by itself, and can go back a step', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^See all \d+$/ }).click();
  const library = page.locator('dialog[aria-labelledby="library-sheet-title"]');
  await library.locator('.library-row', { hasText: 'Write, check, finish' }).locator('.option-card').click();
  const chosen = page.getByRole('region', { name: 'Chosen for your message' });
  await expect(chosen).toContainText('like 3 questions');

  await page.getByRole('textbox', { name: 'Message prompt' }).fill('A rota for the stall at the school fair');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(chosen).toBeHidden();
  await expect(page.locator('.user-bubble')).toHaveText('A rota for the stall at the school fair');
  await expect(block(page).getByRole('status')).toHaveText('Ready');
  await expect(block(page).locator('.message-card')).toHaveCount(1);

  await block(page).getByText('How it came about: 2 texts').click();
  await expect(steps(page)).toHaveCount(3);
  const again = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/api/workflows/'));
  await block(page).getByRole('button', { name: 'Do it again from here: Finish' }).click();
  expect((await again).postDataJSON()).toEqual({ do: 'from', part: 3 });
  await expect(block(page).getByRole('status')).toHaveText('Ready');

  await page.reload();
  await expect(block(page).getByRole('status')).toHaveText('Ready');
  await expect(page.locator('.user-bubble')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Message prompt' }).fill('Make it shorter');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.user-bubble')).toHaveCount(2);
  await expect(page.locator('.workflow-block')).toHaveCount(1);

  const mode = page.getByRole('button', { name: /^Mode: / });
  const modeBefore = await mode.getAttribute('aria-label');
  await page.locator('.turn-block').first().getByRole('button', { name: 'More for this message' }).click();
  await page.getByRole('button', { name: /Change and ask again/ }).click();
  await expect(page.getByRole('textbox', { name: 'Message prompt' })).toHaveValue('A rota for the stall at the school fair');
  await expect(chosen).toContainText('Write, check, finish');
  await expect(mode).toHaveAttribute('aria-label', 'Mode: Workflow');
  // Without the workflow the way of asking is the one from before.
  await chosen.getByRole('button', { name: 'Take Write, check, finish off' }).click();
  await expect(mode).toHaveAttribute('aria-label', modeBefore!);
});
