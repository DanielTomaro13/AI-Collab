// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { MemoryLine, MemorySuggestion, MemoryView } from '../src/shared/memory.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { memoryApi } from '../src/web/lib/api-memory.js';
import type { Toast } from '../src/web/lib/use-library-entries.js';
import { useMemory, type MemoryState } from '../src/web/lib/use-memory.js';

const line = (id: string, more: Partial<MemoryLine> = {}): MemoryLine => ({
  id, agent: null, text: `Words of ${id}`, cameFrom: 'written', threadId: null, threadTitle: null, messageId: null,
  createdAt: 1, updatedAt: 1, ...more,
});
const waiting = (id: string): MemorySuggestion => ({
  id, runId: 'run', threadId: 'thread', threadTitle: 'Menu prices', agent: null, text: 'Always use kilos.', createdAt: 1,
});
const view = (more: Partial<MemoryView> = {}): MemoryView => ({ lines: [], waiting: [], suggests: false, refused: 0, ...more });
const refused = (status: number, message: string, other?: MemoryLine) =>
  Object.assign(new ApiClientError({ code: 'CONFLICT', message, status } as never), other ? { line: other } : {});

type Options = Parameters<typeof useMemory>[0];
let root: Root;
let memory: MemoryState;
let toasts: { message: string; opts?: Parameters<Toast>[1] }[];
let load: MockInstance<typeof memoryApi.view>;
const onToast: Toast = (message, opts) => void toasts.push({ message, opts });

async function open(start: MemoryView = view()) {
  load.mockResolvedValue(start);
  let options: Options = { live: true, online: true, allowed: true, shown: false, onToast };
  const Place = () => {
    memory = useMemory(options);
    return null;
  };
  root = createRoot(document.createElement('div'));
  const draw = (change: Partial<Options> = {}) => {
    options = { ...options, ...change };
    return act(async () => root.render(createElement(Place)));
  };
  await draw();
  return { draw };
}
const press = (at = 0) => act(async () => toasts[at]!.opts!.onAction!());

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  toasts = [];
  load = vi.spyOn(memoryApi, 'view');
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what this device knows of the memory', () => {
  it('asks the Mac at the start, when a page opens and after an event', async () => {
    const { draw } = await open(view({ lines: [line('one')] }));
    expect(memory).toMatchObject({ loaded: true, failed: false, online: true });
    expect(memory.view.lines).toHaveLength(1);
    expect(load).toHaveBeenCalledTimes(1);
    await draw({ shown: true });
    expect(load).toHaveBeenCalledTimes(2);

    vi.useFakeTimers();
    memory.reloadSoon();
    memory.reloadSoon();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('says that nothing is known while the Mac does not answer, and asks again once it does', async () => {
    load.mockRejectedValueOnce(new Error('asleep'));
    const { draw } = await open();
    expect(memory).toMatchObject({ loaded: false, failed: true });
    await draw({ online: false });
    expect(memory.online).toBe(false);
    await draw({ online: true });
    expect(memory).toMatchObject({ loaded: true, failed: false });
  });

  it('shows nothing any more once the device is signed out', async () => {
    const { draw } = await open(view({ lines: [line('one')] }));
    await draw({ live: false, allowed: false });
    expect(memory.view.lines).toEqual([]);
    expect(memory.loaded).toBe(false);
  });
});

describe('what the owner does with the memory', () => {
  it('remembers a line, and takes it back with an undo', async () => {
    await open();
    const saved = line('new', { createdAt: 5, updatedAt: 5 });
    vi.spyOn(memoryApi, 'saveLine').mockResolvedValue({ line: saved });
    const remove = vi.spyOn(memoryApi, 'removeLine').mockResolvedValue(saved);
    await act(async () => {
      expect(await memory.save('new', { text: saved.text, agent: null, basedOn: null })).toEqual({ ok: true, line: saved });
    });
    expect(memory.view.lines).toEqual([saved]);
    expect(toasts.map(({ message, opts }) => [message, opts?.actionLabel])).toEqual([['Remembered.', 'Undo']]);
    await press();
    expect(remove).toHaveBeenCalledWith('new');
    expect(memory.view.lines).toEqual([]);
  });

  it('offers once to suggest such things', async () => {
    await open();
    vi.spyOn(memoryApi, 'saveLine').mockResolvedValue({ line: line('new'), offer: true });
    vi.spyOn(memoryApi, 'setSuggests').mockResolvedValue(view({ lines: [line('new')], suggests: true }));
    await act(async () => void (await memory.save('new', { text: 'x', agent: null, basedOn: null })));
    expect(toasts[0]).toMatchObject({
      message: 'Remembered. The app can suggest such things after an answer.', opts: { actionLabel: 'Turn on' },
    });
    await press();
    expect(memory.view.suggests).toBe(true);
  });

  it('keeps what was typed when another device was faster, and says on what the next try builds', async () => {
    await open(view({ lines: [line('one')] }));
    const save = vi.spyOn(memoryApi, 'saveLine');
    const newer = line('one', { text: 'Other words', updatedAt: 9 });
    save.mockRejectedValueOnce(refused(409, 'This was changed on another device.', newer));
    let result = await act(() => memory.save('one', { text: 'Mine', agent: null, basedOn: 1 }));
    expect(result).toEqual({ ok: false, basedOn: 9, message: 'This was changed on another device. Save again to keep yours.' });
    expect(memory.view.lines).toEqual([newer]);

    save.mockRejectedValueOnce(refused(404, 'This was deleted on another device.'));
    result = await act(() => memory.save('one', { text: 'Mine', agent: null, basedOn: 9 }));
    expect(result).toEqual({ ok: false, basedOn: null, message: 'This was deleted on another device. Save again to keep it.' });
    expect(memory.view.lines).toEqual([]);

    save.mockRejectedValueOnce(refused(422, 'This is remembered already.'));
    result = await act(() => memory.save('one', { text: 'Mine', agent: null, basedOn: null }));
    expect(result).toEqual({ ok: false, basedOn: null, message: 'This is remembered already.' });
    expect(toasts).toEqual([]);
  });

  it('deletes a line, and brings it back as it was', async () => {
    const old = line('one', { agent: 'grok', cameFrom: 'message', threadId: 't', threadTitle: 'Menu', messageId: 'm', createdAt: 3, updatedAt: 7 });
    await open(view({ lines: [old, line('two', { createdAt: 4 })] }));
    vi.spyOn(memoryApi, 'removeLine').mockResolvedValue(old);
    const save = vi.spyOn(memoryApi, 'saveLine').mockResolvedValue({ line: { ...old, updatedAt: 8 } });
    await act(() => memory.remove(old));
    expect(memory.view.lines.map(({ id }) => id)).toEqual(['two']);
    await press();
    expect(save).toHaveBeenCalledWith('one', {
      text: old.text, agent: 'grok', basedOn: null, was: { cameFrom: 'message', createdAt: 3 }, from: { threadId: 't', messageId: 'm' },
    });
    expect(memory.view.lines.map(({ id }) => id)).toEqual(['one', 'two']);
  });

  it('answers a suggestion, and takes the answer back', async () => {
    await open(view({ waiting: [waiting('s')], suggests: true }));
    const kept = line('from-s', { cameFrom: 'suggested' });
    load.mockResolvedValue(view({ lines: [kept], suggests: true }));
    const answer = vi.spyOn(memoryApi, 'answer').mockResolvedValueOnce({ state: 'yes', line: kept });
    expect(await act(() => memory.answer('s', { act: 'yes' }))).toBeNull();
    expect(memory.view).toMatchObject({ lines: [kept], waiting: [] });

    answer.mockResolvedValueOnce({ state: 'waiting' });
    load.mockResolvedValue(view({ waiting: [waiting('s')], suggests: true }));
    await press();
    expect(answer).toHaveBeenLastCalledWith('s', { act: 'back' });
    expect(memory.view).toMatchObject({ lines: [], waiting: [{ id: 's' }] });
  });

  it('says what a no does, that the third one stops it, and when another device was faster', async () => {
    await open(view({ waiting: [waiting('a'), waiting('b'), waiting('c')], suggests: true }));
    const answer = vi.spyOn(memoryApi, 'answer');
    answer.mockResolvedValueOnce({ state: 'no' });
    await act(() => memory.answer('a', { act: 'no' }));
    answer.mockResolvedValueOnce({ state: 'no', stopped: true });
    await act(() => memory.answer('b', { act: 'no' }));
    answer.mockResolvedValueOnce({ state: 'yes', line: line('c') });
    await act(() => memory.answer('c', { act: 'no' }));
    expect(toasts.map(({ message, opts }) => [message, opts?.actionLabel])).toEqual([
      ['It will not ask for this again.', 'Undo'],
      ['You said no three times, so the app stops suggesting. You can switch it on again under Your AIs.', 'Undo'],
      ['You answered this on another device already.', undefined],
    ]);
  });

  it('leaves a changed suggestion open when it cannot be saved like that', async () => {
    await open(view({ waiting: [waiting('s')], suggests: true }));
    vi.spyOn(memoryApi, 'answer').mockRejectedValue(refused(422, 'Write something first.'));
    expect(await act(() => memory.answer('s', { act: 'yes', text: ' ' }))).toBe('Write something first.');
    expect(memory.view.waiting).toHaveLength(1);
    expect(toasts).toEqual([]);
  });

  it('says why something did not work, and shows what is true on the Mac', async () => {
    await open(view({ lines: [line('one')] }));
    vi.spyOn(memoryApi, 'forgetEverything').mockRejectedValue(refused(0, 'Failed to fetch'));
    await act(() => memory.clear());
    expect(toasts.map(({ message }) => message)).toEqual(['Your Mac is needed for that, and it cannot be reached. Try again later.']);
    expect(load).toHaveBeenCalledTimes(2);
    expect(memory.view.lines).toHaveLength(1);
  });
});
