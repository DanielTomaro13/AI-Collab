import { expect, type Page } from '@playwright/test';

/** Nothing sticks out at the side, and everything that can be pressed is large enough for a finger. */
export async function fits(page: Page): Promise<void> {
  const { over, small } = await page.evaluate(() => {
    const pressable = [...document.querySelectorAll('a, button, input:not([type="hidden"]), select, textarea, summary')];
    // A tick or a choice is as large as the label around it.
    const boxes = pressable.filter((one) => !one.closest('p')).map((one) => one.closest('label') ?? one);
    return {
      over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      small: boxes.filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().height < 44).map((one) => one.textContent!.trim().slice(0, 40)),
    };
  });
  expect(over, `${page.url()} is too wide`).toBeLessThanOrEqual(0);
  expect(small, `too small on ${page.url()}`).toEqual([]);
}
