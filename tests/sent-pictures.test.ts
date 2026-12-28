// @ts-expect-error -- @types/jsdom is not installed; jsdom is used directly in Node tests
import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AttachmentInfo } from '../src/shared/types.js';

const picture = (): AttachmentInfo =>
  ({ id: 'a1', filename: 'street.png', mimeType: 'image/png' }) as unknown as AttachmentInfo;

/** Browsers differ in when they report that a picture failed, so the tests choose the moment. */
describe('a picture that cannot be loaded', () => {
  let window: Window & typeof globalThis;
  let root: { render(node: ReactElement): void; unmount(): void } | null = null;
  let createRoot: (el: HTMLElement) => NonNullable<typeof root>;
  let SentPictures: typeof import('../src/web/components/SentPictures.js').SentPictures;

  beforeAll(async () => {
    window = new JSDOM('<!doctype html><html><body></body></html>').window;
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('No connection')));
    ({ createRoot } = (await import('react-dom/client')) as unknown as { createRoot: typeof createRoot });
    ({ SentPictures } = await import('../src/web/components/SentPictures.js'));
  });
  afterEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await act(async () => root?.unmount());
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  const show = (copy: AttachmentInfo) =>
    root!.render(createElement(SentPictures, { pictures: [copy], onExpand: () => {} }));
  const start = () => {
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    return container;
  };
  const fail = (img: Element | null) => img!.dispatchEvent(new window.Event('error'));

  it('says so when it fails at the moment it appears', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    const container = start();
    // Runs as soon as the picture is on the page, before anything the app does afterwards.
    const appeared = new Promise<void>((resolve) => {
      new window.MutationObserver((_, observer) => {
        observer.disconnect();
        fail(container.querySelector('img'));
        resolve();
      }).observe(container, { childList: true, subtree: true });
    });
    show(picture());
    await appeared;
    await vi.waitFor(() => expect(container.textContent).toBe('Not loaded. Tap to try again'));
  });

  it('is loaded once more when a fresh copy comes in the moment it fails', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = start();
    await act(async () => show(picture()));
    const before = container.querySelector('img');
    await act(async () => {
      fail(before);
      show(picture());
    });
    expect(container.querySelector('img')).not.toBeNull();
    expect(container.querySelector('img')).not.toBe(before);
  });

  it('is loaded again when the phone is back online, and stays as it is when nothing failed', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = start();
    await act(async () => show(picture()));
    const fine = container.querySelector('img');
    await act(async () => {
      window.dispatchEvent(new window.Event('online'));
      show(picture());
    });
    expect(container.querySelector('img')).toBe(fine);

    await act(async () => void fail(fine));
    expect(container.textContent).toBe('Not loaded. Tap to try again');
    await act(async () => void window.dispatchEvent(new window.Event('online')));
    expect(container.querySelector('img')).not.toBeNull();
  });
});
