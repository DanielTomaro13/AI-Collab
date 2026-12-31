// @vitest-environment jsdom
import { createElement, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePanelHistory } from '../src/web/lib/panel-history.js';

const panelsHere = () => (window.history.state as { panels: number } | null)?.panels ?? 0;

let root: Root;
beforeEach(() => {
  // As in the browser, where effects come some time after what is drawn.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  window.history.replaceState(null, '', '/');
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  root.unmount();
  await new Promise((done) => setTimeout(done, 20));
  vi.unstubAllGlobals();
});

it('going back stays one step when something new was drawn right before', async () => {
  let open!: string[];
  let setOpen!: (open: string[]) => void;
  let hearNews!: () => void;
  let rightAfterDrawing: (() => void) | null = null;
  const App = () => {
    [open, setOpen] = useState<string[]>([]);
    const [news, setNews] = useState(0);
    hearNews = () => setNews(news + 1);
    useLayoutEffect(() => {
      if (rightAfterDrawing) queueMicrotask(rightAfterDrawing);
      rightAfterDrawing = null;
    }, [news]);
    const panel = (name: string) => ({ open: open.includes(name), close: () => setOpen(open.filter((other) => other !== name)) });
    usePanelHistory({ sheet: panel('sheet'), page: panel('page') });
    return null;
  };
  root.render(createElement(App));
  await vi.waitFor(() => expect(setOpen).toBeDefined());
  setOpen(['sheet', 'page']);
  await vi.waitFor(() => expect(panelsHere()).toBe(2));

  const pushed = vi.spyOn(window.history, 'pushState');
  let wentBack = false;
  rightAfterDrawing = () => {
    // What the browser does when somebody goes back.
    window.history.replaceState({ panels: 1 }, '');
    window.dispatchEvent(new PopStateEvent('popstate', { state: { panels: 1 } }));
    wentBack = true;
  };
  hearNews();
  await vi.waitFor(() => expect(wentBack).toBe(true));
  await vi.waitFor(() => expect(open).toEqual(['sheet']));
  await new Promise((done) => setTimeout(done, 20));
  expect(pushed).not.toHaveBeenCalled();
  expect(panelsHere()).toBe(1);
  pushed.mockRestore();
});
