import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Opens the list of conversations and waits until it stands still. On a busy machine a tap comes while it still slides
 * in, and then it lands beside its place: on the pin of the row, which leaves a pinned conversation to later tests.
 */
export async function openList(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Open conversations' }).click();
  const list = page.locator('.thread-drawer.open');
  await expect(list).toBeVisible();
  await list.evaluate((el) => Promise.all(el.getAnimations().map(({ finished }) => finished)));
  return list;
}

/** The part of a row that opens its conversation. Pick it by a title that only this test uses: other tests share the server. */
export const titleIn = (list: Locator, title: string): Locator => list.locator('.thread-item-title-btn', { hasText: title });

let counted = 0;
/** This text with something behind it that no other test has, and no earlier run. */
export const onlyHere = (text: string): string => `${text} ${Date.now().toString(36)}${(counted += 1)}`;
