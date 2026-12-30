import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { MAX_ANSWER_BYTES, NEWEST_VERSION, overStreams, startSession, type RpcMessage } from '../src/server/connections/json-rpc.js';
import type { JsonObject } from '../src/server/connections/types.js';

type Say = (message: Partial<RpcMessage> | string) => void;
type Answer = (message: RpcMessage, say: Say) => void;

const schema = { type: 'object', properties: { a: { type: 'string' } } };
const LIMITS = { connectMs: 300, listMs: 600, callMs: 300 };

/** A program that is a pair of streams, with its own idea of how to answer. */
function program(answer: Answer) {
  const toProgram = new PassThrough();
  const fromProgram = new PassThrough();
  const heard: RpcMessage[] = [];
  const say: Say = (message) =>
    void fromProgram.write(`${typeof message === 'string' ? message : JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  let rest = '';
  toProgram.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk.toString('utf8')).split('\n');
    rest = lines.pop()!;
    for (const message of lines.map((line) => JSON.parse(line) as RpcMessage)) {
      heard.push(message);
      answer(message, say);
    }
  });
  const end = vi.fn(async () => void fromProgram.destroy());
  return { transport: overStreams({ toProgram, fromProgram, end }), heard, end, say, stop: () => fromProgram.destroy() };
}

/** What a well-behaved program answers. `other` may answer a method in its own way. */
const polite = (other: Record<string, (message: RpcMessage, say: Say) => void> = {}): Answer => (message, say) => {
  const own = other[message.method!];
  if (own) return own(message, say);
  const results: Record<string, unknown> = {
    initialize: { protocolVersion: (message.params as { protocolVersion?: string })?.protocolVersion, capabilities: {} },
    'tools/list': { tools: [{ name: 'one', inputSchema: schema }] },
    'tools/call': { content: [{ type: 'text', text: 'ok' }] },
  };
  if (message.id === undefined) return;
  say(message.method! in results
    ? { id: message.id, result: results[message.method!] }
    : { id: message.id, error: { code: -32601, message: 'no' } });
};

const never = new AbortController().signal;
const call = { signal: never, onSent() {} };
const tools = (all: JsonObject[]) => polite({ 'tools/list': (m, say) => say({ id: m.id, result: { tools: all } }) });

async function open(answer: Answer) {
  const peer = program(answer);
  return { ...peer, client: await startSession(peer.transport, never, LIMITS) };
}

describe('speaking to a program over its streams', () => {
  it('greets it, lists its tools, calls one and ends it', async () => {
    const { client, heard, end } = await open(polite());
    expect(await client.listTools(never)).toEqual({ tools: [{ name: 'one', inputSchema: schema }], unusable: [] });
    const onSent = vi.fn();
    expect(await client.call('one', { a: 'x' }, { signal: never, onSent })).toEqual({ text: 'ok', isError: false });
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(heard.map((m) => m.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    expect(heard.at(-1)!.params).toEqual({ name: 'one', arguments: { a: 'x' } });
    await client.close();
    expect(end).toHaveBeenCalled();
  });

  it('passes over text that is no message, and understands a number that comes back as text', async () => {
    const { client } = await open((message, say) => {
      say('Server starting...');
      say('{"level":"info"}');
      polite({ 'tools/call': (m, s) => s({ id: String(m.id), result: { content: [{ type: 'text', text: 'ok' }] } }) })(message, say);
    });
    expect((await client.call('one', {}, call)).text).toBe('ok');
  });

  it('answers a ping, and says no to every other question of the program', async () => {
    const { client, heard, say } = await open(polite());
    say({ id: 'p', method: 'ping' });
    say({ id: 'r', method: 'roots/list' });
    await client.listTools(never);
    expect(heard.filter((m) => m.method === undefined)).toEqual([
      { jsonrpc: '2.0', id: 'p', result: {} },
      { jsonrpc: '2.0', id: 'r', error: { code: -32601, message: 'This is not possible here.' } },
    ]);
  });

  it('answers every ping of a program that stays open for long', async () => {
    const { client, heard } = await open(polite({
      'tools/call': (m, say) => {
        for (let i = 0; i < 60; i += 1) say({ id: `p${i}`, method: 'ping' });
        say({ id: m.id, result: { content: [] } });
      },
    }));
    await client.call('one', {}, call);
    await client.call('one', {}, call);
    expect(heard.filter((m) => m.method === undefined)).toHaveLength(120);
  });

  it('moves on to the form without a greeting when the program refuses the greeting', async () => {
    const refuse = (m: RpcMessage, say: Say) => say({ id: m.id, error: { code: -32022, message: 'Unsupported protocol version' } });
    const { client, heard } = await open(polite({
      initialize: refuse,
      'server/discover': (m, say) => say({ id: m.id, result: { supportedVersions: [NEWEST_VERSION] } }),
    }));
    await client.call('one', {}, call);
    const meta = (heard.at(-1)!.params as { _meta: JsonObject })._meta;
    expect(meta['io.modelcontextprotocol/protocolVersion']).toBe(NEWEST_VERSION);
    await expect(open(polite({ initialize: refuse }))).rejects.toMatchObject({ kind: 'refused', message: 'Unsupported protocol version' });
  });

  it('says so when the program speaks only a version that the app does not know', async () => {
    const future = polite({ initialize: (m, say) => say({ id: m.id, result: { protocolVersion: '2099-01-01' } }) });
    await expect(open(future)).rejects.toMatchObject({ kind: 'old_form' });
  });
});

describe('the list of tools', () => {
  it('sets aside only the tools that cannot be used, and says why', async () => {
    const { client } = await open(tools([
      { name: 'files.read', title: 'Read', description: 'd', inputSchema: schema, annotations: { readOnlyHint: true, extra: 1 } },
      { name: 'noschema' },
      { name: 'list', inputSchema: { type: 'array' } },
      { name: 'x\u202Ey', inputSchema: schema },
      { name: 'x'.repeat(300), inputSchema: schema },
      { name: 'half\uD800', inputSchema: schema },
      { name: '\u3164', inputSchema: schema },
      { name: 'two', inputSchema: schema },
      { name: 'two', inputSchema: {} },
      { name: 'same', inputSchema: schema },
      { name: 'same', inputSchema: schema },
      { inputSchema: schema },
    ]));
    const { tools: usable, unusable } = await client.listTools(never);
    expect(usable).toEqual([
      { name: 'files.read', title: 'Read', description: 'd', inputSchema: schema, annotations: { readOnlyHint: true } },
      { name: 'same', inputSchema: schema },
    ]);
    expect(unusable.map((t) => t.name.slice(0, 8))).toEqual(['noschema', 'list', 'x\u202Ey', 'xxxxxxxx', 'half\uD800', '\u3164', 'two', '']);
    expect(unusable.every((t) => t.why.endsWith('.'))).toBe(true);
  });

  it('gives up on a page with more tools than anybody can count', async () => {
    const { client } = await open(polite({
      'tools/list': (m, say) => say(`{"jsonrpc":"2.0","id":${String(m.id)},"result":{"tools":[${'{},'.repeat(500_000)}{}]}}`),
    }));
    await expect(client.listTools(never)).rejects.toMatchObject({ kind: 'refused' });
  });

  it('reads all pages, stops at a page it had before, and gives up on a list without end', async () => {
    const pages: Answer = polite({
      'tools/list': (m, say) => {
        const second = (m.params as { cursor?: string }).cursor === '';
        say({ id: m.id, result: { tools: [{ name: second ? 'two' : 'one', inputSchema: schema }], nextCursor: '' } });
      },
    });
    expect((await (await open(pages)).client.listTools(never)).tools.map((t) => t.name)).toEqual(['one', 'two']);
    let page = 0;
    const endless = polite({
      'tools/list': (m, say) => say({ id: m.id, result: { tools: [], nextCursor: String((page += 1)) } }),
    });
    await expect((await open(endless)).client.listTools(never)).rejects.toMatchObject({ kind: 'refused' });
    expect(page).toBe(50);
  });
});

describe('how a call can end', () => {
  const callsEnd = (answer: (m: RpcMessage, say: Say) => void) => open(polite({ 'tools/call': answer }));

  it('hands over what the program says went wrong', async () => {
    const failed = await callsEnd((m, say) => say({ id: m.id, result: { isError: true, content: [{ type: 'text', text: 'No such page' }] } }));
    expect(await failed.client.call('one', {}, call)).toEqual({ text: 'No such page', isError: true });
    const declined = await callsEnd((m, say) => say({ id: m.id, error: { code: -32602, message: 'a is missing' } }));
    expect(await declined.client.call('one', {}, call)).toEqual({ text: 'a is missing', isError: true });
    const asks = await callsEnd((m, say) => say({ id: m.id, result: { resultType: 'input_required', inputRequests: {} } }));
    expect((await asks.client.call('one', {}, call)).isError).toBe(true);
  });

  it('turns every kind of content into text', async () => {
    const { client } = await callsEnd((m, say) => say({
      id: m.id,
      result: {
        content: [
          { type: 'text', text: 'a' },
          { type: 'image', data: 'AAAA' },
          { type: 'audio', data: 'AAAA' },
          { type: 'resource', resource: { uri: 'x:1', text: 'inside' } },
          { type: 'resource', resource: { uri: 'x:2', blob: 'AAAA' } },
          { type: 'resource_link', name: 'Plan', uri: 'https://example.com/plan' },
        ],
      },
    }));
    expect((await client.call('one', {}, call)).text.split('\n')).toEqual([
      'a', '[A picture was left out]', '[A sound was left out]', 'inside', '[A file was left out]', 'Plan: https://example.com/plan',
    ]);
    const structured = await callsEnd((m, say) => say({ id: m.id, result: { structuredContent: { n: 1 } } }));
    expect(JSON.parse((await structured.client.call('one', {}, call)).text)).toEqual({ n: 1 });
  });

  it('tells a call that may have been done from one that surely was not', async () => {
    const silent = await callsEnd(() => {});
    await expect(silent.client.call('one', {}, call)).rejects.toMatchObject({ kind: 'slow' });
    expect(silent.heard.at(-1)).toMatchObject({ method: 'notifications/cancelled' });

    const dies = await callsEnd(() => dies.stop());
    await expect(dies.client.call('one', {}, call)).rejects.toMatchObject({ kind: 'lost' });
    const onSent = vi.fn();
    await expect(dies.client.call('one', {}, { signal: never, onSent })).rejects.toMatchObject({ kind: 'away' });
    expect(onSent).not.toHaveBeenCalled();
  });

  it('ends a call at once when it is stopped, and sends nothing when it was stopped before', async () => {
    const stop = new AbortController();
    const { client, heard } = await callsEnd(() => stop.abort());
    await expect(client.call('one', {}, { signal: stop.signal, onSent() {} })).rejects.toMatchObject({ kind: 'lost' });
    await expect(client.call('one', {}, { signal: stop.signal, onSent() {} })).rejects.toMatchObject({ kind: 'away' });
    expect(heard.filter((m) => m.method === 'tools/call')).toHaveLength(1);
  });

  it('ends a program that sends too much at once, also when it cannot be ended', async () => {
    const { client, end } = await callsEnd((_m, say) => say('x'.repeat(MAX_ANSWER_BYTES + 1)));
    end.mockRejectedValue(new Error('It does not end.'));
    await expect(client.call('one', {}, call)).rejects.toMatchObject({ kind: 'lost' });
    expect(end).toHaveBeenCalled();
  });
});

describe('opening', () => {
  it('ends the program when it does not answer, ends by itself, or nobody waits any more', async () => {
    const silent = program(() => {});
    await expect(startSession(silent.transport, never, LIMITS)).rejects.toMatchObject({ kind: 'away' });
    expect(silent.end).toHaveBeenCalled();
    expect(silent.heard.map((m) => m.method)).toEqual(['initialize']);
    const dies = program(() => dies.stop());
    await expect(startSession(dies.transport, never, LIMITS)).rejects.toMatchObject({ kind: 'away' });
    const gone = program(() => {});
    gone.stop();
    await expect(startSession(gone.transport, never, LIMITS)).rejects.toMatchObject({ kind: 'away', message: 'The program ended.' });
    const left = program(() => {});
    await expect(startSession(left.transport, AbortSignal.timeout(20), LIMITS)).rejects.toMatchObject({ kind: 'away' });
    expect(left.end).toHaveBeenCalled();
  });
});
