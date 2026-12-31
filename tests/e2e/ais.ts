import { expect, type Locator, type Page } from '@playwright/test';

/** "Your AIs", on whatever page of it is on top. Its name on screen is the title of that page. */
export const aisSheet = (page: Page): Locator => page.locator('dialog.ais-sheet[open]');

/** A row of the sheet that leads on. What it says after the name may change at any time. */
export const aiRow = (page: Page, name: string): Locator =>
  aisSheet(page).locator('.sheet-body:not([hidden]) .ai-row').filter({ has: page.getByText(name, { exact: true }) });

/** "Your AIs", through Settings, which works at every width. */
export async function openAis(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Open Settings' }).click();
  await page.getByRole('button', { name: 'Open Your AIs' }).click();
  await expect(aisSheet(page).getByRole('heading', { name: 'Your AIs', level: 2 })).toBeVisible();
  return aisSheet(page);
}

/** The page of one AI, from the list. */
export async function openAi(page: Page, name: string): Promise<Locator> {
  await aiRow(page, name).click();
  await expect(aisSheet(page).getByRole('heading', { name, level: 2 })).toBeVisible();
  return aisSheet(page);
}

/** What of the sheet sticks out at the side, or is too small for a finger. */
export const misfits = (page: Page): Promise<string[]> =>
  aisSheet(page).evaluate((sheet) => {
    const shown = (selector: string) => [...sheet.querySelectorAll<HTMLElement>(selector)].filter((el) => el.checkVisibility());
    const say = (el: HTMLElement, what: string) => `${what}: ${el.className || el.tagName} ${el.textContent!.trim().slice(0, 40)}`;
    const { right } = sheet.getBoundingClientRect();
    return [
      ...shown('.sheet-body').filter((el) => el.scrollWidth > el.clientWidth).map((el) => say(el, 'too wide')),
      ...shown('*').filter((el) => el.getBoundingClientRect().right > right + 1).map((el) => say(el, 'sticks out')),
      ...shown('button, summary').filter((el) => el.getBoundingClientRect().height < 43.5).map((el) => say(el, 'too small')),
    ];
  });
