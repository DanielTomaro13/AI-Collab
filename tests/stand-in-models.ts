import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

/** One tool call that the "model" makes before it answers. */
export interface ScriptedCall {
  name: string;
  args: unknown;
}

type Json = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
/** The pieces in which a model sends its answer. */
const pieces = (answer: string): string[] => answer.match(/[^]{1,700}/gu) ?? [''];
/** Every text in a request, whatever it is packed into. */
const textsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);

/**
 * Speaks enough of the protocols of Claude, Grok and Codex to play the model for the real programs,
 * on this computer only. With a script it asks for one tool call and keeps what came back.
 */
export async function startStandInModels() {
  let script: ScriptedCall | null = null;
  let answer = 'Finished.';
  let told: string[] = [];
  let results: string[] = [];
  let offered: string[] = [];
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
      const names = list(body.tools).map((tool) => text(((tool.function as Json | undefined) ?? tool).name ?? tool.type));
      /** The call to make now, or null once its result is back. */
      const next = (back: unknown[]): ScriptedCall | null => {
        told.push(textsIn(body).join('\n'));
        if (names.length > 0 || script) offered = names;
        if (back.length > 0) results = back.map(text);
        return script && back.length === 0 ? script : null;
      };

      if (url.includes('/v1/messages') && !url.includes('count_tokens')) {
        const back = list(body.messages).flatMap((m) => list(m.content)).filter((part) => part.type === 'tool_result');
        const call = next(back.map((part) => part.content));
        const block = call
          ? { type: 'tool_use', id, name: call.name, input: {} }
          : { type: 'text', text: '' };
        const deltas = call
          ? [{ type: 'input_json_delta', partial_json: JSON.stringify(call.args) }]
          : pieces(answer).map((piece) => ({ type: 'text_delta', text: piece }));
        const message = { id: `msg_${count}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null };
        if (!body.stream) {
          json(200, { ...message, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 3 } });
          return;
        }
        events([
          { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: block },
          ...deltas.map((delta) => ({ type: 'content_block_delta', index: 0, delta })),
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
          { type: 'message_stop' },
        ]);
      } else if (url.includes('/chat/completions')) {
        const call = next(list(body.messages).filter((m) => m.role === 'tool').map((m) => m.content));
        const chunk = (delta: Json, finish: string | null) => ({
          id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }],
        });
        const toolCall = call && { index: 0, id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } };
        events(
          [
            ...(toolCall
              ? [chunk({ role: 'assistant', tool_calls: [toolCall] }, null)]
              : pieces(answer).map((content) => chunk({ role: 'assistant', content }, null))),
            { ...chunk({}, toolCall ? 'tool_calls' : 'stop'), usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
          ],
          'data: [DONE]\n\n',
        );
      } else if (url.includes('/responses')) {
        const call = next(list(body.input).filter((i) => /_output$/.test(text(i.type))).map((i) => i.output));
        const item = call
          ? typeof call.args === 'string'
            ? { type: 'custom_tool_call', call_id: id, name: call.name, input: call.args }
            : { type: 'function_call', call_id: id, name: call.name, arguments: JSON.stringify(call.args) }
          : { type: 'message', id: `msg_${count}`, role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: answer }] };
        const usage = { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 };
        events([
          { type: 'response.created', response: { id: 'resp_1' } },
          { type: 'response.output_item.done', item },
          { type: 'response.completed', response: { id: 'resp_1', usage } },
        ]);
      } else if (url.includes('/models') && url.includes('/v1/')) {
        json(200, { object: 'list', data: ['grok-4.5', 'grok-4.6'].map((model) => ({ id: model, object: 'model' })) });
      } else {
        json(404, { error: { message: 'The stand-in has no such page.' } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** From now on: the tool call that comes first, and the answer after it. */
    play(call: ScriptedCall | null, says = 'Finished.') {
      script = call;
      answer = says;
      told = [];
      results = [];
      offered = [];
    },
    /** The tools that the program last described to its model. */
    get offered() {
      return offered;
    },
    /** Everything that the program sent to the model, as plain text. */
    get told() {
      return told.join('\n');
    },
    /** What the program told the model about the tool call. */
    get results() {
      return results;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
