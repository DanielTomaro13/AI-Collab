import { expect, test, type Page } from '@playwright/test';
import { permitsOf } from '../../src/server/linked/permit.js';
import { LinkedStore } from '../../src/server/linked/store.js';
import type { LinkedAi } from '../../src/server/linked/types.js';
import { addLinked, CLOUD, GARAGE, STUDY, type LinkedInput } from '../linked-harness.js';
import { startMac, type MacWorld } from '../mac-page-world.js';
import { startStandInChat, type StandInChat } from '../stand-in-chat.js';
import { startLists } from '../stand-in-lists.js';
import { fits } from './fits.js';

/** Linking other AIs on the page on the Mac, in a real browser. */

let mac: MacWorld;
let ollama: StandInChat;
test.beforeEach(async () => {
  ollama = await startStandInChat({ models: ['small:8b', 'tiny:1b'] });
  mac = await startMac({ start: '/ais', ais: { look: [{ port: ollama.port, choice: 'ollama' }], isOnlyOne: () => false } });
});
test.afterEach(async () => {
  await mac.close();
  await ollama.close();
});

const heading = (page: Page, name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const only = (): LinkedAi => new LinkedStore(mac.db).there()[0]!;
function linked(input: LinkedInput): LinkedAi {
  const ai = addLinked(mac.db, input);
  permitsOf(mac.config.dataDir).write(ai.id, { address: ai.address!, place: ai.place, ...(ai.place === 'company' ? { key: 'made-up-key-of-a-company' } : {}) });
  return ai;
}

for (const width of [0, 1280]) {
  test(`from Ollama to the first question, ${width ? 'on a computer' : 'where there is little room'}`, async ({ page }) => {
    if (width) await page.setViewportSize({ width, height: 800 });
    const next = async (name: string, title: string) => {
      await page.getByRole('button', { name }).click();
      await heading(page, title);
      await fits(page);
    };
    await page.goto(mac.page.once);
    await heading(page, 'Other AIs');
    await fits(page);
    await next('Look for AIs on this Mac', 'Found on this Mac');
    await next('Ollama', 'Which model?');
    await expect(page.getByLabel('Fast')).toHaveValue('small:8b');
    await next('Go on', 'What do you want to call it?');
    // Nobody has chosen for the owner, so nothing goes on without a choice.
    await page.getByLabel('Its name').fill('Study');
    await page.getByRole('button', { name: 'Link it' }).click();
    await heading(page, 'What do you want to call it?');
    await page.getByText('Only when I choose it myself').click();
    await next('Link it', 'Study is linked');
    await expect(page.getByText('@study What is a good name for a cat?')).toBeVisible();
    expect(only()).toMatchObject({ name: 'Study', isOn: true, byItself: false });
    expect(ollama.questions()).toHaveLength(1);
  });
}

test('the same way with the keyboard alone', async ({ page, browserName }) => {
  // Safari goes to links and buttons only with Option held.
  const tab = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(mac.page.once);
  /** Goes on until the wanted one is reached. Whatever has the focus can be seen. */
  const reach = async (name: RegExp) => {
    for (let n = 0; n < 40; n += 1) {
      await page.keyboard.press(tab);
      const { words, isSeen } = await page.evaluate(() => {
        const one = document.activeElement as HTMLInputElement;
        const { top, bottom } = one.getBoundingClientRect();
        const ring = getComputedStyle(one);
        const hasRing = ring.outlineStyle !== 'none' && parseFloat(ring.outlineWidth) > 0;
        return { words: `${one.name ?? ''} ${(one.labels?.[0] ?? one).textContent}`.trim(), isSeen: hasRing && top >= 0 && bottom <= innerHeight };
      });
      expect(isSeen, `“${words}” is not seen`).toBe(true);
      if (name.test(words)) return;
    }
    throw new Error(`${String(name)} is not reached.`);
  };
  await reach(/^Look for AIs/);
  await page.keyboard.press('Enter');
  await heading(page, 'Found on this Mac');
  await reach(/^Ollama/);
  await page.keyboard.press('Enter');
  await heading(page, 'Which model?');
  await reach(/^fast/);
  await page.keyboard.type('tiny');
  await expect(page.getByLabel('Fast')).toHaveValue('tiny:1b');
  await reach(/^Go on/);
  await page.keyboard.press('Enter');
  await heading(page, 'What do you want to call it?');
  await reach(/^name/);
  await page.getByLabel('Its name').selectText();
  await page.keyboard.type('Kitchen');
  await reach(/^choice/);
  await page.keyboard.press('Space');
  await reach(/^Link it/);
  await page.keyboard.press('Enter');
  await heading(page, 'Kitchen is linked');
  expect(only()).toMatchObject({ name: 'Kitchen', byItself: false, settings: { models: { fast: 'tiny:1b' } } });
});

test('a price of 0 that comes from a service is confirmed before anything is asked there', async ({ page }) => {
  const free = { id: 'cloud-fast', pricing: { prompt: '0', completion: '0' } };
  const service = await startLists({ '/v2/models': { data: [free] } });
  try {
    const { settings } = CLOUD;
    const ai = linked({ ...CLOUD, choice: 'other', address: `${service.url}/v1`, settings: { ...settings, models: { fast: 'cloud-fast', deep: 'cloud-fast' }, price: null } });
    for (const width of [0, 360, 1280]) {
      if (width) await page.setViewportSize({ width, height: 640 });
      await page.goto(mac.page.url.replace(/ais$/, `ais/a/${ai.id}/address`));
      await page.getByLabel('Address').fill(`${service.url}/v2`);
      await page.getByRole('button', { name: 'Save and test' }).click();
      await heading(page, 'What does it cost?');
      await expect(page.getByText('no spending limit can stop answers that cost 0')).toBeVisible();
      await expect(page.getByLabel('Input, in dollars')).toHaveValue('0');
      await fits(page);
      await page.getByRole('button', { name: 'Save the price' }).click();
      await heading(page, `Change ${ai.name}?`);
      await fits(page);
    }
    expect(only().address).toBe(`${service.url}/v1`);
    expect(new Set(service.asked.map(({ what }) => what))).toEqual(new Set(['GET /v2/models']));
  } finally {
    await service.close();
  }
});

test('every page of it fits, also with large text and on a small phone', async ({ page }) => {
  const long = 'someone/a-model-with-a-very-long-name-that-has-no-end-GGUF:Q4_K_M';
  const [study, garage, cloud] = [
    linked({ ...STUDY, address: ollama.url }),
    linked({ ...GARAGE, name: 'Garage with a long name', placeName: 'a-computer-with-a-long-name.local' }),
    linked({ ...CLOUD, settings: { ...CLOUD.settings, models: { fast: long, deep: long }, passesOn: true } }),
  ];
  const backup = addLinked(mac.db, { ...CLOUD, id: 'own:backup0001', name: 'From a backup' });
  ollama.models = ['small:8b', long];
  const choices = ['deepseek', 'qwen', 'hugging-face', 'openrouter', 'ollama', 'lm-studio', 'other', 'other?for=Google%20Gemini'];
  const of = ({ id }: LinkedAi, steps: string[]) => steps.map((step) => `ais/a/${id}${step}`);
  const places = [
    'ais', 'ais/new', ...choices.map((choice) => `ais/new/c/${choice}`), ...of(study, ['', '/linked', '/model', '/name', '/address']),
    ...of(garage, ['', '/linked', '/name', '/address']), ...of(cloud, ['', '/linked', '/name', '/price', '/key', '/address', '/remove']), ...of(backup, ['', '/key']),
  ];
  for (const width of [0, 360]) {
    if (width) await page.setViewportSize({ width, height: 640 });
    for (const place of places) {
      await page.goto(mac.page.url.replace(/ais$/, place));
      await expect(page.locator('h1'), place).toBeVisible();
      await fits(page);
      await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
      await fits(page);
      // The two letters of an AI stay beside each other in their box.
      const marks = await page.locator('.agent.own').evaluateAll((all) => all.map((el) => el.scrollHeight - el.clientHeight));
      expect(marks.filter((more) => more > 0), place).toEqual([]);
    }
  }
});
