import { expect, test, type Page } from '@playwright/test';
import { startSecuredServer, type SecuredServer } from './servers.js';

let server: SecuredServer;
test.beforeAll(async () => {
  server = await startSecuredServer();
});
test.afterAll(async () => {
  await server.stop();
});

const signIn = (page: Page) => page.getByRole('heading', { name: 'Connect this device' });
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

async function offer(): Promise<{ link: string; pin: string }> {
  const text = await server.auth('pair');
  return {
    link: text.match(/Pairing URL : (\S+)/)![1]!,
    pin: text.match(/6-Digit PIN : ([\d ]+)/)![1]!.trim(),
  };
}

test('the PIN from the Mac signs a phone in, a wrong one does not', async ({ page }) => {
  const { pin } = await offer();
  await page.goto(server.url);
  await expect(signIn(page)).toBeVisible();
  const wrong = pin.startsWith('9') ? '000 000' : `9${pin.slice(1)}`;
  await page.getByLabel('6-digit PIN').fill(wrong);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('alert')).toContainText('That did not work');
  await expect(signIn(page)).toBeVisible();

  await page.getByLabel('6-digit PIN').fill(pin);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(composer(page)).toBeVisible();
  await page.reload();
  await expect(composer(page)).toBeVisible();
});

test('the QR code works once, and revoking signs out a phone that is in use', async ({
  page,
  browser,
}) => {
  const { link } = await offer();
  await page.goto(link);
  await expect(composer(page)).toBeVisible();
  expect(page.url()).not.toContain('token');

  const other = await browser.newContext();
  const second = await other.newPage();
  await second.goto(link);
  await expect(signIn(second)).toBeVisible();
  await expect(second.getByRole('alert')).toBeVisible();
  await other.close();

  await composer(page).fill('What stays on this phone');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await composer(page).fill('Not sent yet');
  await server.auth('revoke-all');
  await expect(signIn(page)).toBeVisible();
  await expect(page.getByText('What stays on this phone')).toHaveCount(0);

  const { pin } = await offer();
  await page.getByLabel('6-digit PIN').fill(pin);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(composer(page)).toHaveValue('Not sent yet');
});
