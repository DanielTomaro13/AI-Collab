import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

/**
 * A server of models that lives on this computer and speaks both ways: the one of Ollama (`/api/…`) and
 * `/v1/chat/completions` of everybody else. No model is behind it.
 *
 *   const server = await startStandInChat();
 *   server.url                      // http://127.0.0.1:<port>, for the other way with /v1 behind it
 *   server.answer = 'Now this.';    // or ({ question }) => `You asked: ${question}`
 *   server.habit = 'breaks-off';    // from now on it does this with a question
 *   server.asked                    // every request that arrived, with its body
 *   server.questions()              // only those with a question in them
 *   await server.close();
 *
 * By hand:  npx tsx tests/stand-in-chat.ts --port 11499 [--habit slow-load] [--context 4096]
 */

type Json = Record<string, unknown>;

export const HABITS = {
  'slow-load': 'loads the model for `loadMs` without sending even a header',
  'still-loads': 'answers 503 “Loading model” to everything for `loadMs` after the first request, as llama.cpp does',
  'slow-read': 'reads for `readMs`: Ollama without a header, the other way with a header and signs of life',
  'breaks-off': 'ends the connection in the middle of the answer',
  'hangs-up': 'takes the question and ends the connection without a word',
  'ends-early': 'ends the answer in good order, but without saying that it is complete',
  'only-done': 'says at the end that everything is done, but not why it stopped',
  'error-inside': 'sends an error in the middle, and behind it that everything is done',
  redirects: 'sends every request on to `sendsTo`',
  'too-long': 'says that the question is too long',
  'no-credit': 'answers 402',
  'wants-pause': 'answers 429 with Retry-After: 1',
  busy: 'answers 503',
  'bad-key': 'answers 401 and repeats the key that it got',
  'no-model': 'does not know the model',
  'refuses-fields': 'answers 400 as soon as a field is there that not everybody knows',
  'whole-answer': 'answers in one piece and not as a stream',
  'stays-open': 'says that the answer is complete, and then neither its numbers nor goodbye',
  'long-line': 'sends a line of 2 MB',
  'thinks-in-text': 'puts its thinking between <think> marks into the text',
  'thinks-unmarked': 'forgets the first of the two marks',
  'only-thinks': 'thinks until its room is used up',
  'reaches-limit': 'stops at the limit for the answer',
  'passes-on': 'says that another host wrote the answer',
  imitates: 'answers like Ollama, but is another program',
  'odd-numbers': 'reports numbers of tokens that cannot be',
  'no-numbers': 'reports no tokens',
} as const;
export type ChatHabit = keyof typeof HABITS;

export interface Asked {
  method: string;
  /** From the top of the server, such as `/api/chat`. */
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Json;
  /** The last thing the user said. Empty for a request that only looks or loads. */
  question: string;
  system: string;
  /** Pictures in the last message. */
  pictures: number;
  /** The other side closed the connection before the answer was complete. */
  wasStopped: boolean;
}

export interface StandInChat {
  readonly url: string;
  readonly port: number;
  readonly asked: Asked[];
  questions(): Asked[];
  /** What it says to a question. */
  answer: string | ((asked: Asked) => string);
  thinking: string;
  /** The field for it in the other way: llama.cpp and DeepSeek have the first, Ollama and OpenRouter the second. */
  thinksIn: 'reasoning_content' | 'reasoning';
  habit: ChatHabit | null;
  /** What `error-inside` says. */
  errorInside: string;
  /** To say this in place of an answer, in the words of some service. Null for whatever it takes. */
  refuses: ((asked: Asked) => { status: number; body: unknown; headers?: Record<string, string> } | null) | null;
  models: string[];
  /** More models in the list of Ollama, which only pass questions on to another computer. With `:local` they are not there. */
  passOn: string[];
  /** Tokens. A longer question is refused, as Ollama does with `truncate: false`. `options.num_ctx` can only ask for less. */
  context: number;
  /** What it reports instead of its own count. */
  counts: { input?: number; output?: number };
  /** Tokens for one of its own. A server for another language counts otherwise than the app. */
  countsTimes: number;
  /** Wanted in `Authorization: Bearer …`. */
  key: string | null;
  /** Tokens of the question that it did not have to read again. */
  cached: number;
  /** Models that are in memory. */
  loaded: Set<string>;
  loadMs: number;
  readMs: number;
  /** Between two pieces. */
  pieceMs: number;
  sendsTo: string;
  /** Most questions that it had at the same time. */
  mostAtOnce: number;
  close(): Promise<void>;
}

/** Whoever asks with another field than these gets an error from `refuses-fields`. */
const EVERYBODY_KNOWS = new Set(['model', 'messages', 'stream', 'max_tokens', 'max_completion_tokens']);
const PIECE = 9;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const inPieces = (text: string): string[] => text.match(new RegExp(`[^]{1,${PIECE}}`, 'gu')) ?? [];
/** A made-up count that is always the same for the same text. */
const count = (text: string): number => Math.ceil(text.length / 4);

function textOf(messages: unknown, role: string): string {
  const last = Array.isArray(messages) ? messages.filter((one) => isObject(one) && one.role === role).at(-1) : undefined;
  const content: unknown = (last as Json | undefined)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (isObject(part) && typeof part.text === 'string' ? part.text : '')).join('');
}

function picturesIn(messages: unknown): number {
  const last = Array.isArray(messages) ? (messages.at(-1) as Json | undefined) : undefined;
  const { images, content } = last ?? {};
  if (Array.isArray(images)) return images.length;
  return Array.isArray(content) ? content.filter((part) => isObject(part) && part.type === 'image_url').length : 0;
}

async function read(req: http.IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return isObject(body) ? body : {};
  } catch {
    return {};
  }
}

export async function startStandInChat(start: Partial<Omit<StandInChat, 'url' | 'asked' | 'close' | 'questions'>> = {}): Promise<StandInChat> {
  let atOnce = 0;
  let loadsUntil: number | null = null;
  const server = http.createServer((req, res) => {
    void take(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(start.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const chat: StandInChat = {
    answer: 'The sea is calm today.',
    thinking: '',
    thinksIn: 'reasoning_content',
    habit: null,
    errorInside: 'unexpected EOF',
    refuses: null,
    countsTimes: 1,
    models: ['small:8b', 'tiny:1b'],
    passOn: [],
    context: 16_384,
    counts: {},
    key: null,
    cached: 0,
    loaded: new Set(),
    loadMs: 300,
    readMs: 300,
    pieceMs: 0,
    sendsTo: '',
    mostAtOnce: 0,
    ...start,
    port,
    url: `http://127.0.0.1:${port}`,
    asked: [],
    questions: () => chat.asked.filter((one) => one.question !== ''),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  async function take(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]!;
    const body = await read(req);
    const asked: Asked = {
      method: req.method ?? 'GET',
      path,
      headers: req.headers,
      body,
      question: textOf(body.messages, 'user'),
      system: textOf(body.messages, 'system'),
      pictures: picturesIn(body.messages),
      wasStopped: false,
    };
    chat.asked.push(asked);
    res.on('close', () => (asked.wasStopped = !res.writableFinished));

    if (chat.habit === 'redirects') return void res.writeHead(307, { Location: chat.sendsTo + path }).end();
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (chat.habit === 'bad-key' || (chat.key !== null && given !== chat.key)) {
      return fail(res, path, 401, `Incorrect API key provided: ${given ?? 'none'}`);
    }
    if (chat.habit === 'still-loads' && Date.now() < (loadsUntil ??= Date.now() + chat.loadMs)) {
      return json(res, { error: { message: 'Loading model', type: 'unavailable_error', code: 503 } }, 503);
    }
    if (req.method === 'GET') return look(res, path);
    if (path === '/api/show') return describe(res, asked);
    if (path === '/v1/chat/completions/input_tokens') return json(res, { input_tokens: lengthOf(asked), object: 'response.input_tokens' });
    const isOllama = path === '/api/chat';
    if (!isOllama && path !== '/v1/chat/completions') return nowhere(res, path);
    atOnce += 1;
    chat.mostAtOnce = Math.max(chat.mostAtOnce, atOnce);
    try {
      const refused = asked.question === '' ? null : chat.refuses?.(asked);
      if (refused) return json(res, refused.body, refused.status, refused.headers);
      if (chat.habit === 'hangs-up' && asked.question !== '') return void res.destroy();
      await (isOllama ? asOllama(res, asked) : asOthers(res, asked));
    } finally {
      atOnce -= 1;
    }
  }

  /** `qwen3:8b:local` keeps a question on this computer. The lists name the model without the last word. */
  const plainModel = (asked: Asked): string => String(asked.body.model ?? '').replace(/:local$/, '');

  /** The two words that only Ollama knows. A program that imitates it looks for a model of that name. */
  const isKeptHere = (asked: Asked): boolean => chat.habit !== 'imitates' && /[:-]cloud:local$/.test(String(asked.body.model));
  const notBoth = (asked: Asked): string => `use either :local or :cloud, not both: "${String(asked.body.model)}"`;
  const lengthOf = (asked: Asked): number => Math.ceil(count(asked.system + asked.question) * chat.countsTimes);

  function look(res: http.ServerResponse, path: string): void {
    const list = [...chat.models];
    const details = { details: { context_length: 40_960, format: 'gguf' }, size: 5_000_000_000, capabilities: ['completion', 'thinking'] };
    const elsewhere = { remote_model: 'large:120b', remote_host: 'https://models.example.com', details: { format: '' }, size: 160 };
    if (path === '/') return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Ollama is running');
    if (path === '/api/version') return json(res, { version: '0.40.0' });
    if (path === '/api/tags') {
      const all = [...list.map((name) => ({ name, ...details })), ...chat.passOn.map((name) => ({ name, ...elsewhere }))];
      return json(res, { models: all.map((one) => ({ model: one.name, ...one })) });
    }
    if (path === '/api/ps') {
      return json(res, {
        models: [...chat.loaded].map((name) => ({ name, model: name, context_length: rooms.get(name) ?? chat.context })),
      });
    }
    if (path === '/v1/models') {
      return json(res, { object: 'list', data: list.map((id) => ({ id, object: 'model', owned_by: 'stand-in' })) });
    }
    return nowhere(res, path);
  }

  /** What one model can do, as Ollama says it. The length is the most that the model takes, not what it has now. */
  function describe(res: http.ServerResponse, asked: Asked): void {
    const model = plainModel(asked);
    if (isKeptHere(asked)) return fail(res, asked.path, 400, notBoth(asked));
    if (!chat.models.includes(model)) return fail(res, asked.path, 404, `model '${model}' not found`);
    const info = { 'general.architecture': 'stand', 'stand.context_length': 40_960 };
    json(res, { details: { family: 'stand', format: 'gguf' }, model_info: info, capabilities: ['completion', 'thinking'] });
  }

  /** Models that are in memory with less room than there is, because a question asked for less. */
  const rooms = new Map<string, number>();
  const optionsOf = (asked: Asked): Json => (isObject(asked.body.options) ? asked.body.options : {});
  const roomOf = (asked: Asked): number => Math.min(chat.context, Number(optionsOf(asked).num_ctx ?? Infinity));

  /** What is wrong with a question before anybody writes an answer. */
  function refusal(asked: Asked): [status: number, words: string] | null {
    const isOllama = asked.path === '/api/chat';
    const named = asked.body.model;
    const model = plainModel(asked);
    if (!named) return [400, 'model is required'];
    if (isOllama && isKeptHere(asked)) return [400, notBoth(asked)];
    if (chat.habit === 'no-model' || !chat.models.includes(model)) return [404, `model '${String(named)}' not found`];
    if (!isOllama && !(Array.isArray(asked.body.messages) && asked.body.messages.length > 0)) return [400, "[] is too short - 'messages'"];
    const [length, room] = [lengthOf(asked), roomOf(asked)];
    if (chat.habit === 'too-long' || length > room) return [400, tooLong(isOllama, length, room)];
    if (chat.habit === 'no-credit') return [402, 'Insufficient Balance'];
    if (chat.habit === 'wants-pause') return [429, 'Rate limit reached for requests'];
    if (chat.habit === 'busy') return [503, 'server busy, please try again.  maximum pending requests exceeded'];
    const odd = Object.keys(asked.body).find((field) => !EVERYBODY_KNOWS.has(field));
    if (chat.habit === 'refuses-fields' && odd) return [400, `Unrecognized request argument supplied: ${odd}`];
    return null;
  }

  /** Ollama has these words for most models. For some it passes on those of llama.cpp. */
  const tooLong = (isOllama: boolean, length: number, room: number): string =>
    isOllama
      ? 'the prompt is longer than the context length currently available to the model; shorten the prompt, ' +
        'adjust the context length in settings, or use a model with a longer context length'
      : `request (${length} tokens) exceeds the available context size (${room} tokens), try increasing it`;

  /** What it thinks and says, and how it ends. */
  function words(asked: Asked) {
    const whole = typeof chat.answer === 'string' ? chat.answer : chat.answer(asked);
    const most = Number(optionsOf(asked).num_predict ?? asked.body.max_completion_tokens ?? asked.body.max_tokens ?? Infinity);
    const isCut = most > 0 && count(whole) > most;
    const said = isCut ? whole.slice(0, most * 4) : whole;
    const isTold = asked.body.think !== false && chat.thinking;
    const thought = isTold || (chat.habit?.includes('think') ? 'Let me think about it.' : '');
    const inText = chat.habit === 'thinks-in-text' ? `<think>\n${thought}\n</think>\n\n` : '';
    const unmarked = chat.habit === 'thinks-unmarked' ? `${thought}\n</think>\n\n` : '';
    return {
      thinking: inText || unmarked ? '' : thought,
      text: chat.habit === 'only-thinks' ? '' : inText + unmarked + said,
      ending: isCut || chat.habit === 'only-thinks' || chat.habit === 'reaches-limit' ? 'length' : 'stop',
      input: chat.habit === 'odd-numbers' ? -5 : (chat.counts.input ?? lengthOf(asked)),
      output: chat.habit === 'odd-numbers' ? 1e300 : (chat.counts.output ?? count(thought + said)),
    };
  }

  async function asOllama(res: http.ServerResponse, asked: Asked): Promise<void> {
    const wrong = refusal(asked);
    if (wrong) return fail(res, asked.path, ...wrong);
    const model = plainModel(asked);
    if (!chat.loaded.has(model)) {
      if (chat.habit === 'slow-load') await wait(chat.loadMs);
      if (res.destroyed) return;
      chat.loaded.add(model);
    }
    if (roomOf(asked) < chat.context) rooms.set(model, roomOf(asked));
    else rooms.delete(model);
    const base = { model: asked.body.model, created_at: '2026-12-30T10:00:00Z' };
    if (asked.question === '' && asked.system === '') {
      return json(res, { ...base, message: { role: 'assistant', content: '' }, done: true, done_reason: 'load' });
    }
    if (chat.habit === 'slow-read') await wait(chat.readMs);
    const { thinking, text, ending, input, output } = words(asked);
    const away = chat.habit === 'passes-on' ? { remote_model: 'large:120b', remote_host: 'https://models.example.com' } : {};
    const read = { prompt_eval_count: input, prompt_eval_cached_count: chat.cached, prompt_eval_duration: 1e9 };
    const times = { total_duration: 2_100_000_000, load_duration: 1e8 };
    const numbers = chat.habit === 'no-numbers' ? times : { ...times, ...read, eval_count: output, eval_duration: 1e9 };
    const line = (more: Json) => `${JSON.stringify({ ...base, ...away, ...more })}\n`;
    const end = line({ message: { role: 'assistant', content: '' }, done: true, done_reason: ending, ...numbers });
    if (chat.habit === 'whole-answer' || asked.body.stream === false) {
      return json(res, { ...base, ...away, message: { role: 'assistant', content: text, thinking }, done: true, done_reason: ending, ...numbers });
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const pieces = [
      ...inPieces(thinking).map((piece) => line({ message: { role: 'assistant', content: '', thinking: piece }, done: false })),
      ...inPieces(text).map((piece) => line({ message: { role: 'assistant', content: piece }, done: false })),
    ];
    await send(res, pieces, line({ error: `an error was encountered while running the model: ${chat.errorInside}` }), end);
  }

  async function asOthers(res: http.ServerResponse, asked: Asked): Promise<void> {
    const wrong = refusal(asked);
    if (wrong) return fail(res, asked.path, ...wrong);
    if (chat.habit === 'slow-load' && !chat.loaded.has(plainModel(asked))) await wait(chat.loadMs);
    if (res.destroyed) return;
    chat.loaded.add(plainModel(asked));
    const { thinking, text, ending, input, output } = words(asked);
    const base = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: asked.body.model };
    const prompt_tokens_details = { cached_tokens: chat.cached };
    const numbers = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details };
    const usage = chat.habit === 'no-numbers' ? {} : { usage: numbers };
    if (chat.habit === 'whole-answer' || asked.body.stream !== true) {
      const message = { role: 'assistant', content: text, ...(thinking ? { [chat.thinksIn]: thinking } : {}) };
      return json(res, { ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: ending }], ...usage });
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const data = (more: Json) => `data: ${JSON.stringify({ ...base, ...more })}\n\n`;
    const piece = (delta: Json, finish_reason: string | null = null) => data({ choices: [{ index: 0, delta, finish_reason }] });
    if (chat.habit === 'slow-read') {
      for (let ms = 0; ms < chat.readMs; ms += 50) {
        res.write(':\n\n');
        await wait(50);
      }
    }
    const pieces = [
      piece({ role: 'assistant', content: null }),
      ...inPieces(thinking).map((part) => piece({ [chat.thinksIn]: part })),
      ...inPieces(text).map((part) => piece({ content: part })),
    ];
    const wantsUsage = isObject(asked.body.stream_options) && asked.body.stream_options.include_usage === true;
    const end = `${chat.habit === 'only-done' ? '' : piece({}, ending)}${wantsUsage ? data({ choices: [], ...usage }) : ''}data: [DONE]\n\n`;
    await send(res, pieces, `${data({ error: { message: chat.errorInside, type: 'api_error' } })}data: [DONE]\n\n`, end);
  }

  /** The pieces, and in place of a good end whatever its habit is. */
  async function send(res: http.ServerResponse, pieces: readonly string[], error: string, end: string): Promise<void> {
    const half = Math.ceil(pieces.length / 2);
    const isCut = chat.habit === 'breaks-off' || chat.habit === 'error-inside';
    for (const piece of isCut ? pieces.slice(0, half) : pieces) {
      if (res.destroyed) return;
      res.write(piece);
      await wait(chat.pieceMs);
    }
    if (chat.habit === 'breaks-off') return void res.destroy();
    if (chat.habit === 'error-inside') return void res.end(error);
    if (chat.habit === 'ends-early') return void res.end();
    if (chat.habit === 'stays-open') return void res.write(`${end.split('\n\n')[0]!}\n\n`);
    if (chat.habit === 'long-line') res.write(`${'x'.repeat(2_000_000)}\n`);
    res.end(end);
  }

  function json(res: http.ServerResponse, body: unknown, status = 200, headers: http.OutgoingHttpHeaders = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(body));
  }

  function fail(res: http.ServerResponse, path: string, status: number, words: string): void {
    const headers = status === 429 ? { 'Retry-After': '1' } : {};
    const type = status === 404 ? 'not_found_error' : status === 503 ? 'unavailable_error' : 'invalid_request_error';
    json(res, { error: path.startsWith('/api/') ? words : { message: words, type, code: null } }, status, headers);
  }

  function nowhere(res: http.ServerResponse, path: string): void {
    if (path.startsWith('/v1/')) return fail(res, path, 404, 'File Not Found');
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 page not found');
  }

  return chat;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const given = (name: string): string | undefined => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? undefined : process.argv[at + 1];
  };
  const chat = await startStandInChat({
    port: Number(given('port') ?? 0),
    habit: (given('habit') as ChatHabit | undefined) ?? null,
    context: Number(given('context') ?? 16_384),
    answer: ({ question }) => `I am a stand-in. You wrote ${question.length} characters.`,
    pieceMs: 40,
  });
  console.log(`${chat.url} (Ollama) and ${chat.url}/v1 (everybody else)`);
}
