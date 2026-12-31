// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { AisSheet, type AisSheetProps } from '../src/web/components/ais/AisSheet.js';
import { usePanelHistory } from '../src/web/lib/panel-history.js';
import { useAisSheet, type AisSheetState } from '../src/web/lib/use-ais-sheet.js';

const roots: Root[] = [];
let openPages = () => 0;
const agent = (provider: ProviderId): ProviderHealth => ({
  provider, enabled: true, ready: true, authState: 'ready', authClassification: 'subscription_oauth', breakerState: 'closed',
  capabilities: { streaming: 'token', persistentSession: false, structuredOutput: true, models: { fast: 'a', deep: 'b' } },
  cliVersion: '1', checkedAt: 1,
} as unknown as ProviderHealth);

function openApp() {
  const nothing = async () => {};
  const place = document.createElement('div');
  document.body.append(place);
  const root = createRoot(place);
  roots.push(root);
  let sheet!: AisSheetState;
  const props: Omit<AisSheetProps, 'sheet'> = {
    providers: [agent('claude'), agent('grok')], usage: null, access: null, accessFailed: false, services: null, profiles: [],
    threadId: null, change: '', online: true, onCheckAgain: async () => true, onReconnect: nothing, onSwitchLinked: nothing,
    onRefreshUsage: nothing, onChangeLimit: nothing, onReloadAccess: nothing, onOpenAboutYou: nothing, onOpenConnections: nothing,
    onLowered: nothing, onOpenWork: nothing, onOpenThread: nothing, onToast: nothing,
  };
  const App = () => {
    sheet = useAisSheet();
    usePanelHistory(sheet.panels);
    return createElement(AisSheet, { ...props, sheet });
  };
  act(() => root.render(createElement(App)));
  openPages = () => Object.values(sheet.panels).filter(({ open }) => open).length;
  return {
    place,
    do: (what: (sheet: AisSheetState) => void) => act(() => what(sheet)),
    page: () => (sheet.open ? sheet.page : null),
    functions: () => [sheet.show, sheet.showAi, sheet.showMemory, sheet.back, sheet.close],
    title: () => place.querySelector('h2')!.textContent,
    tap: (words: string) => {
      const button = [...place.querySelectorAll<HTMLButtonElement>('button')]
        .find((one) => !one.closest('[hidden]') && (one.getAttribute('aria-label') ?? one.textContent)!.startsWith(words));
      act(() => button!.click());
    },
    /** A swipe back, or the button of the browser. */
    async goBack() {
      await act(async () => {
        const moved = new Promise((done) => window.addEventListener('popstate', done, { once: true }));
        window.history.back();
        await moved;
      });
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom does not open dialogs.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  window.history.replaceState(null, '', '/');
});
afterEach(async () => {
  // Closing a page goes back in the history, which takes a moment, and longer on a busy computer.
  await act(() => vi.waitFor(() => expect(window.history.state?.panels ?? 0).toBe(openPages())));
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('the sheet "Your AIs"', () => {
  it('leads from the list to an AI and on to what is remembered, with its name on top', () => {
    const app = openApp();
    expect(app.page()).toBeNull();
    app.do((sheet) => sheet.show());
    expect([app.title(), app.page()]).toEqual(['Your AIs', { at: 'list' }]);
    app.tap('Grok');
    expect([app.title(), app.page()]).toEqual(['Grok', { at: 'ai', id: 'grok' }]);
    app.do((sheet) => sheet.showMemory());
    expect(app.title()).toBe('Remembered');
    app.tap('Back');
    app.tap('Back');
    expect(app.title()).toBe('Your AIs');
    expect(app.place.querySelector('[aria-label="Back"]')).toBeNull();
    app.tap('Close');
    expect(app.page()).toBeNull();
  });

  it('has the list behind an AI that was opened from a conversation', () => {
    const app = openApp();
    app.do((sheet) => sheet.showAi('claude'));
    expect(app.title()).toBe('Claude');
    app.do((sheet) => sheet.back());
    expect(app.page()).toEqual({ at: 'list' });
    app.do((sheet) => sheet.back());
    expect(app.page()).toEqual({ at: 'list' });
  });

  it('goes back to a page that lies behind already, and not round in a circle', () => {
    const app = openApp();
    app.do((sheet) => sheet.showAi('claude'));
    app.do((sheet) => sheet.showMemory());
    app.do((sheet) => sheet.showAi('claude'));
    app.do((sheet) => sheet.back());
    expect(app.page()).toEqual({ at: 'list' });
  });

  it('makes every page a step of the history', async () => {
    const app = openApp();
    app.do((sheet) => sheet.showAi('claude'));
    app.do((sheet) => sheet.showMemory());
    expect(window.history.state).toEqual({ panels: 3 });
    await app.goBack();
    expect(app.title()).toBe('Claude');
    await app.goBack();
    expect(app.title()).toBe('Your AIs');
    await app.goBack();
    expect(app.page()).toBeNull();
  });

  it('keeps its functions, so that no name in a conversation is drawn again', () => {
    const app = openApp();
    const before = app.functions();
    app.do((sheet) => sheet.showAi('grok'));
    app.functions().forEach((one, i) => expect(one).toBe(before[i]));
  });

  it('puts the focus on the title of each page, never into a field', () => {
    const app = openApp();
    app.do((sheet) => sheet.show());
    app.tap('Remembered');
    expect(document.activeElement).toBe(app.place.querySelector('h2'));
  });
});
