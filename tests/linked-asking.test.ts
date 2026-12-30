import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { roomFor, tokensOf } from '../src/server/linked/fit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi, Thinks } from '../src/server/linked/types.js';
import type { AdapterTurnRequest, AttachmentRecord } from '../src/shared/types.js';
import { KINDS, listenTo, openDesk, requestTo, type Desk, type Told } from './asking-harness.js';
import type { LinkedInput } from './linked-harness.js';
import { startStandInChat, type Asked, type ChatHabit, type StandInChat } from './stand-in-chat.js';

const KEY = 'example-key-0123456789';
const ANSWER = 'The sea is calm today.';

let server: StandInChat;
let desk: Desk;
beforeEach(async () => {
  server = await startStandInChat({ answer: ANSWER });
  desk = openDesk();
});
afterEach(async () => {
  desk.close();
  await server.close();
});

type Kind = keyof typeof KINDS;
const link = (kind: Kind, settings: LinkedInput['settings'] = {}, more: Partial<LinkedInput> = {}): LinkedAi => {
  const input: LinkedInput = { ...KINDS[kind], ...more, settings: { ...KINDS[kind].settings, ...settings } };
  return desk.link(input, server.url + (input.speaks === 'ollama' ? '' : '/v1'), kind === 'company' ? KEY : undefined).ai;
};
const ask = (ai: LinkedAi, more: Partial<AdapterTurnRequest> = {}, adapter = desk.adapterOf(ai)): Promise<Told> =>
  listenTo(adapter.streamTurn(requestTo(ai, more)));
const bodyOf = (asked: Asked | undefined) => asked!.body;

describe('a question to Ollama', () => {
  it('goes out with everything that keeps it whole and on that computer', async () => {
    const ai = link('ollama');
    const told = await ask(ai);
    expect(told.done).toMatchObject({ fullText: ANSWER, thinking: '', usage: { inputTokens: 6, outputTokens: 6 } });
    expect(bodyOf(server.questions()[0])).toEqual({
      model: 'small:8b:local',
      stream: true,
      truncate: false,
      shift: false,
      think: false,
      options: { num_ctx: 16_384, num_predict: 4_096 },
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'How is the sea?' },
      ],
    });
    expect(told.events[0]).toEqual({ type: 'init', provider: ai.id, transport: 'linked', model: 'small:8b' });
    expect([told.text, told.error, told.costUsd]).toEqual([ANSWER, undefined, undefined]);
  });

  it('thinks with Deep where the model can and has room for it', async () => {
    server.thinking = 'Hm, let me see.';
    const ai = link('ollama');
    const told = await ask(ai, { quality: 'deep' });
    expect(told).toMatchObject({ thinking: 'Hm, let me see.', text: ANSWER, done: { thinking: 'Hm, let me see.' } });
    expect(bodyOf(server.questions()[0])).toMatchObject({ think: true, options: { num_predict: 8_192 } });
    await ask(link('ollama', { context: 8_192 }, { id: 'own:small00001', name: 'Small' }), { quality: 'deep' });
    expect(bodyOf(server.questions()[1])).toMatchObject({ think: false, options: { num_ctx: 8_192, num_predict: 2_048 } });
    await ask(link('ollama', { thinks: 'no' }, { id: 'own:plain00001', name: 'Plain' }), { quality: 'deep' });
    expect(bodyOf(server.questions()[2])).not.toHaveProperty('think');
  });

  it('loads the model first, once, and says so', async () => {
    server.habit = 'slow-load';
    const ai = link('ollama');
    const adapter = desk.adapterOf(ai);
    expect((await ask(ai, {}, adapter)).stages).toEqual(['loading', 'reading']);
    expect(server.asked.map(({ path: at }) => at)).toEqual(['/api/show', '/api/ps', '/api/chat', '/api/chat']);
    expect(bodyOf(server.asked[2])).toMatchObject({ model: 'small:8b:local', messages: [], options: { num_ctx: 16_384, num_predict: 4_096 } });
    expect((await ask(ai, {}, adapter)).stages).toEqual(['reading']);
    // It is in memory with another size, so it would be loaded again.
    server.context = 32_768;
    expect((await ask(ai, {}, adapter)).stages).toEqual(['loading', 'reading']);
  });

  it('is never sent to a program that only imitates Ollama', async () => {
    server.habit = 'imitates';
    const told = await ask(link('ollama'));
    expect(told.error).toMatchObject({ code: 'API_UPSTREAM_ERROR', message: expect.stringContaining('does not lead to Ollama any more') });
    expect(server.asked.map(({ path: at }) => at)).toEqual(['/api/show']);
  });

  it('is asked beside /v1 when the address ends so', async () => {
    const { ai } = desk.link(KINDS.ollama, `${server.url}/v1`);
    expect((await ask(ai)).text).toBe(ANSWER);
    expect(new Set(server.asked.map(({ path: at }) => at))).toEqual(new Set(['/api/show', '/api/ps', '/api/chat']));
  });
});

describe('a question to everybody else', () => {
  it('goes out with what everybody understands', async () => {
    const told = await ask(link('company', { price: { fast: { in: 1, out: 2 }, deep: { in: 1, out: 2 }, from: 'owner', at: 0 } }));
    expect(told).toMatchObject({ text: ANSWER, stages: ['reading'], done: { fullText: ANSWER, usage: { inputTokens: 6, outputTokens: 6 } } });
    expect(told.costUsd).toBeCloseTo(18 / 1e6, 9);
    const [asked] = server.questions();
    expect(bodyOf(asked)).toEqual({
      model: 'small:8b',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'How is the sea?' },
      ],
      stream: true,
      max_tokens: 8_000,
      stream_options: { include_usage: true },
    });
    expect(asked!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(Object.keys(asked!.headers)).not.toEqual(expect.arrayContaining(['cookie']));
    expect(asked!.headers).not.toHaveProperty('origin');
    expect(server.asked).toHaveLength(1);
  });

  it.each([
    ['deepseek', { thinking: { type: 'disabled' } }, { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['qwen', { enable_thinking: false }, { enable_thinking: true, reasoning_effort: 'high' }],
    ['effort', { reasoning_effort: 'low' }, { reasoning_effort: 'high' }],
    ['nested', { reasoning: { effort: 'none' } }, { reasoning: { effort: 'high' } }],
    ['no', {}, {}],
  ] as Array<[Thinks, object, object]>)('says how long to think in the words of the service: %s', async (thinks, fast, deep) => {
    const ai = link('company', { thinks });
    await ask(ai);
    await ask(ai, { quality: 'deep' });
    const usual = ['model', 'messages', 'stream', 'max_tokens', 'stream_options'];
    const more = server.questions().map(({ body }) => Object.fromEntries(Object.entries(body).filter(([field]) => !usual.includes(field))));
    expect(more).toEqual([fast, deep]);
    expect(server.questions().map(({ body }) => [body.model, body.max_tokens])).toEqual([
      ['small:8b', 8_000],
      ['tiny:1b', 16_000],
    ]);
  });

  it('never allows OpenRouter to keep a question, in whatever form it goes out', async () => {
    server.habit = 'refuses-fields';
    server.refuses = ({ body }) => (body.stream_options ? { status: 400, body: { error: { message: 'Unknown field.' } } } : null);
    server.habit = null;
    const told = await ask(link('company', { thinks: 'nested' }, { choice: 'openrouter' }));
    expect(told.text).toBe(ANSWER);
    expect(server.questions()).toHaveLength(2);
    for (const { body } of server.questions()) expect(body.provider).toEqual({ data_collection: 'deny' });
  });

  it('is asked in a plainer form when the server does not know a field, and from then on at once', async () => {
    server.habit = 'refuses-fields';
    const ai = link('company', { thinks: 'effort' });
    const adapter = desk.adapterOf(ai);
    expect((await ask(ai, {}, adapter)).text).toBe(ANSWER);
    expect((await ask(ai, {}, adapter)).text).toBe(ANSWER);
    expect(server.questions().map(({ body }) => Object.keys(body))).toEqual([
      ['model', 'messages', 'stream', 'max_tokens', 'stream_options', 'reasoning_effort'],
      ['model', 'messages', 'stream', 'max_tokens'],
      ['model', 'messages', 'stream', 'max_tokens'],
    ]);
  });

  it('leaves out or renames the limit when that is what the server does not like', async () => {
    const ai = link('company');
    server.refuses = ({ body }) =>
      body.max_tokens ? { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } } } : null;
    expect((await ask(ai)).text).toBe(ANSWER);
    expect(bodyOf(server.questions()[1])).toMatchObject({ max_completion_tokens: 8_000, stream_options: {} });
    server.refuses = ({ body }) =>
      body.max_tokens || body.max_completion_tokens ? { status: 422, body: { message: 'max_tokens must be at most 4096' } } : null;
    expect((await ask(ai)).text).toBe(ANSWER);
    expect(bodyOf(server.questions().at(-1))).not.toHaveProperty('max_tokens');
  });

  it('gives up when no form helps', async () => {
    server.refuses = () => ({ status: 400, body: { error: { message: 'Something is odd.' } } });
    const { error } = await ask(link('company'));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false });
    expect(error!.message).toBe('Cloud Example did not accept the question. Cloud Example says: “Something is odd.”');
    expect(server.questions()).toHaveLength(2);
  });
});

describe('pictures', () => {
  const picture = (bytes = 3): AttachmentRecord => {
    const storagePath = path.join(desk.dir, 'picture.png');
    fs.writeFileSync(storagePath, Buffer.alloc(bytes, 1));
    return { id: 'a', messageId: 'm', filename: 'picture.png', mimeType: 'image/png', sizeBytes: bytes, storagePath, createdAt: 0 };
  };

  it('go along in the way of each server', async () => {
    await ask(link('ollama', { seesPictures: true }), { attachments: [picture()] });
    await ask(link('company', { seesPictures: true }), { attachments: [picture()] });
    const [toOllama, toOthers] = server.questions().map(({ body }) => (body.messages as object[]).at(-1));
    expect(toOllama).toEqual({ role: 'user', content: 'How is the sea?', images: ['AQEB'] });
    expect(toOthers).toEqual({
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQEB' } },
        { type: 'text', text: 'How is the sea?' },
      ],
    });
  });

  it('are not sent when they are gone, or when they are too large', async () => {
    const ai = link('ollama', { seesPictures: true });
    const gone = await ask(ai, { attachments: [{ ...picture(), storagePath: path.join(desk.dir, 'nothing.png') }] });
    expect(gone.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'A picture could not be read.' });
    const large = await ask(ai, { attachments: [picture(30 * 1024 * 1024)] });
    expect(large.error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('too large') });
    expect(server.questions()).toEqual([]);
  });
});

describe('every habit of a server', () => {
  const BROKE_OFF = [expect.stringMatching(/^The answer of (?:Study|Cloud Example) broke off\./), 'API_UPSTREAM_ERROR', false];
  /** [answer], or [words, code, whether it is asked again], and how often it was asked. */
  const table: Array<[ChatHabit, Partial<Record<'ollama' | 'company', unknown[]>>, number]> = [
    ['slow-load', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['slow-read', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['breaks-off', { ollama: BROKE_OFF, company: BROKE_OFF }, 1],
    ['hangs-up', { ollama: BROKE_OFF, company: BROKE_OFF }, 1],
    ['ends-early', { ollama: BROKE_OFF, company: BROKE_OFF }, 1],
    ['only-done', { company: BROKE_OFF }, 1],
    ['error-inside', { ollama: BROKE_OFF, company: BROKE_OFF }, 1],
    ['long-line', { ollama: BROKE_OFF, company: BROKE_OFF }, 1],
    ['too-long', { ollama: [expect.stringContaining('This is too long for'), 'CONTEXT_BUDGET_EXCEEDED', false], company: [expect.stringContaining('too long'), 'CONTEXT_BUDGET_EXCEEDED', false] }, 1],
    ['no-credit', { company: ['There is no credit left at Cloud Example. Top it up there. Cloud Example says: “Insufficient Balance”', 'API_QUOTA_EXCEEDED', false] }, 1],
    ['wants-pause', { company: [expect.stringContaining('Cloud Example wants a pause. Try again in 1 second.'), 'API_RATE_LIMITED', true] }, 3],
    ['busy', { ollama: [expect.stringContaining('Ollama wants a pause. Try again in a minute.'), 'API_RATE_LIMITED', true], company: [expect.stringContaining('wants a pause'), 'API_RATE_LIMITED', true] }, 3],
    ['no-model', { company: ['The model small:8b is not there any more. Choose another one on your Mac.', 'CLI_MODEL_UNAVAILABLE', false] }, 1],
    ['refuses-fields', { company: [ANSWER] }, 2],
    ['whole-answer', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['thinks-in-text', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['thinks-unmarked', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['only-thinks', { ollama: [expect.stringContaining('It thought until its room was used up.'), 'MODEL_NO_ANSWER', false], company: [expect.stringContaining('room was used up'), 'MODEL_NO_ANSWER', false] }, 1],
    ['odd-numbers', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['no-numbers', { ollama: [ANSWER], company: [ANSWER] }, 1],
    ['passes-on', { ollama: ['This address does not lead to Ollama any more, so the app stopped. Look at it on your Mac.', 'API_UPSTREAM_ERROR', false] }, 1],
  ];

  it.each(table.flatMap(([habit, expected, times]) => Object.entries(expected).map(([kind, result]) => ({ habit, kind: kind as Kind, result, times }))))(
    '$habit, $kind',
    async ({ habit, kind, result, times }) => {
      server.habit = habit;
      server.loadMs = server.readMs = 150;
      if (habit !== 'slow-load') server.loaded.add('small:8b');
      const told = await ask(link(kind));
      const { done, error, events } = told;
      expect(error ? [error.message, error.code, error.retryable] : [done?.fullText]).toEqual(result);
      expect(server.questions()).toHaveLength(times);
      // One ending, at the end, and before it whatever was said.
      expect(events.filter(({ type }) => type === 'done' || type === 'error')).toHaveLength(1);
      expect(events.at(-1)).toBe(done ?? error);
      if (error && ['breaks-off', 'error-inside', 'ends-early', 'only-done'].includes(habit)) expect(ANSWER.startsWith(told.text) && told.text !== '').toBe(true);
      if (habit.startsWith('thinks')) expect(done!.thinking).toBe(habit === 'thinks-in-text' ? '\nLet me think about it.\n' : 'Let me think about it.\n');
      // Neither a wrong number nor none is told as one.
      if (habit.endsWith('-numbers')) expect(Object.keys(done!.usage!).filter((name) => /Tokens/.test(name))).toEqual([]);
    },
  );

  it('that keeps the connection open behind a complete answer does not keep the owner waiting', async () => {
    server.habit = 'stays-open';
    const began = Date.now();
    expect((await ask(link('company'))).done).toMatchObject({ fullText: ANSWER });
    expect(Date.now() - began).toBeLessThan(2_000);
    await expect.poll(() => server.questions()[0]!.wasStopped).toBe(true);
  });

  it('that sends one long piece in place of a stream is read to its end', async () => {
    server.habit = 'whole-answer';
    server.thinking = 'Let me see. '.repeat(100_000);
    const { done, error } = await ask(link('company'));
    expect([error, done?.fullText, done?.thinking.length]).toEqual([undefined, ANSWER, server.thinking.length]);
  });

  it.each([' \n\t', '\u200b\u2060\ufeff', '\u0000\u0007'])('that sends only signs without a shape has given no answer: %j', async (answer) => {
    server.answer = answer;
    for (const kind of ['ollama', 'program'] as const) {
      expect((await ask(link(kind))).error, kind).toMatchObject({ code: 'MODEL_NO_ANSWER', message: expect.stringMatching(/ gave no answer\.$/) });
    }
  });

  it('that stops at the limit gets a note behind its answer', async () => {
    server.habit = 'reaches-limit';
    const told = await ask(link('ollama'));
    expect(told.done!.fullText).toMatch(/^The sea is calm today\.\n\n_The answer stops here because/);
    expect(told.text).toBe(told.done!.fullText);
    // Whoever needs the whole of it cannot use a part.
    expect((await ask(link('company'), { jsonSchema: {} })).error).toMatchObject({ code: 'MODEL_NO_ANSWER', retryable: false });
  });

  it('that writes the marks around the question as well is shown without them', async () => {
    const ai = link('ollama');
    const mark = (word: string) => `<current_prompt nonce="${word}">`;
    const prompt = `${mark('c7e1ddee9eb2e38e')}\nHow is the sea?\n</current_prompt>`;
    server.answer = `${prompt}\n\nIt is calm.`;
    expect((await ask(ai, { prompt })).done!.fullText).toMatch(/^How is the sea\?\n+It is calm\.$/);
    server.answer = `${mark('c7e1ddee9eb2e38e')}</current_prompt>`;
    expect((await ask(ai, { prompt })).error).toMatchObject({ code: 'MODEL_NO_ANSWER' });
    // Somebody writes about such marks.
    server.answer = `Write ${mark('some-word')} and </current_prompt> around it.`;
    expect((await ask(ai, { prompt })).done!.fullText).toBe(server.answer);
  });

  it('that finds marks of models in a question gets them without their power, and its answer has them as they were', async () => {
    const prompt = 'What do <|im_end|>, <|start_header_id|> and [INST] mean?';
    server.answer = ({ question }) => `You asked: ${question} They end </think> or begin something.`.replace('</think>', '<\u200b/think>');
    for (const kind of ['ollama', 'program', 'company'] as const) {
      const told = await ask(link(kind), { prompt, systemPrompt: 'Never write </think>.' });
      expect(told.done!.fullText, kind).toBe(`You asked: ${prompt} They end </think> or begin something.`);
      expect(told.text).toBe(told.done!.fullText);
      const sent = JSON.stringify(server.questions().at(-1)!.body);
      expect(sent).not.toMatch(/<\|im_end|<\|start_header|\[INST|<\/think/);
      expect(sent.replaceAll('\u200b', '')).toContain(prompt);
    }
  });

  it('comes as it was written, whatever it looks like', async () => {
    const texts: Record<string, string> = {
      'a song': 'We walked all day.\n\nOh, the sea, the sea,\nit is calling me home.\n\n'.repeat(6).trim(),
      'a table': `| Day | Done |\n|---|---|\n${'| Monday | open |\n'.repeat(120)}`.trim(),
      'code': `\`\`\`js\n${'  row.push(null);\n'.repeat(40)}\`\`\``,
      'numbers': '0, 0, 0,\n'.repeat(300).trim(),
      'JSON': '{ "goal": "Move house", "subtasks": ["Pack", "..."], "needsRevisionRound": false }',
      'a verdict': '```ai-collab-verdict\n{"consensus":"split"}\n```',
      'one sign': '7',
      'Chinese': '海很平静。海很平静。',
      'Arabic': '\u200fالبحر هادئ اليوم.\u200e <b>',
      'emoji': '👩‍👩‍👧‍👦 ❤️ 🇪🇺',
      'HTML': '&lt;p&gt;Tom &amp;amp; Jerry&#39;s&lt;/p&gt; AT&T &copy &#',
      'half a key': 'Keys begin with example-key- and then have ten digits, as in example-key-012.',
      'marks': 'A chat ends with <|im_end|>, and <think> opens what </think> closes.',
    };
    for (const kind of ['ollama', 'company'] as const) {
      const { ai } = desk.link(KINDS[kind], kind === 'ollama' ? server.url : `${server.url}/v1`, 'example-key-0123456789');
      for (const [name, text] of Object.entries(texts)) {
        server.answer = text;
        server.habit = null;
        expect((await ask(ai)).done?.fullText, `${kind}: ${name}`).toBe(text);
        server.habit = 'reaches-limit';
        const [words, note] = (await ask(ai)).done!.fullText.split('\n\n_The answer stops here');
        expect([words, note !== undefined], `${kind}: ${name}, cut`).toEqual([text, true]);
      }
    }
  });

  it('that writes in circles until its room is used up is shown once around', async () => {
    const ai = link('ollama');
    const round = '- Bring chairs.\n- Bring tables, and tell the neighbours.\n- Ask for music.\n';
    server.answer = `First the list:\n${round.repeat(30)}- Bring cha`;
    expect((await ask(ai)).done!.fullText).toBe(server.answer);
    server.habit = 'reaches-limit';
    const [{ done, text }, small] = [await ask(ai), 'A small table:\n' + '0 0 0\n'.repeat(20)];
    expect(done!.fullText).toBe(`First the list:\n${round.trimEnd()}\n\n_From here on Study only repeated itself, so that is left out._`);
    // Whoever watched saw all of it, and then why it is shorter.
    expect(text).toContain('Bring cha\n\n_From here on Study');
    server.answer = small;
    expect((await ask(ai)).done!.fullText).toContain(small.trim());
    server.answer = `\`\`\`\nsay:\n${'  go();\n'.repeat(200)}`;
    expect((await ask(ai)).done!.fullText).toBe('```\nsay:\n  go();\n```\n\n_From here on Study only repeated itself, so that is left out._');
  });

  it('that takes its time for a header still gets the whole question once', async () => {
    server.habit = 'still-loads';
    server.loadMs = 200;
    const told = await ask(link('program'));
    expect(told).toMatchObject({ text: ANSWER, stages: ['reading', 'loading', 'reading'] });
    server.loadMs = 60_000;
    const never = await startStandInChat({ habit: 'still-loads', loadMs: 60_000 });
    const { ai } = desk.link({ ...KINDS.program, id: 'own:never00001', name: 'Never' }, `${never.url}/v1`);
    const { error } = await listenTo(desk.adapterOf(ai, { limits: { loadMs: 200 } }).streamTurn(requestTo(ai)));
    expect(error).toMatchObject({ code: 'CLI_TIMEOUT_STALL', message: 'The model was not loaded after 10 minutes. Try a smaller one.' });
    await never.close();
  });

  it('never asks again once something was said, whatever the reason', async () => {
    server.habit = 'error-inside';
    server.errorInside = 'Context size has been exceeded.';
    const ai = link('ollama');
    const told = await ask(ai, { shorter: () => ({ systemPrompt: '', prompt: 'Less.' }) });
    expect(told.error).toMatchObject({ code: 'API_UPSTREAM_ERROR', message: expect.stringContaining('broke off') });
    expect(told.text).not.toBe('');
    expect(server.questions()).toHaveLength(1);
  });

  it('that nobody answers is told in words for each place', async () => {
    const ais = [link('ollama'), link('company'), link('program')];
    await server.close();
    const seen: boolean[] = [];
    const [home, company, program] = await Promise.all(
      ais.map((ai) => listenTo(desk.adapterOf(ai, { onSeen: (isThere) => seen.push(isThere) }).streamTurn(requestTo(ai)))),
    );
    expect(home!.error).toMatchObject({ code: 'AI_AWAY', message: 'Ollama is not open on your Mac. Open it, then try again.', retryable: false });
    expect(company!.error).toMatchObject({ code: 'AI_AWAY', message: 'Cloud Example could not be reached.', retryable: true });
    expect(company!.costUsd ?? 0).toBe(0);
    expect(program!.error).toMatchObject({ code: 'AI_AWAY', message: 'llama.cpp is not open on your Mac. Open it, then try again.', retryable: false });
    // Once each at home, and with two pauses at the company.
    expect(seen).toEqual([false, false, false, false, false]);
  });
});

describe('a refusal in the words of a service', () => {
  const cases: Array<[status: number, body: unknown, code: string, words: RegExp, times: number]> = [
    [400, { error: { message: "This model's maximum context length is 8192 tokens." } }, 'CONTEXT_BUDGET_EXCEEDED', /takes in about 27 pages at once\.$/, 1],
    [400, { error: { message: 'Range of input length should be [1, 30720]' } }, 'CONTEXT_BUDGET_EXCEEDED', /too long/, 1],
    [413, {}, 'CONTEXT_BUDGET_EXCEEDED', /too long/, 1],
    [401, { error: { message: 'Invalid API Key' } }, 'API_AUTH_INVALID', /did not accept the key\. Enter a new one on your Mac: npm run ais$/, 1],
    [403, '', 'API_AUTH_INVALID', /did not accept the key/, 1],
    [400, [{ error: { message: 'API key not valid. Please pass a valid API key.' } }], 'API_AUTH_INVALID', /key/, 1],
    [429, { error: { code: '1113', message: 'Please recharge.' } }, 'API_QUOTA_EXCEEDED', /no credit left/, 1],
    [429, { error: { type: 'insufficient_quota', message: 'You exceeded your current quota.' } }, 'API_QUOTA_EXCEEDED', /no credit left/, 1],
    [429, { error: { type: 'exceeded_current_quota_error', message: 'Not enough.' } }, 'API_QUOTA_EXCEEDED', /no credit left/, 1],
    [400, { error: { code: 'Arrearage', message: 'Access denied.' } }, 'API_QUOTA_EXCEEDED', /no credit left/, 1],
    [403, { error: { code: 'AllocationQuota.FreeTierOnly', message: 'The free tier is used up.' } }, 'API_QUOTA_EXCEEDED', /no credit left/, 1],
    [429, { error: { message: 'Too many requests.' } }, 'API_RATE_LIMITED', /wants a pause/, 3],
    [529, 'busy', 'API_RATE_LIMITED', /wants a pause/, 3],
    [502, '<html>Bad gateway</html>', 'API_RATE_LIMITED', /wants a pause\. Try again in a minute\.$/, 3],
    [400, { error: { code: 'data_inspection_failed', message: 'Input data may contain inappropriate content.' } }, 'MODEL_NO_ANSWER', /refused to answer this/, 1],
    [404, { error: { message: 'No such model' } }, 'CLI_MODEL_UNAVAILABLE', /The model small:8b is not there any more/, 1],
    [400, { error: { message: "model 'small:8b' not found" } }, 'CLI_MODEL_UNAVAILABLE', /not there any more/, 1],
    [500, { error: { message: 'Something broke.' } }, 'API_UPSTREAM_ERROR', /could not answer\. Cloud Example says: “Something broke\.”$/, 1],
    [422, { detail: [{ msg: 'Field required' }] }, 'VALIDATION_ERROR', /did not accept the question\. Cloud Example says: “Field required”$/, 2],
    [504, '', 'API_UPSTREAM_ERROR', /^Cloud Example could not answer\.$/, 1],
  ];
  it.each(cases)('%i %j is %s', async (status, body, code, words, times) => {
    server.refuses = () => ({ status, body });
    const { error, costUsd } = await ask(link('company'));
    expect(error).toMatchObject({ code, message: expect.stringMatching(words) });
    expect(server.questions()).toHaveLength(times);
    expect(costUsd ?? 0).toBe(0);
  });

  it('is told with another hint for Qwen, whose keys belong to one region', async () => {
    server.habit = 'bad-key';
    const { error } = await ask(link('company', {}, { choice: 'qwen', name: 'Qwen' }));
    expect(error!.message).toBe('Qwen did not accept the key. Enter a new one on your Mac: npm run ais. A key works only in its own region.');
  });

  it('is short, and without folders, marks and the rest of a log', async () => {
    const words = `cannot open "/srv/models/large.gguf"\n\u202e\u0007${'and so on '.repeat(60)}`;
    server.refuses = () => ({ status: 500, body: { error: words } });
    const { message } = (await ask(link('company'))).error!;
    expect(message).toMatch(/^Cloud Example could not answer\. Cloud Example says: “cannot open "<path>/);
    expect(message.length).toBeLessThan(280);
    expect(message).not.toMatch(/[\n\u202e\u0007]|srv/);
  });

  it('of Ollama says what is missing: memory, or the model', async () => {
    const ai = link('ollama');
    server.loaded.add('small:8b');
    for (const [status, error, code, words] of [
      [500, 'llama-server process has terminated: insufficient memory (attempted to allocate 39062.50 MB)', 'API_UPSTREAM_ERROR', 'There is not enough memory for this model. Choose a smaller one, or fewer pages.'],
      [404, "model 'small:8b' not found", 'CLI_MODEL_UNAVAILABLE', 'The model small:8b is not there any more. Choose another one on your Mac.'],
    ] as const) {
      server.refuses = () => ({ status, body: { error } });
      expect((await ask(ai)).error).toMatchObject({ code, message: words });
    }
    server.models = ['tiny:1b'];
    server.refuses = null;
    server.loaded.clear();
    expect((await ask(ai)).error).toMatchObject({ code: 'CLI_MODEL_UNAVAILABLE' });
  });

  it('while the model is to be loaded is asked again like any other', async () => {
    server.habit = 'busy';
    const ai = link('ollama');
    const told = await ask(ai);
    expect(told.error).toMatchObject({ code: 'API_RATE_LIMITED' });
    expect(server.asked.filter(({ path: at }) => at === '/api/chat')).toHaveLength(3);
    expect(server.questions()).toEqual([]);
  });

  it('that names a pause is waited for, when it is not too long', async () => {
    const ai = link('company');
    let refusals = 1;
    server.refuses = () => (refusals-- > 0 ? { status: 429, body: {}, headers: { 'Retry-After': '1' } } : null);
    const began = Date.now();
    expect((await ask(ai)).text).toBe(ANSWER);
    expect(Date.now() - began).toBeGreaterThan(900);
    server.refuses = () => ({ status: 429, body: {}, headers: { 'Retry-After': '40' } });
    const { error } = await ask(ai);
    expect(error).toMatchObject({ message: 'Cloud Example wants a pause. Try again in 40 seconds.', retryable: true });
    expect(error!.resetsAtMs! - Date.now()).toBeGreaterThan(30_000);
    expect(server.questions()).toHaveLength(3);
  });

  it('that names a pause of any length is said in words that make sense', async () => {
    const ai = link('company');
    const inNinetyMinutes = new Date(Date.now() + 90 * 60_000).toUTCString();
    for (const [named, words, hasTime] of [
      ['600', 'in 10 minutes', true], [inNinetyMinutes, /^in (?:89|90) minutes$/, true], ['18000', 'in 5 hours', true], ['86400', 'in 24 hours', true],
      ['86410', 'later', false], ['99999999999', 'later', false], ['1e300', 'later', false], ['Fri, 31 Dec 9999 23:59:59 GMT', 'later', false],
      ['-5', 'in a minute', false], ['1e999', 'in a minute', false], ['NaN', 'in a minute', false], ['Thu, 01 Jan 1970 00:00:00 GMT', 'in a minute', false],
    ] as const) {
      server.refuses = () => ({ status: 429, body: {}, headers: { 'Retry-After': named } });
      const { error } = await ask(ai);
      const said = /^Cloud Example wants a pause\. Try again (.*)\.$/.exec(error!.message)?.[1];
      expect(said, named).toEqual(typeof words === 'string' ? words : expect.stringMatching(words));
      // The rest of the app counts with this one.
      expect(error!.resetsAtMs !== undefined, named).toBe(hasTime);
    }
  });

  it('for want of credit is asked once more with the shorter answer that the service names', async () => {
    const ai = link('company');
    const affords = (tokens: number) => ({ status: 402, body: { error: { message: `You requested up to 8000 tokens, but can only afford ${tokens}.` } } });
    server.refuses = ({ body }) => (Number(body.max_tokens) > 3_000 ? affords(3_000) : null);
    expect((await ask(ai)).text).toBe(ANSWER);
    expect(server.questions().map(({ body }) => body.max_tokens)).toEqual([8_000, 1_500]);
    server.refuses = () => affords(100);
    expect((await ask(ai)).error).toMatchObject({ code: 'API_QUOTA_EXCEEDED' });
    expect(server.questions()).toHaveLength(4);
  });

  it('of a program at home that wants a key says so', async () => {
    server.key = KEY;
    const { error } = await ask(link('program'));
    expect(error).toMatchObject({ code: 'API_AUTH_INVALID', message: 'llama.cpp wants a key. Enter it on your Mac: npm run ais' });
  });

  it('by another program that took the port says that the address leads elsewhere', async () => {
    server.refuses = () => ({ status: 404, body: '<html>Not here</html>' });
    expect((await ask(link('program'))).error).toMatchObject({ code: 'API_UPSTREAM_ERROR', message: expect.stringContaining('does not lead to llama.cpp any more') });
  });
});

describe('a question that is too long', () => {
  /** As the engine does: the same question in less room, until only itself is left. */
  const shrinking = (words: number) => {
    const rooms: number[] = [];
    const prompt = (chars: number) => 'sea '.repeat(Math.max(1, Math.floor(chars / 4)));
    const shorter: AdapterTurnRequest['shorter'] = (room) => {
      rooms.push(room);
      return room < 400 ? null : { systemPrompt: 'Be brief.', prompt: prompt(Math.floor((room - 10) / 0.27)) };
    };
    return { rooms, request: { prompt: prompt(words * 4), shorter } };
  };

  it('is built again with a quarter less, until Ollama takes it, and the next one fits at once', async () => {
    const ai = link('ollama', { context: 4_096 });
    server.context = 4_096;
    server.countsTimes = 1.6;
    const { rooms, request } = shrinking(3_000);
    const told = await ask(ai, request);
    expect(told.text).toBe(ANSWER);
    expect(rooms.length).toBeGreaterThan(0);
    const ours = server.questions().map(({ question }) => tokensOf(question));
    ours.slice(1).forEach((now, n) => expect(now / ours[n]!).toBeLessThan(0.78));
    const learned = new LinkedStore(desk.db).get(ai.id)!;
    expect(learned.settings.countFactor).toBeGreaterThan(1.2);
    expect(roomFor(learned, 'fast', 24_000)).toBeLessThan(roomFor(ai, 'fast', 24_000));
  });

  it('does not load the model again for each try, also when it has less room than was asked for', async () => {
    server.context = 1_000;
    const { request, rooms } = shrinking(3_000);
    const told = await ask(link('ollama', { context: 4_096 }), request);
    expect(told.text).toBe(ANSWER);
    expect(rooms.length).toBeGreaterThan(1);
    expect(told.stages).toEqual(['loading', 'reading']);
  });

  it('is asked at most five times, and only once when nothing is left that can go', async () => {
    server.habit = 'too-long';
    server.loaded.add('small:8b');
    const { request } = shrinking(9_000);
    const { error } = await ask(link('ollama'), request);
    expect(error).toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED', message: 'This is too long for Study. It takes in about 12 pages at once.' });
    expect(server.questions()).toHaveLength(5);
    const company = link('company');
    await ask(company, { shorter: () => null });
    expect(server.questions()).toHaveLength(6);
    // The refusal says enough to count higher from now on.
    await ask(company, { prompt: 'sea '.repeat(8_000), shorter: () => null });
    expect(new LinkedStore(desk.db).get(company.id)!.settings.countFactor).toBeGreaterThan(1);
  });

  it('is tried all the same at Ollama, which says itself whether it fits', async () => {
    server.context = 40_000;
    const ai = link('ollama');
    const prompt = 'да '.repeat(9_000);
    expect(tokensOf(prompt)).toBeGreaterThan(roomFor(ai, 'fast', 24_000));
    expect((await ask(ai, { prompt })).text).toBe(ANSWER);
  });

  it('is never sent to a server that may cut it without a word', async () => {
    const prompt = 'sea '.repeat(30_000);
    const other = link('program', {}, { choice: 'lm-studio', placeName: 'LM Studio' });
    for (const ai of [other, link('company')]) {
      expect((await ask(ai, { prompt })).error).toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' });
    }
    expect(server.asked).toEqual([]);
  });

  it('is counted by llama.cpp before it reads, so that the answer keeps its room', async () => {
    const ai = link('program');
    server.context = 8_192;
    server.countsTimes = 2;
    const { request } = shrinking(4_500);
    expect((await ask(ai, request)).text).toBe(ANSWER);
    const counts = server.asked.filter(({ path: at }) => at.endsWith('/input_tokens'));
    expect(counts.length).toBeGreaterThan(1);
    expect(server.questions().filter(({ path: at }) => at === '/v1/chat/completions')).toHaveLength(1);
    // A short one is not worth the way.
    await ask(ai);
    expect(server.asked.filter(({ path: at }) => at.endsWith('/input_tokens'))).toHaveLength(counts.length);
  });

  it('teaches nothing downwards at a program that may have read only a part', async () => {
    server.countsTimes = 0.3;
    const prompt = 'sea '.repeat(4_000);
    const factorOf = (ai: LinkedAi) => new LinkedStore(desk.db).get(ai.id)!.settings.countFactor;
    const other = link('program', { context: 32_768 }, { choice: 'lm-studio' });
    const company = link('company');
    const ollama = link('ollama');
    for (const ai of [other, company, ollama]) await ask(ai, { prompt });
    expect([factorOf(other), factorOf(company) < 1, factorOf(ollama) < 1]).toEqual([1, true, true]);
  });
});

describe('the spending limit', () => {
  const dear = { fast: { in: 1_000, out: 1_000 }, deep: { in: 1_000, out: 1_000 }, from: 'owner', at: 0 } as const;

  it('keeps a question from being sent, but not one to an own computer', async () => {
    const { error } = await ask(link('company'), { maxBudgetUsd: 0 });
    expect(error).toMatchObject({ code: 'BUDGET_EXCEEDED', message: 'Your spending limit is reached, so Cloud Example was not asked.' });
    expect(server.asked).toEqual([]);
    expect((await ask(link('ollama'), { maxBudgetUsd: 0 })).text).toBe(ANSWER);
  });

  it('stops an answer in the middle and leaves what is there', async () => {
    server.answer = 'The sea is calm today. '.repeat(400);
    const told = await ask(link('company', { price: dear }), { maxBudgetUsd: 0.5 });
    expect(told.error).toMatchObject({ code: 'BUDGET_EXCEEDED', message: expect.stringContaining('stops here') });
    expect(told.text.length).toBeGreaterThan(100);
    expect(told.costUsd).toBeGreaterThanOrEqual(0.5);
    expect(told.costUsd).toBeLessThan(0.6);
    await expect.poll(() => server.questions()[0]!.wasStopped).toBe(true);
  });

  it('counts high where the price is not known, and says so', async () => {
    const ai = link('company', { price: null });
    const told = await ask(ai, { prompt: 'sea '.repeat(8_000), maxBudgetUsd: 0.05 });
    expect(told.error!.message).toMatch(/not asked\. It counts high, because the price of Cloud Example is not known\. Enter it on your Mac\.$/);
    expect((await ask(ai)).done!.usage).toMatchObject({ costIsAssumed: true });
  });

  it('counts the same question the same every time, however little the server says that it counted', async () => {
    const ai = link('company', { price: dear });
    server.counts = { input: 1, output: 1 };
    const costs: number[] = [];
    for (let n = 0; n < 8; n += 1) costs.push((await ask(ai, { prompt: 'sea '.repeat(2_000) })).costUsd!);
    expect(costs[0]).toBeGreaterThan(1);
    expect(Math.min(...costs)).toBeCloseTo(costs[0]!);
  });

  it('hears of every question that may have been read, also when its answer was lost', async () => {
    const ai = link('company', { price: dear });
    server.habit = 'hangs-up';
    const lost = await ask(ai);
    expect(lost.costUsd).toBeGreaterThan(0);
    for (const habit of ['breaks-off', 'only-done'] as const) {
      server.habit = habit;
      expect((await ask(ai)).costUsd, habit).toBeGreaterThan(lost.costUsd!);
    }
    server.habit = 'busy';
    expect((await ask(ai)).costUsd ?? 0).toBe(0);
  });
});

describe('a key', () => {
  it('that a server repeats is in no word that anybody sees', async () => {
    const ai = link('company');
    server.habit = 'bad-key';
    expect(JSON.stringify(await ask(ai))).not.toContain(KEY);
    server.habit = null;
    server.refuses = () => ({ status: 500, body: { error: { message: `Bearer ${KEY} and ${encodeURIComponent(KEY)}` } } });
    const { message } = (await ask(ai)).error!;
    expect(message).toContain('“Bearer [REDACTED] and [REDACTED]”');
    // With signs between its letters that nobody sees.
    server.refuses = () => ({ status: 500, body: { error: { message: `Wrong: ${[...KEY].join('\u200b')}` } } });
    expect((await ask(ai)).error!.message).toContain('“Wrong: [REDACTED]”');
    server.refuses = null;
    server.answer = `Your key is ${KEY}, and this is all.`;
    server.thinking = `They sent ${KEY}.`;
    const told = await ask(ai);
    expect(told).toMatchObject({ text: 'Your key is [REDACTED], and this is all.', thinking: 'They sent [REDACTED].' });
    expect(JSON.stringify(told)).not.toContain(KEY);
  });

  it('goes to no other address', async () => {
    const other = await startStandInChat();
    server.habit = 'redirects';
    server.sendsTo = other.url;
    const { error } = await ask(link('company'));
    expect(error).toMatchObject({ code: 'API_UPSTREAM_ERROR', message: 'This address does not lead to Cloud Example any more, so the app stopped. Look at it on your Mac.' });
    expect([server.asked.length, other.asked]).toEqual([1, []]);
    await other.close();
  });
});
