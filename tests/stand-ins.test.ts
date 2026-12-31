import { afterEach, describe, expect, it } from 'vitest';
import { startStandInGemini } from './stand-in-gemini.js';
import { startStandInModels, type ScriptedCall } from './stand-in-models.js';

/** The stand-ins play their part for real programs on another computer, so here a few requests show that they keep to it. */

type Json = Record<string, any>;
const ANSWER = 'All of it is done.';
/** Two calls at once, then one, then the answer. */
const CALLS: ScriptedCall[][] = [[{ name: 'count', args: { n: 1 } }, { name: 'count', args: { n: 2 } }], [{ name: 'count', args: { n: 3 } }]];

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

async function ask(url: string, body: Json): Promise<Json[]> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const lines = (await res.text()).split('\n').filter((line) => line.startsWith('data: {'));
  return lines.map((line) => JSON.parse(line.slice(6)) as Json);
}

interface Wire {
  path: string;
  body(history: Json[]): Json;
  /** The calls that came, and what this program adds to the conversation when they are done, in another order. */
  read(events: Json[]): { calls: { id: string; n: number }[]; text: string };
  back(id: string, value: string): Json;
}

const WIRES: Record<string, Wire> = {
  Claude: {
    path: '/v1/messages',
    body: (history) => ({ model: 'm', stream: true, tools: [{ name: 'count' }], messages: [{ role: 'user', content: 'Hello' }, ...history] }),
    read: (events) => ({
      calls: events.flatMap(({ type, index, content_block: block }) =>
        type === 'content_block_start' && block.type === 'tool_use'
          ? [{ id: block.id as string, n: JSON.parse(events.find((e) => e.type === 'content_block_delta' && e.index === index)!.delta.partial_json).n as number }]
          : []),
      text: events.map((event) => event.delta?.text ?? '').join(''),
    }),
    back: (id, value) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: value }] }),
  },
  'Grok 1': {
    path: '/v1/chat/completions',
    body: (history) => ({ model: 'm', tools: [{ function: { name: 'count' } }], messages: [{ role: 'user', content: 'Hello' }, ...history] }),
    read: (events) => {
      const deltas = events.map((event) => event.choices[0].delta as Json);
      return {
        calls: deltas.flatMap(({ tool_calls: calls = [] }) => (calls as Json[]).map((call) => ({ id: call.id as string, n: JSON.parse(call.function.arguments).n as number }))),
        text: deltas.map(({ content = '' }) => content as string).join(''),
      };
    },
    back: (id, value) => ({ role: 'tool', tool_call_id: id, content: value }),
  },
  'Grok 2 and Codex': {
    path: '/v1/responses',
    body: (history) => ({ model: 'm', stream: true, tools: [{ name: 'count' }], input: [{ role: 'user', content: 'Hello' }, ...history] }),
    read: (events) => ({
      calls: events.flatMap(({ type, item }) =>
        type === 'response.output_item.done' && item.type === 'function_call' ? [{ id: item.call_id as string, n: JSON.parse(item.arguments).n as number }] : []),
      text: events.map(({ type, delta }) => (type === 'response.output_text.delta' ? delta : '')).join(''),
    }),
    back: (id, value) => ({ type: 'function_call_output', call_id: id, output: value }),
  },
};

describe('a stand-in that plays one call after the other', () => {
  it.each(Object.entries(WIRES))('gives the next one to %s when the results are back, in their order', async (_name, { path, body, read, back }) => {
    const models = await startStandInModels();
    closing.push(models.close);
    const came: string[][] = [];
    models.playOn((results) => {
      came.push(results);
      return CALLS[results.length === 0 ? 0 : results.length - 1] ?? [];
    }, ANSWER);
    let history: Json[] = [];
    for (const wanted of [[1, 2], [3]]) {
      const { calls } = read(await ask(models.url + path, body(history)));
      expect(calls.map(({ n }) => n)).toEqual(wanted);
      // A program may hand them back in any order.
      history = [...calls.map(({ id, n }) => back(id, `result ${n}`)), ...history];
    }
    expect(read(await ask(models.url + path, body(history)))).toEqual({ calls: [], text: ANSWER });
    expect(came).toEqual([[], ['result 1', 'result 2'], ['result 1', 'result 2', 'result 3']]);
    // What is asked on the side offers no tools, and so it gets no calls.
    expect(read(await ask(models.url + path, { ...body([]), tools: [] }))).toEqual({ calls: [], text: ANSWER });
  });

  it('gives the next one to Antigravity as well', async () => {
    const gemini = await startStandInGemini('the-marker');
    closing.push(gemini.close);
    gemini.playOn((results) => (results.length < 2 ? { name: 'count', args: { n: results.length + 1 } } : null), () => ANSWER);
    const contents: Json[] = [{ role: 'user', parts: [{ text: 'Hello the-marker' }] }];
    const turn = async () => {
      const [reply] = await ask(`${gemini.url}/v1/models/m:streamGenerateContent`, { contents, tools: [{ functionDeclarations: [{ name: 'count' }] }] });
      return reply!.candidates[0].content.parts[0] as Json;
    };
    for (const n of [1, 2]) {
      expect(await turn()).toEqual({ functionCall: { name: 'count', args: { n } } });
      contents.push({ role: 'user', parts: [{ functionResponse: { name: 'count', response: { output: `result ${n}` } } }] });
    }
    expect(await turn()).toEqual({ text: ANSWER });
    expect(gemini.results).toEqual(['{"output":"result 1"}', '{"output":"result 2"}']);
  });
});
