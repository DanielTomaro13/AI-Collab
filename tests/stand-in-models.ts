import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

/** One tool call that the "model" makes before it answers. */
export interface ScriptedCall {
  name: string;
  args: unknown;
  /** The group that the tool belongs to, for a program that offers tools in groups. */
  namespace?: string;
}

/** What the "model" calls first. A function decides by what it was told, for turns that run side by side. */
export type Calls = ScriptedCall | ScriptedCall[] | null | ((told: string) => ScriptedCall[]);

/** What the "model" answers in the end. A function gets what the program told it, and what came back from its calls. */
export type Says = string | ((told: string, results: string[]) => string);

/** What the "model" calls next, each time that something came back. `results`: everything that has come so far. */
export type NextCalls = (results: string[]) => ScriptedCall[];

type Json = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
/** The pieces in which a model sends its answer. */
const pieces = (answer: string): string[] => answer.match(/[^]{1,700}/gu) ?? [''];
/** Every text in a request, whatever it is packed into. */
const textsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
/** What every web search finds. */
export const FOUND = { url: 'https://example.com/lts', says: 'Version 24 is current. [[1]](https://example.com/lts)' };

/**
 * Speaks enough of the protocols of Claude, Grok and Codex to play the model for the real programs,
 * on this computer only. With a script it asks for those tool calls, all at once or one after the other,
 * and keeps what came back. Grok up to version 1 uses chat completions, and since version 2 responses, as Codex does.
 * Both have the web searched in a request of its own, which offers nothing but the search.
 */
export async function startStandInModels() {
  let script: (told: string) => ScriptedCall[] = () => [];
  let goesOn: NextCalls | null = null;
  let says: Says = 'Finished.';
  let told: string[] = [];
  let results: string[] = [];
  let offered: string[] = [];
  let searches: Array<{ asked: string; tools: string[] }> = [];
  let count = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body: Json = {};
      try {
        body = JSON.parse((req.headers['content-encoding'] === 'zstd' ? zlib.zstdDecompressSync(raw) : raw).toString('utf8')) as Json;
      } catch {
        // Requests without a body.
      }
      const url = req.url ?? '';
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const events = (all: Json[], end = '') => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of all) {
          res.write(`${event.type ? `event: ${text(event.type)}\n` : ''}data: ${JSON.stringify(event)}\n\n`);
        }
        res.end(end);
      };
      const id = `call_${(count += 1)}`;
      let answer = typeof says === 'string' ? says : '';
      /** Its place in the script, because programs may hand the results back in another order. */
      const places = (callId: unknown): number[] => text(callId).split('_').slice(-2).map(Number);
      const inOrder = (a: { id: unknown }, b: { id: unknown }): number => {
        const [[askA = 0, a1 = 0], [askB = 0, b1 = 0]] = [places(a.id), places(b.id)];
        return askA - askB || a1 - b1;
      };
      // Codex describes its tools beside the messages for some models.
      const described = list(body.input).filter((item) => item.type === 'additional_tools').flatMap((item) => list(item.tools));
      const names = [...list(body.tools), ...described].flatMap((tool) =>
        tool.type === 'namespace'
          ? list(tool.tools).map((inner) => `${text(tool.name)}/${text(inner.name)}`)
          : [text(((tool.function as Json | undefined) ?? tool).name ?? tool.type)],
      );
      /** The calls to make now, or none once their results are back. */
      const next = (back: Array<{ id: unknown; value: unknown }>): Array<ScriptedCall & { id: string }> => {
        const now = textsIn(body).join('\n');
        told.push(now);
        // Grok asks for a title of the conversation on the side.
        if (names.includes('session_title')) return [];
        const came = back.sort(inOrder).map(({ value }) => text(value));
        // What is asked on the side offers no tools.
        const calls = goesOn ? (names.length > 0 ? goesOn(came) : []) : script(now);
        if (names.length > 0 || calls.length > 0) offered = names;
        if (came.length > 0) results = came;
        if (typeof says === 'function') answer = says(now, came);
        return goesOn || back.length === 0 ? calls.map((call, i) => ({ ...call, id: `${id}_${i}` })) : [];
      };

      if (url.includes('/v1/messages') && !url.includes('count_tokens')) {
        const back = list(body.messages).flatMap((m) => list(m.content)).filter((part) => part.type === 'tool_result');
        const calls = next(back.map((part) => ({ id: part.tool_use_id, value: part.content })));
        const blocks =
          calls.length > 0
            ? calls.map((call) => ({
                block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
                deltas: [{ type: 'input_json_delta', partial_json: JSON.stringify(call.args) }],
              }))
            : [{ block: { type: 'text', text: '' }, deltas: pieces(answer).map((piece) => ({ type: 'text_delta', text: piece })) }];
        const message = { id: `msg_${count}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null };
        if (!body.stream) {
          json(200, { ...message, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 3 } });
          return;
        }
        events([
          { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
          ...blocks.flatMap(({ block, deltas }, index) => [
            { type: 'content_block_start', index, content_block: block },
            ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
            { type: 'content_block_stop', index },
          ]),
          { type: 'message_delta', delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
          { type: 'message_stop' },
        ]);
      } else if (url.includes('/chat/completions')) {
        const calls = next(list(body.messages).filter((m) => m.role === 'tool').map((m) => ({ id: m.tool_call_id, value: m.content })));
        const chunk = (delta: Json, finish: string | null) => ({
          id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }],
        });
        const toolCalls = calls.map((call, index) => ({
          index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
        }));
        events(
          [
            ...(toolCalls.length > 0
              ? [chunk({ role: 'assistant', tool_calls: toolCalls }, null)]
              : pieces(answer).map((content) => chunk({ role: 'assistant', content }, null))),
            { ...chunk({}, toolCalls.length > 0 ? 'tool_calls' : 'stop'), usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
          ],
          'data: [DONE]\n\n',
        );
      } else if (url.includes('/responses') && !body.stream && list(body.tools).some((tool) => /^web_search/.test(text(tool.type)))) {
        told.push(textsIn(body).join('\n'));
        searches.push({ asked: text(body.input), tools: names });
        const annotations = [{ type: 'url_citation', url: FOUND.url, title: 'Versions', start_index: 23, end_index: 53 }];
        json(200, {
          id: `resp_${count}`, object: 'response', created_at: 1, model: body.model, status: 'completed',
          output: [
            { type: 'web_search_call', id: `ws_${count}`, status: 'completed', action: { type: 'search', query: 'versions' } },
            { type: 'message', id: `msg_${count}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: FOUND.says, annotations }] },
          ],
          usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 },
        });
      } else if (url.includes('/responses')) {
        const calls = next(list(body.input).filter((i) => /_output$/.test(text(i.type))).map((i) => ({ id: i.call_id, value: i.output })));
        const items: Json[] =
          calls.length > 0
            ? calls.map((call) =>
                typeof call.args === 'string'
                  ? { type: 'custom_tool_call', call_id: call.id, name: call.name, input: call.args }
                  : { type: 'function_call', id: `fc_${call.id}`, call_id: call.id, ...(call.namespace ? { namespace: call.namespace } : {}), name: call.name, arguments: JSON.stringify(call.args), status: 'completed' },
              )
            : [{ type: 'message', id: `msg_${count}`, role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: answer, annotations: [] }] }];
        const usage = { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 };
        const response = { id: `resp_${count}`, object: 'response', created_at: 1, model: body.model };
        const all: Json[] = [
          { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
          ...items.flatMap((item, output_index) => [
            { type: 'response.output_item.added', output_index, item: item.type === 'message' ? { ...item, status: 'in_progress', content: [] } : item },
            ...(item.type === 'message'
              ? pieces(answer).map((delta) => ({ type: 'response.output_text.delta', item_id: item.id, output_index, content_index: 0, delta }))
              : []),
            { type: 'response.output_item.done', output_index, item },
          ]),
          { type: 'response.completed', response: { ...response, status: 'completed', output: items, usage } },
        ];
        events(all.map((event, sequence_number) => ({ ...event, sequence_number })));
      } else if (url.includes('/models') && url.includes('/v1/')) {
        json(200, { object: 'list', data: ['grok-4.5', 'grok-4.6'].map((model) => ({ id: model, object: 'model' })) });
      } else {
        json(404, { error: { message: 'The stand-in has no such page.' } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const begin = (answer: Says) => {
    goesOn = null;
    says = answer;
    told = [];
    results = [];
    offered = [];
    searches = [];
  };

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** From now on: the tool calls that come first, and the answer after them. */
    play(calls: Calls, answer: Says = 'Finished.') {
      begin(answer);
      script = typeof calls === 'function' ? calls : () => (calls === null ? [] : [calls].flat());
    },
    /** From now on: one call after the other. The answer comes when there is none any more. */
    playOn(next: NextCalls, answer: Says = 'Finished.') {
      begin(answer);
      goesOn = next;
    },
    /** The tools that the program last described to its model. */
    get offered() {
      return offered;
    },
    /** Each web search that the program had done, with the tools that it offered for that. */
    get searches() {
      return searches;
    },
    /** Everything that the program sent to the model, as plain text. */
    get told() {
      return told.join('\n');
    },
    /** What the program told the model about each tool call. */
    get results() {
      return results;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
