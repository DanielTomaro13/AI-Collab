import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PROVIDER_IDS, type ProviderId } from '../../src/shared/types.js';
import { PROVIDER_DISPLAY_NAMES } from '../../src/shared/wording.js';
import { callIn, programs, programSetting, signInCodex } from '../real-programs.js';
import { startStandInGemini } from '../stand-in-gemini.js';
import { startStandInModels } from '../stand-in-models.js';
import { setUpYes, startConnectedServer, type ConnectedServer, type Phone } from './connected.js';

/**
 * A question from the screen of a phone to a service and back, in every way of working. Agents whose programs are named
 * in the variables of tests/real-programs.ts run as these programs, with a stand-in for their model. The others are the
 * stand-ins of the app.
 */
test.use({ baseURL: `http://localhost:${process.env.AI_COLLAB_E2E_PORT ?? '18787'}` });
test.describe.configure({ mode: 'serial', timeout: 240_000 });

const real = PROVIDER_IDS.filter((id) => programs[id]);
const MARKER = '[[tool ';
const WISH = /\[\[tool (\S+) (\{.*?\})\]\]/g;
const LOOK_ONLY = 'In this step you can only look things up';

/** Looks something up, or writes it down where that is allowed. */
function callFor(id: ProviderId, told: string) {
  const wishes = [...told.matchAll(WISH)];
  const wish = told.includes('You can use these connected services') ? wishes.at(told.includes(LOOK_ONLY) ? 0 : -1) : undefined;
  return wish ? callIn[id](wish[1]!, JSON.parse(wish[2]!) as object) : null;
}

const plan = `Everybody takes a part.\n\n\`\`\`ai-collab-plan\n${JSON.stringify({
  goal: 'Write it down', execution: 'team', needsRevisionRound: false, successCriteria: ['It is written down'], sharedArtifactOutline: ['Parts'],
  subtasks: PROVIDER_IDS.map((owner, i) => ({ id: `s${i}`, title: `Part ${i}`, owner, role: 'Writer', instructions: 'Write it down.', dependsOn: [] })),
})}\n\`\`\``;
const answerWith = (told: string, results: string[]): string =>
  told.includes('lead coordinator of a collaborative') ? plan : `This came back: ${results.join(' ') || 'nothing'}`;

let mac: ConnectedServer;
let phone: Phone;
const over: (() => unknown)[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-e2e-real-')));
  over.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const codexHome = path.join(root, 'codex');
  const settings: Record<string, string> = { AI_COLLAB_CODEX_HOME_DIR: codexHome };
  settings.SANDBOX_MODE = programs.antigravity || process.platform !== 'darwin' ? (process.env.AI_COLLAB_REAL_AGY_SANDBOX ?? 'off') : 'strict';
  for (const id of real) {
    const models = id === 'antigravity' ? await startStandInGemini(MARKER) : await startStandInModels();
    over.push(models.close);
    if ('tools' in models) models.play((_tools, told) => callFor(id, told), answerWith);
    else models.play((told) => [callFor(id, told)].filter((call) => call !== null), answerWith);
    Object.assign(settings, programSetting(id, root, models.url), { [`${id.toUpperCase()}_TRANSPORT`]: 'cli' });
  }
  if (programs.codex) signInCodex(codexHome);
  if (programs.antigravity) {
    const file = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ modelProvider: 'gemini' }));
    over.push(() => fs.rmSync(file, { force: true }));
  }
  mac = await startConnectedServer(undefined, settings, { search: 'ask', fetch: 'free', create_page: 'ask' });
  over.push(mac.stop);
  phone = await mac.pair(browser);
  over.push(() => phone.context.close());
  await setUpYes(phone, mac.code());
});
test.afterAll(async () => {
  for (const end of over.reverse()) await end();
});

const press = (page: Page | Locator, name: string | RegExp): Locator => page.getByRole('button', { name, exact: typeof name === 'string' });
const modes = (page: Page) => page.locator('dialog[aria-labelledby="mode-sheet-title"]');
const used = (page: Page) => page.locator('.used-call');
const wishesFor = (title: string) => `${title} [[tool notes_search {"query":"offsite"}]] and then [[tool notes_create_page {"title":"${title}"}]]`;

async function begin(page: Page): Promise<void> {
  await page.goto(mac.url);
  await page.locator('.access-chip').click();
  const notes = page.getByRole('switch', { name: /^Notes/ });
  await notes.click();
  await expect(notes).toBeChecked();
  await press(page, 'Done').click();
}

async function choose(page: Page, mode: RegExp, agents?: readonly ProviderId[]): Promise<void> {
  await page.locator('button.mode-pill-btn').click();
  await press(modes(page), mode).click();
  await press(modes(page), 'Done').click();
  await expect(modes(page)).toBeHidden();
  if (!agents) return;
  // The ones that are wanted first, because one always stays chosen.
  for (const id of [...agents, ...PROVIDER_IDS.filter((other) => !agents.includes(other))]) {
    const chip = page.locator('.agent-picker-row button', { hasText: PROVIDER_DISPLAY_NAMES[id] });
    const wanted = String(agents.includes(id));
    if ((await chip.getAttribute('aria-pressed')) !== wanted) await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', wanted);
  }
}

async function send(page: Page, text: string): Promise<void> {
  await page.locator('.composer-textarea').fill(text);
  await press(page, 'Send prompt').click();
  await expect(press(page, 'Stop the answer')).toBeVisible();
}

/** The owner allows whatever is asked, until nobody is at work any more. Returns how often that was. */
async function allowAll(page: Page, isOver: () => Promise<boolean>): Promise<number> {
  const question = page.locator('.question-card.waiting').first();
  let count = 0;
  await expect(async () => {
    if (await question.isVisible()) {
      // It counts only for somebody who has seen the whole question.
      await question.evaluate((el) => el.scrollIntoView({ block: 'end' }));
      await press(question, 'Allow once').click({ timeout: 5_000 });
      count += 1;
    }
    expect(await isOver()).toBe(true);
  }).toPass({ timeout: 200_000, intervals: [250] });
  return count;
}
const isIdle = (page: Page) => () => press(page, 'Stop the answer').isHidden();

/** Of what is on the way to the service from here on: how often something was looked up, and how often written. */
function countFrom() {
  const from = mac.notebook.calls.length;
  return () => ({
    looked: mac.notebook.calls.slice(from).filter(({ tool }) => tool === 'search').length,
    written: mac.notebook.calls.slice(from).filter(({ tool }) => tool === 'create_page').length,
  });
}

for (const id of PROVIDER_IDS) {
  test(`${PROVIDER_DISPLAY_NAMES[id]} alone writes something down after a yes`, async () => {
    const { page } = phone;
    await begin(page);
    await choose(page, /^Ask Selected/, [id]);
    const came = countFrom();
    await send(page, wishesFor(`Alone ${id}`));
    await expect(page.getByRole('heading', { name: `${PROVIDER_DISPLAY_NAMES[id]} wants to use Notes` })).toBeVisible();
    expect(came()).toEqual({ looked: 0, written: 0 });
    await allowAll(page, isIdle(page));
    expect(came().written).toBe(1);
    const answer = page.locator('.message-card').last();
    await expect(answer).toContainText(`Created "Alone ${id}"`);
    await expect(answer.getByText('Mock', { exact: true })).toHaveCount(real.includes(id) ? 0 : 1);
    await expect(used(page).last()).toContainText('Notes: Create page');
    await expect(used(page).last()).toContainText('you allowed it');
  });
}

test('side by side everybody looks something up, and nobody writes', async () => {
  const { page } = phone;
  await begin(page);
  await choose(page, /^Ask Selected/, PROVIDER_IDS);
  const came = countFrom();
  await send(page, wishesFor('Side by side'));
  expect(await allowAll(page, isIdle(page))).toBe(PROVIDER_IDS.length);
  expect(came()).toEqual({ looked: PROVIDER_IDS.length, written: 0 });
  await expect(used(page)).toHaveCount(PROVIDER_IDS.length);
  for (const answer of await page.locator('.message-card').all()) await expect(answer).toContainText('1 note about "offsite"');
});

test('they work it out with what each of them looked up', async () => {
  const { page } = phone;
  await begin(page);
  await choose(page, /^Work It Out/, PROVIDER_IDS);
  const came = countFrom();
  await send(page, wishesFor('Work it out'));
  const yeses = await allowAll(page, isIdle(page));
  expect(yeses).toBeGreaterThan(PROVIDER_IDS.length);
  expect(came()).toEqual({ looked: yeses, written: 0 });
  await expect(page.getByText('1 note about "offsite"').last()).toBeVisible();
});

test('in a relay each step may write something down', async () => {
  const { page } = phone;
  await begin(page);
  await choose(page, /^Relay/);
  const came = countFrom();
  await send(page, wishesFor('Relay'));
  const yeses = await allowAll(page, isIdle(page));
  const { looked, written } = came();
  expect(written).toBe(3);
  expect(yeses).toBe(looked + written);
  await expect(page.getByText('Created "Relay"').last()).toBeVisible();
});

test('they work together, and each writes down its part', async () => {
  const { page } = phone;
  await begin(page);
  await choose(page, /^Work Together/);
  const came = countFrom();
  await send(page, wishesFor('Work together'));
  const yeses = await allowAll(page, isIdle(page));
  expect(came().written).toBe(PROVIDER_IDS.length);
  // Of parts that want the same at the same time, the later one is asked for once more when the first is done.
  expect(yeses).toBeGreaterThanOrEqual(came().looked + came().written);
  await press(page, /^How the team did it/).click();
  await expect(used(page).filter({ hasText: 'Notes: Create page' })).toHaveCount(PROVIDER_IDS.length);
});

test('the steps of a workflow write something down', async () => {
  const { page } = phone;
  await begin(page);
  await press(page, 'Open conversations').click();
  await press(page, 'Library').click();
  const library = page.locator('dialog[aria-labelledby="library-sheet-title"]');
  await library.locator('.library-row', { hasText: 'Write, check, finish' }).locator('.option-card').click();
  const came = countFrom();
  await send(page, wishesFor('Workflow'));
  const block = page.getByRole('region', { name: 'Write, check, finish' });
  const yeses = await allowAll(page, async () => (await block.getByRole('status').textContent()) === 'Ready');
  expect(came().written).toBe(3);
  expect(yeses).toBe(came().looked + came().written);
  await expect(block.locator('.message-card').last()).toContainText('Created "Workflow"');
});

/** Saves a task that begins only when it is told to, with the yes of the phone to what it may do then. */
async function saveTask(page: Page, id: string, agent: ProviderId, question: string): Promise<string> {
  return page.evaluate(
    async ({ id, agent, question }) => {
      const ask = async (path: string, body?: object) =>
        (await fetch(path, { method: body ? 'PUT' : 'GET', headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
      const bytes = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (letter) => letter.charCodeAt(0));
      const text = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      const { connections, yesKey } = await ask('/api/connections');
      const uses = connections.map((one: { id: string }) => one.id);
      const body = {
        task: {
          title: `Task ${agent}`, ask: 'What?', question, text: 'Look into the notes.', needs: [], rule: { every: 'day', at: '03:00' }, zone: 'UTC',
          usefulMinutes: 60, tell: 'always', remembers: 0, who: [agent], prefer: [], web: false, projectId: null, connections: uses,
        },
        on: true,
        ceiling: { [agent]: { web: true, files: true, connections: uses } },
      };
      const { needsYes } = await ask(`/api/schedules/${id}`, body);
      const signed = (await navigator.credentials.get({
        publicKey: { challenge: bytes(needsYes.challenge), allowCredentials: [{ type: 'public-key', id: bytes(yesKey.credentialId) }], userVerification: 'required' },
      })) as PublicKeyCredential;
      const { clientDataJSON, authenticatorData, signature } = signed.response as AuthenticatorAssertionResponse;
      const proof = { clientData: text(clientDataJSON), authData: text(authenticatorData), signature: text(signature) };
      return (await ask(`/api/schedules/${id}`, { ...body, proof })).task.threadId as string;
    },
    { id, agent, question },
  );
}

test('a scheduled task uses what runs without asking, and nothing else', async () => {
  const { page } = phone;
  await page.goto(mac.url);
  const from = mac.notebook.calls.length;
  for (const id of PROVIDER_IDS) {
    const thread = await saveTask(page, `task-for-${id}`, id, 'See [[tool notes_search {"query":"offsite"}]] and [[tool notes_fetch {"id":"7"}]]');
    await page.goto(new URL(`/t/${thread}`, mac.url).href);
    await page.getByRole('region', { name: 'Scheduled task', exact: true }).getByRole('button', { name: 'Change' }).click();
    await page.locator('dialog[aria-labelledby="schedule-sheet-title"]').getByRole('button', { name: 'Do it now' }).click();
    await expect(page.locator('.message-card').last()).toContainText('Note 7: Offsite in June.', { timeout: 60_000 });
    await expect(used(page).filter({ hasText: 'Notes: Open a note' })).toHaveCount(1);
    await expect(page.locator('.question-card')).toHaveCount(0);
  }
  expect(mac.notebook.calls.slice(from).map(({ tool }) => tool)).toEqual(PROVIDER_IDS.map(() => 'fetch'));
});
