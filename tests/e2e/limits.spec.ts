import { expect, test, type Page } from '@playwright/test';
import type { ProviderHealth, ProviderId } from '../../src/shared/types.js';

/** What the message box says when somebody cannot answer. */

const LATER = new Date();
LATER.setDate(LATER.getDate() + 2);
LATER.setHours(23, 2, 0, 0);
const DAY = LATER.toLocaleDateString('en-US', { weekday: 'short' });

/** The real state of the Mac, with some agents changed. */
async function change(page: Page, changes: Partial<Record<ProviderId, Partial<ProviderHealth>>>) {
  await page.route('**/api/providers/health', async (route) => {
    const { providers } = (await (await route.fetch()).json()) as { providers: ProviderHealth[] };
    await route.fulfill({
      json: { providers: providers.map((p) => ({ ...p, ...changes[p.provider] })) },
    });
  });
}

const atLimit = (resetsAtMs = LATER.getTime()): Partial<ProviderHealth> => ({
  ready: false,
  circuitState: 'open_quota',
  resetsAtMs,
});
const signedOut: Partial<ProviderHealth> = { ready: false, authStatus: 'expired' };
const notSetUp: Partial<ProviderHealth> = { ready: false, authStatus: 'missing' };

const box = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const note = (page: Page) => page.locator('.ask-instead');

test('an agent at its limit is said before sending, and one tap asks another', async ({ page }) => {
  await change(page, { claude: atLimit(), antigravity: notSetUp, codex: notSetUp });
  await page.goto('/');
  await box(page).fill('What is new?');
  await expect(note(page)).toHaveCount(0);
  await box(page).fill('@claude What is new?');
  await expect(note(page)).toContainText(`Claude is at its limit until ${DAY}, 11:02 PM.`);
  const instead = note(page).getByRole('button', { name: 'Ask Grok instead' });
  expect((await instead.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await instead.click();
  await expect(box(page)).toHaveValue('@grok What is new?');
  await expect(note(page)).toHaveCount(0);
});

test('the same for the one agent that was chosen', async ({ page }) => {
  await change(page, { claude: signedOut });
  await page.goto('/');
  await page.locator('button.mode-pill-btn').click();
  const sheet = page.locator('dialog[aria-labelledby="mode-sheet-title"]');
  await sheet.getByRole('button', { name: /^Single Model/ }).first().click();
  await sheet.getByRole('button', { name: /^Claude/ }).click();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(note(page)).toContainText('Claude needs a new login.');
  await expect(note(page)).toContainText('on your Mac');
  await note(page).getByRole('button', { name: 'Ask Grok' }).click();
  await expect(note(page)).toHaveCount(0);
  await expect(box(page)).toHaveAttribute('placeholder', 'Ask Grok…');
});

test('when all are at their limit it says who is back first, not to look at the Mac', async ({ page }) => {
  const early = LATER.getTime() - 60 * 60 * 1000;
  await change(page, { claude: atLimit(), antigravity: atLimit(), codex: atLimit(), grok: atLimit(early) });
  await page.goto('/');
  const text = page.locator('.composer-provider-warning');
  await expect(text).toContainText(`No agent is ready. Grok is back first, at ${DAY}, 10:02 PM.`);
  await expect(text).not.toContainText('Mac');
});
