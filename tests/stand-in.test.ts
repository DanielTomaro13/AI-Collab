import { afterEach, describe, expect, it } from 'vitest';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { loadConfig } from '../src/server/config.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { AdapterEvent, ProviderId, RunRecord, TransportMode } from '../src/shared/types.js';
import { formatMoment } from '../src/shared/wording.js';
import { describeStandIns } from '../src/web/lib/format.js';
import { AGENTS, bootEngine, closeAll } from './engine-harness.js';

/** With Auto, another agent answers when the chosen one turns out to be at its limit. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const RESETS = Date.now() + 2 * 3_600_000;
const CODING = 'Fix this TypeScript function';

const adapter = (t: Engine, agent: ProviderId) => t.server.adapters.getAdapter(agent) as MockProviderAdapter;

function atLimit(t: Engine, agent: ProviderId, failAfterChars?: number): void {
  adapter(t, agent).setFaultOptions({ failWithCode: ERROR_CODES.CLI_SUBSCRIPTION_CAP, resetsAtMs: RESETS, failAfterChars });
}

const askAuto = async (t: Engine, body: object = {}) =>
  t.finish((await t.start(t.thread().id, 'parallel', { mode: undefined, selectedAgents: undefined, routing: 'auto', content: CODING, ...body })).id);

const cards = (t: Engine, run: RunRecord) => t.messages(run.id, 'reply').map((m) => [m.agentId, m.status]);

describe('a question that Auto gave to an agent at its limit', () => {
  it('goes to another agent once, and the page says so', async () => {
    const t = await bootEngine();
    atLimit(t, 'claude');
    const run = await askAuto(t);

    expect(run).toMatchObject({ status: 'completed', selectedAgents: ['codex'], errorCode: null });
    expect(cards(t, run)).toEqual([['claude', 'error'], ['codex', 'completed']]);
    expect(describeStandIns(run)).toBe(`Claude is at its limit until ${formatMoment(RESETS)}, so ChatGPT answers.`);
    const routed = t.events(run.id, 'run.routed').at(-1)!.payload as { run: RunRecord };
    expect(routed.run.selectedAgents).toEqual(['codex']);
  });

  it('fails when the second agent cannot answer either', async () => {
    const t = await bootEngine();
    atLimit(t, 'claude');
    atLimit(t, 'codex');
    const run = await askAuto(t);
    expect(run).toMatchObject({ status: 'failed', errorCode: 'CLI_SUBSCRIPTION_CAP' });
    expect(cards(t, run)).toEqual([['claude', 'error'], ['codex', 'error']]);
  });

  it('stays with the agent that has begun to write', async () => {
    const t = await bootEngine();
    atLimit(t, 'claude', 1);
    const run = await askAuto(t);
    expect(run.status).toBe('failed');
    expect(cards(t, run)).toEqual([['claude', 'error']]);
  });

  it.each([
    ['chosen in the bar', { routing: undefined, mode: 'parallel', selectedAgents: ['claude'] }],
    ['named with an @', { content: `@claude ${CODING}` }],
    ['named in the text', { content: 'Ask Claude to fix this TypeScript function' }],
  ])('stays with an agent the owner has %s', async (_how, body) => {
    const t = await bootEngine();
    atLimit(t, 'claude');
    const run = await askAuto(t, body);
    expect(run.status).toBe('failed');
    expect(cards(t, run)).toEqual([['claude', 'error']]);
  });

  it('stays with the agent when it failed for another reason', async () => {
    const t = await bootEngine();
    t.h.fail = (call) => call.agent === 'claude';
    expect(cards(t, await askAuto(t))).toEqual([['claude', 'error']]);
  });
});

describe('who takes over', () => {
  it('may use no more than the owner allows it, and preferably as much as the first agent', async () => {
    const t = await bootEngine();
    const allow = (agent: ProviderId, web: boolean) => t.server.repo.setAccessLimit(agent, { web, files: false, changes: false });
    allow('claude', true);
    allow('codex', false);
    allow('antigravity', false);
    allow('grok', true);
    const { id } = t.thread();
    t.server.repo.updateThread(id, { webAccess: true });
    atLimit(t, 'claude');
    const ask = async () => t.finish((await t.start(id, 'parallel', { mode: undefined, selectedAgents: undefined, routing: 'auto', content: CODING })).id);
    const run = await ask();
    expect(run.selectedAgents).toEqual(['grok']);
    expect(t.of('direct', 'grok')[0]!.req.access).toMatchObject({ web: true });

    allow('grok', false);
    t.server.adapters.resetCircuit('claude');
    const second = await ask();
    expect(second.status).toBe('completed');
    const [standIn] = second.selectedAgents;
    expect(t.of('direct', standIn!).at(-1)!.req.access?.web ?? false).toBe(false);
  });

  it('is not one that only the paid API can reach', async () => {
    const t = await bootEngine();
    t.server.adapters.getConfiguredTransport = (id): TransportMode => (id === 'claude' ? 'mock' : 'api');
    atLimit(t, 'claude');
    const run = await askAuto(t);
    expect(cards(t, run)).toEqual([['claude', 'error']]);
  });

  it('is somebody who can look at the pictures without a paid API', async () => {
    const t = await bootEngine();
    for (const id of AGENTS) adapter(t, id).capabilities.supportsImages = id === 'claude';
    adapter(t, 'codex').capabilities.supportsImages = false;
    t.server.adapters.hasApiFallback = () => true;
    atLimit(t, 'claude');
    const { body } = await t.api<{ run: RunRecord }>(`/api/threads/${t.thread().id}/runs`, 'POST', {
      content: 'What is on this?',
      routing: 'auto',
      attachments: [{ filename: 'a.png', mimeType: 'image/png', dataBase64: PNG, sizeBytes: Buffer.from(PNG, 'base64').length }],
    });
    expect(cards(t, await t.finish(body.run.id))).toEqual([['claude', 'error']]);
  });
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('a turn that must not cost anything', () => {
  const neverPaid = async (transport: 'cli-oneshot' | 'api') => {
    const primary = new MockProviderAdapter({ id: 'grok', delayMs: 0, failWithCode: ERROR_CODES.CLI_SUBSCRIPTION_CAP });
    Object.defineProperty(primary, 'transport', { value: transport });
    const api = new MockProviderAdapter({ id: 'grok', delayMs: 0, customResponse: 'paid' });
    const registry = new AdapterRegistry({
      config: loadConfig({ AUTO_API_FALLBACK: 'true' }, { envFilePath: null, baseEnv: {} }),
      circuitStore: (await bootEngine()).server.repo,
      primaryOverrides: { grok: primary },
      apiFallbackOverrides: { grok: api },
    });
    const run = async (): Promise<AdapterEvent[]> => {
      const events: AdapterEvent[] = [];
      for await (const ev of registry.streamTurn({
        neverPaid: true,
        request: { runId: 'r', threadId: 't', provider: 'grok', systemPrompt: '', prompt: 'hi', quality: 'fast', signal: new AbortController().signal },
      })) events.push(ev);
      return events;
    };
    // The first turn finds the limit, the second one starts with it.
    return [...(await run()), ...(await run())];
  };

  it.each(['cli-oneshot', 'api'] as const)('never uses the paid API, also where that is switched on (%s)', async (transport) => {
    const events = await neverPaid(transport);
    expect(events.filter((e) => e.type === 'text_delta')).toEqual([]);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(2);
  });
});

