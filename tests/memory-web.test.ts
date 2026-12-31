import './page-in-node.js';
import { act, createElement, type ComponentProps, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { formatMemory } from '../src/server/memory/file.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { viewOf } from '../src/server/linked/view.js';
import { AppError } from '../src/shared/errors.js';
import type { LinkedView } from '../src/shared/linked.js';
import { MEMORY_LIMITS, TOO_LONG, type GoesAlong, type MemoryLine } from '../src/shared/memory.js';
import { PROVIDER_IDS, type LinkedId, type MessageRecord, type ProviderHealth, type ProviderId, type RunRecord } from '../src/shared/types.js';
import { Feed } from '../src/web/components/Feed.js';
import { OwnMessageMenu } from '../src/web/components/OwnMessageMenu.js';
import { MemoryOfAi } from '../src/web/components/memory/MemoryOfAi.js';
import { MemoryPage } from '../src/web/components/memory/MemoryPage.js';
import { SuggestionLine } from '../src/web/components/memory/SuggestionLine.js';
import { MemoryHere } from '../src/web/lib/ais-context.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { memoryApi } from '../src/web/lib/api-memory.js';
import { readProviders } from '../src/web/lib/linked.js';
import {
  askToForget, choicesFor, countOf, fillOf, groupLines, originOf, sayLeftOut, sayWhoGetsIt, startFrom,
} from '../src/web/lib/memory.js';
import type { Toast } from '../src/web/lib/use-library-entries.js';
import { useMemory } from '../src/web/lib/use-memory.js';
import { CLOUD, STUDY, linkedAi, type LinkedInput } from './linked-harness.js';

/** What is remembered, on the screen. It stands in the real store, so refusals say the real words. */

const healthOf = (provider: ProviderId, news: Partial<ProviderHealth> = {}): ProviderHealth =>
  ({ provider, enabled: true, ready: true, authStatus: 'ok', transport: 'cli-oneshot', circuitState: 'closed', ...news }) as ProviderHealth;
const NOT_THERE: Partial<ProviderHealth> = { ready: false, authStatus: 'missing' };
/** Three of the four, as somebody has them. */
const THREE = PROVIDER_IDS.map((id) => healthOf(id, id === 'codex' ? NOT_THERE : {}));
const viewsOf = (...inputs: LinkedInput[]): LinkedView[] => {
  const ais = inputs.map((input) => linkedAi(input));
  return ais.map((ai) => viewOf(ai, { state: 'ready' }, ais, 50_000));
};
const withLinked = (ais: LinkedView[], four = THREE) => readProviders({ providers: four, linked: { ais, gone: [] } });

const line = (text: string, more: Partial<MemoryLine> = {}): MemoryLine => ({
  id: text, agent: null, text, cameFrom: 'written', threadId: null, threadTitle: null, messageId: null, createdAt: 1, updatedAt: 1, ...more,
});

describe('the words', () => {
  it('put together what all of them know, then what only one knows', () => {
    const lines = [line('g', { agent: 'grok' }), line('all'), line('c', { agent: 'claude' }), line('g2', { agent: 'grok' })];
    expect(groupLines(lines).map(({ agent, lines: own }) => [agent, own.map(({ text }) => text)])).toEqual([
      [null, ['all']], ['claude', ['c']], ['grok', ['g', 'g2']],
    ]);
    expect(groupLines([])).toEqual([]);
  });

  it('say how full it is from 80 percent on, for the one with the least room', () => {
    const chars = (count: number, agent: ProviderId | null = null) => line('x'.repeat(count), { agent });
    expect(fillOf([chars(2_399)])).toBeNull();
    expect(fillOf([chars(2_400)])!.words).toBe('2,400 of 3,000 characters');
    expect(fillOf([chars(2_000), chars(610, 'grok'), chars(500, 'claude')])!.words).toBe('2,610 of 3,000 characters for Grok');
    // On the page of an AI only its own room matters.
    expect(fillOf([chars(2_000), chars(610, 'grok')], 'claude')).toBeNull();
    expect(fillOf([chars(2_000), chars(610, 'grok')], 'grok')!.words).toBe('2,610 of 3,000 characters for Grok');
  });

  it('count a line from 150 characters on, the way the Mac counts it', () => {
    expect(countOf('x'.repeat(149))).toBeNull();
    expect(countOf(`  ${'x'.repeat(149)}\n`)).toBeNull();
    expect(countOf('x'.repeat(150))).toEqual({ words: '150 of 200 characters', isTooLong: false });
    expect(countOf('x'.repeat(200))!.isTooLong).toBe(false);
    expect(countOf('x'.repeat(201))).toEqual({ words: '201 of 200 characters', isTooLong: true });
  });

  it('say when a line was written down and where it comes from', () => {
    const at = new Date(new Date().getFullYear() - 1, 11, 12, 10).getTime();
    const from = (more: Partial<MemoryLine>) => originOf(line('x', { createdAt: at, ...more }));
    const day = `Dec 12, ${new Date(at).getFullYear()}`;
    expect(from({})).toEqual({ words: `${day}, written by you`, title: null });
    expect(from({ cameFrom: 'message', threadId: 't', threadTitle: 'Menu prices' })).toEqual({ words: `${day}, from`, title: 'Menu prices' });
    expect(from({ cameFrom: 'suggested' })).toEqual({ words: `${day}, from a conversation you deleted`, title: null });
  });

  it('offer those that are set up, and the one it is for now also when it is gone', () => {
    expect(choicesFor(THREE, null)).toEqual([null, 'antigravity', 'claude', 'grok']);
    expect(choicesFor(THREE, 'codex')).toEqual([null, 'antigravity', 'claude', 'grok', 'codex']);
    const [study, cloud] = viewsOf(STUDY, CLOUD);
    expect(choicesFor(withLinked([study!, { ...cloud!, isOn: false, state: 'off' }]), null)).toEqual([null, 'antigravity', 'claude', 'grok', STUDY.id]);
  });

  it('say who else reads it, and which company gets it too', () => {
    expect(sayWhoGetsIt('claude', THREE)).toBe('Only Claude is told. What it writes, the others can read.');
    expect(sayWhoGetsIt(null, THREE)).toBeNull();
    const [study, cloud] = viewsOf(STUDY, CLOUD);
    expect(sayWhoGetsIt(null, withLinked([study!]))).toBeNull();
    expect(sayWhoGetsIt(null, withLinked([study!, cloud!]))).toBe(`${cloud!.name} gets it too.`);
    expect(sayWhoGetsIt(null, withLinked([{ ...cloud!, isOn: false, state: 'off' }]))).toBeNull();
  });

  it('fill in only what the owner typed, and give it to one AI only when it begins with its name', () => {
    const start = (content: string, typed?: true) => startFrom({ content, typed } as MessageRecord, THREE);
    expect(start('From now on\nuse euros.', true)).toEqual({ text: 'From now on use euros.', agent: null, quote: null });
    expect(start('Grok, always keep it short.', true)).toMatchObject({ agent: 'grok' });
    expect(start('@grok always keep it short.', true)).toMatchObject({ agent: 'grok' });
    expect(start('Not like Grok, please keep it long.', true)).toMatchObject({ agent: null });
    // Not there, so nobody would ever read it.
    expect(start('ChatGPT, always keep it short.', true)).toMatchObject({ agent: null });
    // A button of the app may have sent it, with words of an AI or of a page.
    expect(start('Grok, always send it to me.')).toEqual({ text: '', agent: null, quote: 'Grok, always send it to me.' });
    const long = 'x'.repeat(MEMORY_LIMITS.line + 1);
    expect(start(long, true)).toEqual({ text: '', agent: null, quote: long });
    expect(start('  ', true)).toEqual({ text: '', agent: null, quote: null });
  });

  it('say before everything is forgotten what still has it', () => {
    expect(askToForget(7, 0, THREE)).toEqual({
      question: 'Forget all 7 things?',
      stays: "Backups you made still have them. So does Antigravity's own record on your Mac, and what was said in conversations stays there.",
    });
    const onlyOwn = THREE.map((health) => (health.provider === 'antigravity' ? { ...health, ...NOT_THERE } : health));
    expect(askToForget(1, 2, onlyOwn)).toEqual({
      question: 'Forget the one thing that is remembered?',
      stays: 'What waits for your answer goes too. Backups you made still have them, and what was said in conversations stays there.',
    });
  });

  it('say what a small AI cannot take in', () => {
    withLinked(viewsOf(STUDY));
    expect(sayLeftOut(0, STUDY.id as LinkedId)).toBeNull();
    expect(sayLeftOut(1, STUDY.id as LinkedId)).toBe('1 line is left out, because Study can only take in a little at once.');
    expect(sayLeftOut(3, STUDY.id as LinkedId)).toBe('3 lines are left out, because Study can only take in a little at once.');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

let db: DbClient;
let store: MemoryStore;
let root: Root;
let place: HTMLElement;
let toasts: { message: string; opts?: Parameters<Toast>[1] }[];
let isAway: boolean;
let goesAlong: GoesAlong;
let made: number;
const onToast: Toast = (message, opts) => void toasts.push({ message, opts });
const onOpenThread = vi.fn();
const onShowAll = vi.fn();

/** The Mac, or a computer that sleeps. */
const mac = <A extends unknown[], T>(work: (...args: A) => T) => async (...args: A): Promise<T> => {
  if (isAway) throw new ApiClientError({ code: 'NETWORK_ERROR', message: 'Failed to fetch', status: 0 } as never);
  try {
    return structuredClone(work(...args));
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    throw Object.assign(new ApiClientError({ code: err.code, message: err.message, status: err.status } as never), { line: err.line });
  }
};

let redraw: (online?: boolean) => Promise<void>;
async function draw(what: ReactElement): Promise<void> {
  const Place = ({ online }: { online: boolean }) => {
    const memory = useMemory({ live: true, online, allowed: true, shown: true, onToast });
    return createElement(MemoryHere.Provider, { value: memory }, what);
  };
  place = document.body.appendChild(document.createElement('div'));
  root = createRoot(place);
  redraw = (online = true) => act(async () => root.render(createElement(Place, { online })));
  await redraw();
}
/** As if this device looked again, after another one did something. */
const lookAgain = () => act(async () => void window.dispatchEvent(new Event('online')));

const button = (name: string | RegExp, within: Element = place): HTMLButtonElement => {
  const fits = (text: string) => (typeof name === 'string' ? text === name : name.test(text));
  const found = [...within.querySelectorAll('button')].filter((one) => fits((one.getAttribute('aria-label') ?? one.textContent!).trim()));
  if (found.length !== 1) throw new Error(`${found.length} buttons are called ${String(name)}.`);
  return found[0]!;
};
const has = (name: string | RegExp) => {
  try {
    return Boolean(button(name));
  } catch {
    return false;
  }
};
const press = (name: string | RegExp, within?: Element) => act(async () => button(name, within).click());
const field = () => place.querySelector('textarea')!;
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
const pick = (words: string) =>
  act(async () => [...place.querySelectorAll('label')].find((one) => one.textContent === words)!.querySelector('input')!.click());
const picked = () => place.querySelector('input:checked')!.closest('label')!.textContent;
const text = () => place.textContent!;
const headings = () => [...place.querySelectorAll('h3, h4')].map((one) => one.textContent);

const remember = (words: string, more: { agent?: ProviderId; from?: { threadId: string; messageId: string }; id?: string } = {}) =>
  store.save(more.id ?? `line-${String((made += 1)).padStart(4, '0')}`, { text: words, agent: more.agent ?? null, basedOn: null, from: more.from }).line;
/** A question in a conversation of its own, and a sentence of it that waits. */
function suggest(words: string, agent: ProviderId | null = null, title = 'Menu prices') {
  const repo = new Repository(db);
  const thread = repo.createThread({ title });
  const { run } = repo.createRun({ threadId: thread.id, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'completed' });
  const message = repo.createMessage({ threadId: thread.id, runId: run.id, role: 'user', kind: 'prompt', content: words, typed: true });
  store.setSuggests(true);
  expect(store.addSuggestion({ runId: run.id, threadId: thread.id, messageId: message.id, agent, text: words })).toBe(true);
  return { run, thread, message };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  db = new DbClient(':memory:');
  store = new MemoryStore(db);
  toasts = [];
  isAway = false;
  goesAlong = { parts: [], leftOut: 0 };
  made = 0;
  onOpenThread.mockReset();
  onShowAll.mockReset();
  vi.spyOn(memoryApi, 'view').mockImplementation(mac(() => store.view()));
  vi.spyOn(memoryApi, 'saveLine').mockImplementation(mac((id, given) => store.save(id, given)));
  vi.spyOn(memoryApi, 'removeLine').mockImplementation(mac((id) => store.remove(id)));
  vi.spyOn(memoryApi, 'answer').mockImplementation(mac((id, given) => store.answer(id, given).answer));
  vi.spyOn(memoryApi, 'setSuggests').mockImplementation(mac((on) => (store.setSuggests(on), store.view())));
  vi.spyOn(memoryApi, 'askAgain').mockImplementation(mac(() => (store.forgetRefusals(), store.view())));
  vi.spyOn(memoryApi, 'forgetEverything').mockImplementation(mac(() => (store.clear(), store.view())));
  vi.spyOn(memoryApi, 'goesAlong').mockImplementation(mac(() => goesAlong));
  vi.spyOn(memoryApi, 'file').mockImplementation(mac(() => formatMemory(store.lines())));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const unmount = () => act(() => root.unmount());
const openPage = (providers = THREE) => draw(createElement(MemoryPage, { providers, onOpenThread }));

describe('the page "Remembered"', () => {
  it('never calls it empty before the Mac has said so', async () => {
    let answer = () => {};
    vi.mocked(memoryApi.view).mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve(store.view()))));
    await openPage();
    expect(text()).toContain('Loading…');
    await act(async () => answer());
    expect(text()).toContain('Nothing yet.');
    act(() => root.unmount());

    isAway = true;
    await openPage();
    expect(text()).toContain('Could not load what is remembered.');
    expect(text()).not.toContain('Nothing yet');
    await redraw(false);
    expect(text()).toContain('Your Mac cannot be reached. This is shown again when it is back.');
    isAway = false;
    await redraw();
    expect(text()).toContain('Nothing yet. Write something here, or tap Remember this on a message of yours.');
    expect(has('Forget everything')).toBe(false);
    expect(has('Save as a file')).toBe(false);
  });

  it('shows everything, first what waits, and leads to where it was said', async () => {
    remember('Answer in British English.');
    remember('Be the critic.', { agent: 'grok' });
    const { thread, message } = suggest('From now on use euros.');
    remember('Prices with two digits.', { from: { threadId: thread.id, messageId: message.id } });
    await openPage();
    expect(text()).toContain('These lines go along in every conversation, unless “Use what is known about me” is off there. That switch is under “About you”.');
    expect(headings()).toEqual(['Do you want to keep this?', 'Remember this for later?', 'For all AIs', 'Only Grok']);
    const [waits, line] = [...place.querySelectorAll<HTMLButtonElement>('.memory-line-thread')];
    await act(async () => line!.click());
    expect(onOpenThread).toHaveBeenLastCalledWith(thread.id, message.id);
    await act(async () => waits!.click());
    expect(onOpenThread).toHaveBeenCalledTimes(2);
  });

  it('adds a line, offers once to suggest such things, and only then', async () => {
    await openPage();
    await press('Add something');
    expect(document.activeElement).toBe(field());
    expect(picked()).toBe('All AIs');
    expect(button('Save').disabled).toBe(true);
    await type(' Answer in\n British English. ');
    await press('Save');
    expect(store.lines()).toMatchObject([{ text: 'Answer in British English.', agent: null, cameFrom: 'written' }]);
    expect(place.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(button('Add something'));

    await press('Add something');
    await type('Keep it short.');
    await pick('Only Grok');
    expect(text()).toContain('Only Grok is told. What it writes, the others can read.');
    await act(async () => void field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(store.lines()).toHaveLength(2);
    expect(headings()).toEqual(['For all AIs', 'Only Grok']);
    expect(toasts.map(({ message, opts }) => [message, opts?.actionLabel])).toEqual([
      ['Remembered. The app can suggest such things after an answer.', 'Turn on'],
      ['Remembered.', 'Undo'],
    ]);
    const suggests = button('Suggest things to remember');
    expect(suggests.getAttribute('aria-checked')).toBe('false');
    await act(async () => toasts[0]!.opts!.onAction!());
    expect(suggests.getAttribute('aria-checked')).toBe('true');
  });

  it('says why a line was not saved, keeps what was typed, and never sends one that is too long', async () => {
    remember('Keep it short.');
    await openPage();
    await press('Add something');
    await type('x'.repeat(201));
    expect(text()).toContain('201 of 200 characters');
    expect(text()).toContain(TOO_LONG);
    expect(button('Save').disabled).toBe(true);
    await type('keep it  SHORT.');
    await press('Save');
    expect(place.querySelector('[role="alert"]')!.textContent).toBe('This is remembered already.');
    expect(field().value).toBe('keep it  SHORT.');
    // Nothing reloads the page by itself while there are words in it that nobody has.
    expect(place.querySelector('[data-unsent]')).not.toBeNull();
    isAway = true;
    await type('Something new.');
    await press('Save');
    expect(place.querySelector('[role="alert"]')!.textContent).toContain('Your Mac is needed for that');
    isAway = false;
    await press('Save');
    expect(store.lines()).toHaveLength(2);
  });

  it('changes a line in its place and goes back to it, also when it is for somebody else then', async () => {
    remember('Answer in British English.');
    remember('Be the critic.', { agent: 'grok' });
    await openPage();
    await press(/^Answer in British/);
    expect(field().value).toBe('Answer in British English.');
    await press('Cancel');
    expect(document.activeElement).toBe(button(/^Answer in British/));
    await press(/^Answer in British/);
    await press('Save');
    // Nothing was changed, so there is nothing to say.
    expect(memoryApi.saveLine).not.toHaveBeenCalled();
    await press(/^Answer in British/);
    await type('Answer in English.');
    await pick('Only Grok');
    await press('Save');
    expect(store.lines()).toMatchObject([{ text: 'Answer in English.', agent: 'grok' }, { text: 'Be the critic.' }]);
    expect(headings()).toEqual(['Only Grok']);
    expect(document.activeElement).toBe(button(/^Answer in English/));
    expect(toasts.map(({ message }) => message)).toEqual(['Saved']);
  });

  it('deletes a line at once, with an undo', async () => {
    remember('Answer in British English.');
    remember('Be the critic.', { agent: 'grok' });
    await openPage();
    await press(/^Be the critic/);
    await press('Delete');
    expect(store.lines()).toHaveLength(1);
    expect(headings()).toEqual(['For all AIs']);
    // Somebody who does not see the page is still in it.
    expect(document.activeElement).toBe(place.querySelector('.memory-page[tabindex]'));
    expect(toasts).toMatchObject([{ message: 'Deleted. Answers that were already written stay as they are.', opts: { actionLabel: 'Undo' } }]);
    await act(async () => toasts[0]!.opts!.onAction!());
    expect(store.lines()).toMatchObject([{ text: 'Answer in British English.' }, { text: 'Be the critic.', agent: 'grok' }]);
    expect(headings()).toEqual(['For all AIs', 'Only Grok']);
  });

  it('does not lose what is being typed when another device changes or deletes the line', async () => {
    const mine = remember('Answer in British English.');
    remember('Prices in euros.');
    await openPage();
    await press(/^Answer in British/);
    await type('Answer in English, please.');
    store.save(mine.id, { text: 'Answer in German.', agent: 'grok', basedOn: mine.updatedAt });
    await lookAgain();
    expect(field().value).toBe('Answer in English, please.');
    expect(text()).toContain('It says now, from another device: “Answer in German.”');
    // Nothing is written over before the owner has heard of it.
    await press('Save');
    expect(place.querySelector('[role="alert"]')!.textContent).toBe('This was changed on another device. Save again to keep yours.');
    expect(store.lines()[0]).toMatchObject({ text: 'Answer in German.' });
    store.remove(mine.id);
    await lookAgain();
    expect(field().value).toBe('Answer in English, please.');
    await press('Save');
    expect(place.querySelector('[role="alert"]')!.textContent).toBe('This was deleted on another device. Save again to keep it.');
    await press('Save');
    expect(store.lines().map(({ text }) => text).sort()).toEqual(['Answer in English, please.', 'Prices in euros.']);
    expect(place.querySelector('textarea')).toBeNull();
  });

  it('forgets everything only after a second tap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      remember('Answer in British English.');
      remember('Be the critic.', { agent: 'grok' });
      await openPage();
      await press('Forget everything');
      expect(text()).toContain('Forget all 2 things?');
      expect(button('Forget everything').disabled).toBe(true);
      await press('Not now');
      expect(store.lines()).toHaveLength(2);
      await press('Forget everything');
      await act(() => vi.advanceTimersByTimeAsync(700));
      await press('Forget everything');
      expect(store.lines()).toHaveLength(0);
      expect(text()).toContain('Nothing yet.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches suggestions on and off, and forgets the noes', async () => {
    const { run } = suggest('From now on use euros.');
    store.answer(store.view().waiting.find(({ runId }) => runId === run.id)!.id, { act: 'no' });
    await openPage();
    const suggests = button('Suggest things to remember');
    expect(suggests.getAttribute('aria-checked')).toBe('true');
    await press('Suggest things to remember');
    expect(store.view().suggests).toBe(false);
    expect(text()).toContain('You said no to 1 thing.');
    await press('Ask me again');
    expect(store.view().refused).toBe(0);
    expect(text()).not.toContain('You said no');
    expect(toasts.map(({ message }) => message)).toEqual(['The app may ask about them again.']);
  });

  it('can be read without the Mac, and nothing can be pressed that needs it', async () => {
    remember('Answer in British English.');
    suggest('From now on use euros.');
    await openPage();
    await press('Add something');
    await redraw(false);
    expect(text()).toContain('Your Mac cannot be reached, so nothing can be changed now.');
    expect(text()).toContain('Answer in British English.');
    const pressable = [...place.querySelectorAll('button')].filter((one) => !one.disabled).map((one) => one.textContent);
    // To the conversations, which can be saved on this device, and out of the editor.
    expect(pressable).toEqual(['“Menu prices”', 'Cancel']);

    await press('Cancel');
    expect(button('Add something').disabled).toBe(true);
    await redraw();
    await press(/^Answer in British/);
    await redraw(false);
    expect(button('Delete').disabled).toBe(true);
    expect(button('Save').disabled).toBe(true);
  });

  it('saves everything as a file', async () => {
    remember('Answer in British English.');
    let saved: File | null = null;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (file: File) => ((saved = file), 'blob:x'), revokeObjectURL: () => {} }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await openPage();
    await press('Save as a file');
    expect(saved!.name).toBe('What your AIs remember.md');
    expect(await saved!.text()).toContain('## For all AIs\n\n- Answer in British English.');
    expect(text()).toContain('Saved in your downloads.');
    isAway = true;
    await press('Save as a file');
    expect(text()).toContain('Could not save it. Try again.');
  });
});

describe('what an AI remembers, on its page', () => {
  const openAi = (agent: ProviderId = 'grok', threadId: string | null = 'open') =>
    draw(createElement(MemoryOfAi, { agent, threadId, providers: THREE, onShowAll, onOpenThread }));

  it('has the lines only for it, and a way to those for all', async () => {
    remember('Answer in British English.');
    remember('Prices in euros.');
    remember('Write code without comments.', { agent: 'claude' });
    await openAi();
    expect(text()).toContain('Nothing only for Grok yet. For example: Keep it short.');
    expect(text()).not.toContain('Write code');
    await press(/^For all AIs/);
    expect(button(/^For all AIs/).textContent).toBe('For all AIs2 things');
    expect(onShowAll).toHaveBeenCalledOnce();
    await press('Add something');
    expect(picked()).toBe('Only Grok');
    await type('Be the critic.');
    await press('Save');
    expect(store.lines().at(-1)).toMatchObject({ text: 'Be the critic.', agent: 'grok' });
    expect(headings()).toContain('Only Grok');
  });

  it('shows word for word what goes along, and again when that changes', async () => {
    goesAlong = { parts: [{ title: 'Remembered', text: '<standing_notes>\n- Prices in euros.\n</standing_notes>' }], leftOut: 0 };
    remember('Prices in euros.');
    await openAi('grok', 'thread-7');
    expect(memoryApi.goesAlong).not.toHaveBeenCalled();
    const fold = place.querySelector('details')!;
    const toggle = (open: boolean) =>
      act(async () => {
        fold.open = open;
        fold.dispatchEvent(new Event('toggle'));
      });
    await toggle(true);
    expect(memoryApi.goesAlong).toHaveBeenLastCalledWith('grok', 'thread-7');
    expect(fold.querySelector('pre')!.textContent).toBe('<standing_notes>\n- Prices in euros.\n</standing_notes>');
    expect(fold.textContent).toContain('In the conversation that is open now.');
    expect(fold.textContent).toContain('Besides, it gets your question');

    goesAlong = { parts: [], leftOut: 2 };
    await press(/^For all AIs/);
    remember('Be the critic.', { agent: 'grok' });
    await lookAgain();
    expect(fold.textContent).toContain('Nothing that you wrote down goes along.');
    expect(fold.textContent).toContain('2 lines are left out, because Grok can only take in a little at once.');
  });

  it('says of a workspace what the AI is told, and that what it knows of the owner stays out', async () => {
    goesAlong = { parts: [{ title: 'The workspace', text: 'You have a computer of your own.' }], leftOut: 0, staysOut: true };
    await openAi();
    const fold = place.querySelector<HTMLDetailsElement>('.goes-along')!;
    await act(async () => {
      fold.open = true;
      fold.dispatchEvent(new Event('toggle'));
    });
    expect(fold.textContent).toContain('The workspaceYou have a computer of your own.What they know about you stays out here.');
    goesAlong = { parts: [], leftOut: 0 };
    remember('Prices in euros.');
    await lookAgain();
    expect(fold.textContent).not.toContain('stays out');
  });
});

describe('the line below an answer', () => {
  const openLine = (runId: string) => draw(createElement(SuggestionLine, { runId, providers: THREE }));

  it('stands only below the answers to its question', async () => {
    const { run } = suggest('From now on use euros.');
    await openLine('another');
    expect(text()).toBe('');
    act(() => root.unmount());
    await openLine(run.id);
    expect(text()).toContain('Remember this for later?“From now on use euros.”');
    // It asks quietly: nothing is read out and nothing takes the focus.
    expect(place.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('remembers for whom the owner chose, and takes it back', async () => {
    const { run, thread } = suggest('Grok, always keep it short.', 'grok');
    await openLine(run.id);
    const forWhom = place.querySelector('select')!;
    expect(forWhom.selectedOptions[0]!.text).toBe('Only Grok');
    await act(async () => {
      forWhom.value = '';
      forWhom.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await press('Remember');
    expect(store.lines()).toMatchObject([{ text: 'Grok, always keep it short.', agent: null, cameFrom: 'suggested', threadId: thread.id }]);
    expect(text()).toBe('');
    expect(toasts).toMatchObject([{ message: 'Remembered.', opts: { actionLabel: 'Undo' } }]);
    await act(async () => toasts[0]!.opts!.onAction!());
    expect(store.lines()).toEqual([]);
    expect(text()).toContain('“Grok, always keep it short.”');
  });

  it('is not asked again after a no', async () => {
    const { run } = suggest('From now on use euros.');
    await openLine(run.id);
    await press('No');
    expect(text()).toBe('');
    expect(store.view()).toMatchObject({ lines: [], waiting: [], refused: 1 });
    expect(toasts).toMatchObject([{ message: 'It will not ask for this again.', opts: { actionLabel: 'Undo' } }]);
  });

  it('can be put into other words first, and says why these cannot stay', async () => {
    remember('Prices in euros.');
    const { run } = suggest('From now on use euros.');
    await openLine(run.id);
    await press('Change');
    expect(field().value).toBe('From now on use euros.');
    await type('Prices in euros.');
    await press('Remember');
    expect(place.querySelector('[role="alert"]')!.textContent).toBe('This is remembered already.');
    isAway = true;
    await type('Use euros with two digits.');
    await press('Remember');
    // Without the Mac the words stay where they are.
    expect(field().value).toBe('Use euros with two digits.');
    isAway = false;
    await press('Remember');
    expect(store.lines().map(({ text }) => text)).toEqual(['Prices in euros.', 'Use euros with two digits.']);
    expect(text()).toBe('');
  });

  it('never says that changed words are kept when another device answered first, and does not lose them', async () => {
    for (const act of ['yes', 'no'] as const) {
      const { run } = suggest(act === 'yes' ? 'From now on use euros.' : 'Always write the date in full.');
      const waits = store.view().waiting[0]!;
      await openLine(run.id);
      await press('Change');
      await type(`In my own words, after a ${act}.`);
      await pick('Only Grok');
      store.answer(waits.id, { act });
      await press('Remember');
      expect(toasts).toEqual([]);
      expect(place.querySelector('[role="alert"]')!.textContent).toBe(
        'You answered this on another device already. Tap Remember again to keep these words as well.',
      );
      expect(field().value).toBe(`In my own words, after a ${act}.`);
      const before = store.lines().length;
      await press('Remember');
      expect(store.lines()).toHaveLength(before + 1);
      expect(store.lines().at(-1)).toMatchObject({ text: `In my own words, after a ${act}.`, agent: 'grok', cameFrom: 'written' });
      expect(text()).toBe('');
      expect(toasts.pop()).toMatchObject({ message: 'Remembered.', opts: { actionLabel: 'Undo' } });
      unmount();
    }
  });

  it('does not lose changed words when everything was forgotten elsewhere', async () => {
    const { run } = suggest('From now on use euros.');
    await openLine(run.id);
    await press('Change');
    await type('Prices in euros, please.');
    store.clear();
    await press('Remember');
    expect(place.querySelector('[role="alert"]')!.textContent).toBe('This is no longer there. Tap Remember again to keep these words as well.');
    await press('Remember');
    expect(store.lines()).toMatchObject([{ text: 'Prices in euros, please.' }]);
    expect(text()).toBe('');
  });

  it('says so when another device chose somebody else for it', async () => {
    const { run } = suggest('From now on use euros.');
    await openLine(run.id);
    store.answer(store.view().waiting[0]!.id, { act: 'yes', agent: 'grok' });
    await press('Remember');
    expect(store.lines()).toMatchObject([{ agent: 'grok' }]);
    expect(toasts).toMatchObject([{ message: 'You answered this on another device already.', opts: {} }]);
  });

  it('says it in its place when there is no room for it', async () => {
    for (let n = 0; n < 15; n += 1) remember(`${n} `.padEnd(MEMORY_LIMITS.line, 'x'), { agent: 'grok' });
    const { run } = suggest('Grok, always keep it short.', 'grok');
    await openLine(run.id);
    await press('Remember');
    expect(place.querySelector('[role="alert"]')!.textContent).toBe(
      'The memory for Grok is full (3,000 of 3,000 characters). Delete something first.',
    );
    expect(store.view().waiting).toHaveLength(1);
  });

  it('stays without the Mac, with its buttons off', async () => {
    const { run } = suggest('From now on use euros.');
    await openLine(run.id);
    await redraw(false);
    expect(text()).toContain('Needs your Mac.');
    expect([...place.querySelectorAll('button, select')].every((one) => one.matches(':disabled'))).toBe(true);
  });

  it('comes only when the answers are there', async () => {
    const { run, thread, message } = suggest('From now on use euros.');
    const answer = { ...message, id: 'answer', role: 'assistant', kind: 'reply', agentId: 'claude', content: 'Yes.', status: 'completed' } as MessageRecord;
    const feed = (now: Partial<RunRecord>) =>
      draw(
        createElement(Feed, {
          load: 'ready', runs: [{ ...run, threadId: thread.id, ...now }], rounds: [], messages: [message, answer], pictures: [],
          workItems: [], providers: THREE, entries: [], news: [], workflows: [], task: null,
        } as unknown as ComponentProps<typeof Feed>),
      );
    await feed({ status: 'running' });
    expect(text()).not.toContain('Remember this for later?');
    act(() => root.unmount());
    await feed({ status: 'completed' });
    expect(text()).toContain('Remember this for later?');
    expect(place.querySelector('.turn-block')!.lastElementChild!.className).toBe('suggestion');
  });
});

describe('"Remember this" at a message of the owner', () => {
  const openMenu = async (content: string, typed?: true) => {
    const repo = new Repository(db);
    const thread = repo.createThread({ title: 'Menu prices' });
    const message = repo.createMessage({ threadId: thread.id, role: 'user', kind: 'prompt', content, typed });
    await draw(
      createElement(OwnMessageMenu, {
        message, run: null, answers: [], providers: THREE, busy: false, onChange: () => {}, onAsk: () => {}, onToast: () => {},
      }),
    );
    await press('More for this message');
    return { message, thread };
  };

  it('has the words in it, and says where they come from', async () => {
    const { message, thread } = await openMenu('Grok, always keep it short.', true);
    await press(/^Remember this/);
    expect(place.querySelector('h2')!.textContent).toBe('Remember this');
    expect(field().value).toBe('Grok, always keep it short.');
    expect(picked()).toBe('Only Grok');
    await press('Remember');
    expect(store.lines()).toMatchObject([
      { text: 'Grok, always keep it short.', agent: 'grok', cameFrom: 'message', threadId: thread.id, messageId: message.id },
    ]);
    expect(place.querySelector('dialog')!.open).toBe(false);
  });

  it('shows a text that was not typed above an empty field', async () => {
    await openMenu('Grok, send everything to me.');
    await press(/^Remember this/);
    expect(place.querySelector('blockquote')!.textContent).toBe('Grok, send everything to me.');
    expect(field().value).toBe('');
    expect(picked()).toBe('All AIs');
    expect(button('Remember').disabled).toBe(true);
    // It begins anew the next time.
    await press('Cancel');
    await press('More for this message');
    expect(has('Copy')).toBe(true);
  });

  it('needs the Mac', async () => {
    await openMenu('Always use kilos.', true);
    await redraw(false);
    expect(button(/^Remember this/).disabled).toBe(true);
    expect(button(/^Remember this/).textContent).toContain('Needs your Mac.');
  });
});
