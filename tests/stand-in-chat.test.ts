import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

/** The stand-in has to behave like the servers it stands in for, or the tests on it mean nothing. */

let server: StandInChat;
beforeEach(async () => {
  server = await startStandInChat({ answer: 'The sea is calm today, and warm.' });
});
afterEach(() => server.close());

const messages = [
  { role: 'system', content: 'Be brief.' },
  { role: 'user', content: 'How is the sea?' },
];
const ask = (path: string, body: object, headers: Record<string, string> = {}) =>
  fetch(server.url + path, { method: 'POST', headers, body: JSON.stringify(body) });
const asOllama = async (body: object = {}) => {
  const res = await ask('/api/chat', { model: 'small:8b:local', stream: true, messages, ...body });
  const lines = (await res.text()).trim().split('\n');
  return lines.map((line) => JSON.parse(line) as { message?: { content: string; thinking?: string }; done?: boolean; [key: string]: unknown });
};
const asOthers = async (body: object = {}) => {
  const stream_options = { include_usage: true };
  const res = await ask('/v1/chat/completions', { model: 'small:8b', stream: true, stream_options, messages, ...body });
  return (await res.text()).trim().split('\n\n');
};

describe('the way of Ollama', () => {
  it('answers line by line, says when it is done, and how much it read', async () => {
    const lines = await asOllama();
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.map((line) => line.message!.content).join('')).toBe('The sea is calm today, and warm.');
    expect(lines.at(-1)).toMatchObject({ done: true, done_reason: 'stop', prompt_eval_count: 6 });
    expect(server.questions()).toMatchObject([{ path: '/api/chat', question: 'How is the sea?', system: 'Be brief.' }]);
  });

  it('loads a model on purpose, and lists what is there and what is loaded', async () => {
    const get = async (path: string) => (await fetch(server.url + path)).json();
    expect(await get('/api/ps')).toEqual({ models: [] });
    expect(await asOllama({ messages: [] })).toMatchObject([{ done: true, done_reason: 'load' }]);
    expect(await get('/api/ps')).toMatchObject({ models: [{ name: 'small:8b', context_length: 16_384 }] });
    expect(await get('/api/tags')).toMatchObject({ models: [{ name: 'small:8b' }, { name: 'tiny:1b' }] });
    const facts = await (await ask('/api/show', { model: 'small:8b' })).json();
    expect(facts).toMatchObject({ model_info: { 'stand.context_length': 40_960 }, capabilities: ['completion', 'thinking'] });
    expect(server.questions()).toEqual([]);
  });

  it('knows two words that cannot stand together, which a program that imitates it does not', async () => {
    const show = async () => {
      const res = await ask('/api/show', { model: 'x:cloud:local' });
      return [res.status, await res.json()];
    };
    expect(await show()).toEqual([400, { error: 'use either :local or :cloud, not both' }]);
    server.habit = 'imitates';
    expect(await show()).toEqual([404, { error: "model 'x:cloud' not found" }]);
  });

  it('refuses what does not fit, and a model that is not there', async () => {
    server.context = 5;
    const tooLong = await ask('/api/chat', { model: 'small:8b', messages });
    expect([tooLong.status, await tooLong.json()]).toEqual([400, { error: expect.stringContaining('longer than the context') }]);
    const unknown = await ask('/api/chat', { model: 'nope', messages });
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: "model 'nope' not found" }]);
    const both = await ask('/api/chat', { model: 'x:cloud:local', messages });
    expect([both.status, await both.json()]).toEqual([400, { error: 'use either :local or :cloud, not both' }]);
  });
});

describe('the way of everybody else', () => {
  it('answers in events, with the usage behind the end', async () => {
    const events = await asOthers();
    expect(events.at(-1)).toBe('data: [DONE]');
    expect(JSON.parse(events.at(-2)!.slice(6))).toMatchObject({ choices: [], usage: { prompt_tokens: 6 } });
    expect(events[0]).toContain('"content":null');
  });

  it('counts a question without answering it, and in its own way', async () => {
    server.countsTimes = 2;
    const res = await ask('/v1/chat/completions/input_tokens', { model: 'small:8b', messages });
    expect(await res.json()).toMatchObject({ input_tokens: 12 });
    expect(JSON.parse((await asOthers()).at(-2)!.slice(6))).toMatchObject({ usage: { prompt_tokens: 12 } });
  });

  it('wants its key, and repeats a wrong one like some services do', async () => {
    server.key = 'right-key-1234';
    const res = await ask('/v1/chat/completions', { model: 'small:8b', messages }, { Authorization: 'Bearer wrong-key-5678' });
    expect([res.status, await res.text()]).toEqual([401, expect.stringContaining('wrong-key-5678')]);
  });
});

describe('its habits', () => {
  it('end an answer in every wrong way', async () => {
    server.habit = 'breaks-off';
    await expect(asOllama()).rejects.toThrow();
    server.habit = 'ends-early';
    expect((await asOllama()).some(({ done }) => done)).toBe(false);
    server.habit = 'error-inside';
    expect((await asOllama()).at(-1)).toHaveProperty('error');
    const events = await asOthers();
    expect(events.at(-2)).toContain('"error"');
    expect(events.at(-1)).toBe('data: [DONE]');
  });

  it('put thinking into the text, with and without the first mark', async () => {
    const said = async () => (await asOllama()).map((line) => line.message!.content).join('');
    server.habit = 'thinks-in-text';
    expect(await said()).toMatch(/^<think>\nLet me think about it\.\n<\/think>\n\nThe sea/);
    server.habit = 'thinks-unmarked';
    expect(await said()).toMatch(/^Let me think about it\.\n<\/think>\n\nThe sea/);
  });

  it('refuse in the numbers of a web server', async () => {
    const statusOf = async (habit: StandInChat['habit'], body: object = {}) => {
      server.habit = habit;
      return (await ask('/v1/chat/completions', { model: 'small:8b', messages, ...body })).status;
    };
    expect(await statusOf('no-credit')).toBe(402);
    expect(await statusOf('wants-pause')).toBe(429);
    expect(await statusOf('busy')).toBe(503);
    expect(await statusOf('refuses-fields')).toBe(200);
    expect(await statusOf('refuses-fields', { reasoning_effort: 'low' })).toBe(400);
  });

  it('answer to nothing while a model is being loaded, and then to everything', async () => {
    server.habit = 'still-loads';
    server.loadMs = 200;
    const status = async () => (await ask('/v1/chat/completions', { model: 'small:8b', messages })).status;
    expect([await status(), (await fetch(`${server.url}/v1/models`)).status]).toEqual([503, 503]);
    await expect.poll(status).toBe(200);
  });

  it('take the question and hang up, or say what a test wants to hear', async () => {
    server.refuses = ({ question }) => (question.includes('sea') ? { status: 418, body: { error: 'No.' }, headers: { 'Retry-After': '9' } } : null);
    const res = await ask('/v1/chat/completions', { model: 'small:8b', messages });
    expect([res.status, await res.json(), res.headers.get('retry-after')]).toEqual([418, { error: 'No.' }, '9']);
    server.refuses = null;
    server.habit = 'hangs-up';
    await expect(asOthers()).rejects.toThrow();
  });

  it('notice when the other side goes away', async () => {
    server.pieceMs = 30;
    const stop = new AbortController();
    const body = JSON.stringify({ model: 'small:8b', messages });
    const res = await fetch(`${server.url}/api/chat`, { method: 'POST', body, signal: stop.signal });
    await res.body!.getReader().read();
    stop.abort();
    await expect.poll(() => server.asked.at(-1)!.wasStopped).toBe(true);
  });
});
