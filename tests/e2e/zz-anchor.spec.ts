import { expect, test, type Page } from '@playwright/test';
import {
  THREAD_ID,
  emit,
  emitAll,
  fakeMessage,
  fakeRun,
  fakeThread,
  finishedTeamConversation,
  openFake,
  teamConversation,
} from './fakes.js';

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const title = (page: Page) => page.locator('.top-bar-title');

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
}

/** Asks on the real server and returns the conversation's address once the answer is there. */
async function ask(page: Page, text: string): Promise<string> {
  await page.goto('/');
  await send(page, text);
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expect(composer(page)).toBeVisible();
  return new URL(page.url()).pathname;
}

async function openDrawer(page: Page) {
  await page.getByRole('button', { name: 'Open conversations' }).click();
  return page.locator('.thread-drawer');
}


test('a finished team answer is shown from its top, without a hint that there is more', async ({ page }) => {
  const done = finishedTeamConversation();
  const final = done.messages[done.messages.length - 1]!;
  const long = { ...final, content: `## Launch plan\n\n${'One more paragraph.\n\n'.repeat(60)}` };
  await openFake(page, {
    ...done,
    runs: [{ ...done.runs[0]!, status: 'running', finishedAt: null }],
    messages: done.messages.slice(0, -1),
  });
  await page.locator('.feed-container').evaluate((el) => {
    const log: string[] = [];
    (window as unknown as { seen: string[] }).seen = log;
    const note = (why: string) => {
      const h = [...document.querySelectorAll('h2')].find((x) => x.textContent === 'Launch plan');
      const line = `${why} top=${el.scrollTop} height=${el.scrollHeight} client=${el.clientHeight} answer=${h ? Math.round(h.getBoundingClientRect().top) : '-'}`;
      if (log.at(-1) !== line) log.push(line);
    };
    note('start');
    el.addEventListener('scroll', () => note('scroll'));
    const frame = () => { note('frame'); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  });
  await emitAll(page, [
    { type: 'message.started', payload: { message: { ...long, content: '', status: 'streaming' } } },
    { type: 'message.done', payload: { message: long } },
    { type: 'run.completed', payload: { status: 'completed' } },
  ]);
  await page.waitForTimeout(1500);
  const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  console.log(seen.slice(-25).join('\n'));
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeInViewport({ timeout: 1000 });
});
