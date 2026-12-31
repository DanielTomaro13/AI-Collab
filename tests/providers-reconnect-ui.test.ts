// @ts-expect-error -- @types/jsdom is not installed; jsdom is used directly in Node tests
import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EMPTY_MEMORY } from '../src/shared/memory.js';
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

  it('appears on the page of an AI only when its login expired, with the command to run', async () => {
    const { AiState } = await import('../src/web/components/ais/AiState.js');
    const onReconnect = vi.fn(async () => {});
    const providers = [health('claude', 'open_auth'), health('grok'), health('antigravity', 'open_quota')];
    const page = (agent: ProviderId) =>
      createElement(AiState, {
        agent, providers, work: null, onReconnect, onCheckAgain: async () => true, onSwitchLinked: async () => {},
        onOpenThread: () => {}, onToast: () => {},
      });
    await show(page('claude'));
    expect(buttons()).toHaveLength(1);
    expect(container.textContent).toContain('claude auth login');
    expect(container.textContent).not.toContain('grok:login');

    await act(async () => buttons()[0]!.click());
    expect(onReconnect).toHaveBeenCalledExactlyOnceWith('claude');

    for (const other of ['grok', 'antigravity'] as const) {
      await act(async () => root!.render(page(other)));
      expect(buttons()).toHaveLength(0);
    }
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
      'GET /api/memory': EMPTY_MEMORY,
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
    // The page of the AI offers it as well, once it is open.
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(buttons()).toHaveLength(1);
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
