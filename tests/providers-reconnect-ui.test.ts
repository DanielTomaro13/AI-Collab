// @ts-expect-error -- @types/jsdom is not installed; jsdom is used directly in Node tests
import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CircuitState, ProviderHealth, ProviderId } from '../src/shared/types.js';

const LABEL = "I've logged in, try again";

function health(provider: ProviderId, circuitState: CircuitState = 'closed'): ProviderHealth {
  const expired = circuitState === 'open_auth';
  return {
    provider,
    enabled: true,
    transport: 'cli-oneshot',
    ready: circuitState === 'closed',
    authStatus: expired ? 'expired' : 'ok',
    circuitState,
    resetsAtMs: null,
    cooldownUntilMs: null,
    hasApiFallback: false,
    capabilities: { supportsImages: false, supportsJsonSchema: false, models: { fast: 'f', deep: 'd' } },
    lastCheckedAt: 0,
  };
}

describe('"I\'ve logged in, try again"', () => {
  let root: { render(node: ReactElement): void; unmount(): void } | null = null;
  let container: HTMLElement;
  let createRoot: (el: HTMLElement) => NonNullable<typeof root>;

  beforeAll(async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://ai-collab.example.invalid/',
    });
    dom.window.matchMedia = () => ({ matches: false });
    dom.window.HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    ({ createRoot } = (await import('react-dom/client')) as unknown as { createRoot: typeof createRoot });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  async function show(node: ReactElement): Promise<void> {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(node));
  }

  const buttons = () =>
    [...container.querySelectorAll('button')].filter((b) => b.textContent === LABEL);

  it('appears in Settings only for a provider whose login expired, with the command to run', async () => {
    const { SettingsSheet } = await import('../src/web/components/SettingsSheet.js');
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 200 }));
    const onReconnectProvider = vi.fn(async () => {});
    await show(
      createElement(SettingsSheet, {
        open: true,
        initialTab: 'general',
        activeThreadId: null,
        providers: [health('claude', 'open_auth'), health('grok'), health('antigravity', 'open_quota')],
        themePref: 'system',
        onChangeTheme: () => {},
        onRefreshHealth: async () => true,
        onReconnectProvider,
        onSignOut: async () => {},
        onClose: () => {},
        onToast: () => {},
      }),
    );
    expect(buttons()).toHaveLength(1);
    expect(container.textContent).toContain('claude auth login');
    expect(container.textContent).not.toContain('grok:login');

    await act(async () => buttons()[0]!.click());
    expect(onReconnectProvider).toHaveBeenCalledExactlyOnceWith('claude');
  });

  it('is reachable from the composer while Send is disabled', async () => {
    const { Composer } = await import('../src/web/components/Composer.js');
    const onReconnectProvider = vi.fn(async () => {});
    const composer = (providers: ProviderHealth[]) =>
      createElement(Composer, {
        threadId: null,
      createdThreadId: null,
        draft: 'hello',
        intent: 'auto',
        quality: 'fast',
        selectedAgents: ['grok'],
        providers,
        activeRun: null,
        sending: false,
        onDraftChange: () => {},
        onOpenModeSheet: () => {},
        onSend: async () => true,
        onSteer: async () => true,
        onStopRun: () => {},
        onReconnectProvider,
        onToast: () => {},
      });
    await show(composer([health('grok', 'open_auth'), health('claude', 'open_infra')]));
    expect(buttons()).toHaveLength(1);
    expect(container.textContent).toContain('npm run grok:login');
    await act(async () => buttons()[0]!.click());
    expect(onReconnectProvider).toHaveBeenCalledExactlyOnceWith('grok');

    await act(async () => root!.render(composer([health('grok')])));
    expect(buttons()).toHaveLength(0);
  });

  it('resets the provider from the running app, then shows it as ready', async () => {
    const calls: string[] = [];
    const responses: Record<string, unknown> = {
      'GET /api/auth/status': { authenticated: true },
      'GET /api/providers/health': [
        health('claude', 'open_auth'),
        health('grok', 'open_quota'),
        health('antigravity', 'open_quota'),
      ],
      'POST /api/providers/claude/reset': { ok: true, health: health('claude') },
    };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const call = `${init?.method ?? 'GET'} ${url}`;
      calls.push(call);
      return new Response(JSON.stringify(responses[call] ?? []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const { App } = await import('../src/web/App.js');
    await show(createElement(App));
    // Settings and the composer both offer it.
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(buttons()).toHaveLength(2);
    });

    await act(async () => buttons()[0]!.click());
    expect(calls).toContain('POST /api/providers/claude/reset');
    expect(buttons()).toHaveLength(0);
    expect(container.textContent).toContain('Claude is back on');
  });

  it('calls the reset route and returns the fresh health', async () => {
    const { api } = await import('../src/web/lib/api.js');
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, health: health('claude') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(api.resetProvider('claude')).resolves.toMatchObject({ provider: 'claude', ready: true });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/providers/claude/reset');
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.method).toBe('POST');
    // The server only accepts state-changing requests that are sent as JSON.
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
  });
});
