import { test, type Page } from '@playwright/test';

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
for (const how of ['fill', 'fill later', 'type'] as const) {
  for (let i = 0; i < 70; i++) {
    test(`${how} ${i}`, async ({ page }) => {
      const log: string[] = [];
      page.on('console', (m) => m.text().startsWith('F ') && log.push(m.text().slice(2)));
      await page.addInitScript(() => {
        const say = (what: string) => console.log(`F ${Math.round(performance.now())} ${what}`);
        for (const type of ['focus', 'blur', 'beforeinput', 'input', 'keydown'])
          addEventListener(type, (e) => {
            const el = e.target as HTMLTextAreaElement;
            say(`${type} ${el.tagName ?? 'window'} value=${el.value?.length} pageHasFocus=${document.hasFocus()}`);
          }, true);
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k: string, v: string) {
          if (k.includes('draft')) say(`draft saved ${v.length}`);
          write.call(this, k, v);
        };
        const remove = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function (k: string) {
          if (k.includes('draft')) say('draft REMOVED');
          remove.call(this, k);
        };
        let known: Element | null = null;
        new MutationObserver(() => {
          const now = document.querySelector('textarea');
          if (now !== known) say(`box ${known ? (now ? 'REPLACED' : 'REMOVED') : 'appears'}`);
          known = now;
        }).observe(document, { childList: true, subtree: true });
      });
      await page.goto('/');
      if (how === 'type') {
        await composer(page).click();
        await page.keyboard.type('Hello there');
      } else {
        if (how === 'fill later') await page.waitForTimeout(700);
        await composer(page).fill('Hello there');
      }
      await page.waitForTimeout(600);
      const value = await composer(page).inputValue();
      const ok = value === 'Hello there';
      console.log(`TYPED ${how.replace(' ', '-')} ${ok ? 'ok' : `BAD "${value}"`}`);
      if (!ok || i === 0) console.log(log.map((l) => `   ${l}`).join('\n'));
    });
  }
}
