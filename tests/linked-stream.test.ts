import { describe, expect, it } from 'vitest';
import { AnswerReader, BrokenAnswer, STREAM_LIMITS } from '../src/server/linked/stream.js';

/** Reads this, cut into pieces of that many bytes, and tells what a reader saw and what came out at the end. */
function read(sent: string, o: { cut?: number; key?: string; isJson?: boolean } = {}) {
  const reader = new AnswerReader(o);
  const bytes = Buffer.from(sent);
  let broken: BrokenAnswer | null = null;
  const cut = o.cut ?? bytes.length;
  try {
    for (let at = 0; at < bytes.length; at += cut) reader.push(bytes.subarray(at, at + cut));
    reader.end();
  } catch (error) {
    if (!(error instanceof BrokenAnswer)) throw error;
    broken = error;
  }
  reader.flush();
  const parts = reader.take();
  const shown = (kind: string) => parts.filter((part) => part.kind === kind).map(({ text }) => text).join('');
  const { text, thinking, ending, counted, timing } = reader;
  return { text, thinking, ending, counted, timing, broken: broken && [broken.why, broken.words], shown: { text: shown('text'), thinking: shown('thinking') } };
}

const line = (piece: object) => `${JSON.stringify(piece)}\n`;
const said = (message: object) => line({ model: 'small:8b', message: { role: 'assistant', content: '', ...message }, done: false });
const DONE = line({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 31, eval_count: 9 });

const event = (piece: object) => `data: ${JSON.stringify(piece)}\n\n`;
const delta = (more: object, finish_reason: string | null = null) => event({ choices: [{ index: 0, delta: more, finish_reason }] });
const USAGE = event({ choices: [], usage: { prompt_tokens: 31, completion_tokens: 9 } });
const END = `${delta({}, 'stop')}${USAGE}data: [DONE]\n\n`;

const WORDS = 'Grüße aus 東京 🌊, "gut".';

describe('an answer that is complete', () => {
  const ollama = said({ thinking: 'Hm, ' }) + said({ thinking: 'ja.' }) + said({ content: WORDS.slice(0, 9) }) + said({ content: WORDS.slice(9) }) + DONE;
  const others =
    `: ping\n\n${delta({ role: 'assistant', content: null })}${delta({ reasoning_content: 'Hm, ' })}event: more\r\n${delta({ reasoning: 'ja.' })}` +
    `${delta({ content: WORDS.slice(0, 9) })}:\n\n${delta({ content: WORDS.slice(9) })}${END}`;

  it.each([['Ollama', ollama], ['everybody else', others]])('is read the same however it is cut: %s', (_name, sent) => {
    const whole = { text: WORDS, thinking: 'Hm, ja.', ending: 'stop', counted: { input: 31, output: 9 }, broken: null };
    for (const cut of [1, 2, 3, 7, 64, 5_000]) {
      expect(read(sent, { cut }), `cut at ${cut}`).toMatchObject({ ...whole, shown: { text: WORDS, thinking: 'Hm, ja.' } });
    }
  });

  it('may come in one piece, over several lines, or without an end of line', () => {
    const message = { role: 'assistant', content: WORDS, reasoning_content: 'Hm.' };
    const answer = { object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } };
    for (const sent of [JSON.stringify(answer), JSON.stringify(answer, null, 2), `\ufeff${JSON.stringify(answer)}\n`]) {
      for (const cut of [5, 5_000]) {
        expect(read(sent, { cut, isJson: true })).toMatchObject({ text: WORDS, thinking: 'Hm.', ending: 'stop', counted: { input: 3, output: 4 } });
      }
    }
    expect(read(`${said({ content: 'Yes.' })}${DONE.trim()}`)).toMatchObject({ text: 'Yes.', ending: 'stop' });
  });

  it('can have its words in a list', () => {
    const sent =
      delta({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Hm.' }] }] }) +
      delta({ content: [{ type: 'text', text: 'Yes' }, { type: 'reference' }] }) + delta({ content: '.' }) + END;
    expect(read(sent)).toMatchObject({ text: 'Yes.', thinking: 'Hm.', ending: 'stop' });
  });

  it('loses the signs that nobody can see, and nothing behind them', () => {
    const [sent, words] = ['The\u0000 sea\u001b[1m is\u0085\r\n\tcalm.\u007f', 'The sea[1m is\r\n\tcalm.'];
    for (const cut of [1, 5_000]) {
      expect(read(said({ thinking: sent }) + said({ content: sent }) + DONE, { cut })).toMatchObject({ text: words, thinking: words, shown: { text: words, thinking: words } });
    }
    expect(read(delta({ content: 'My key is example\u0000-key-0123456789.' }) + END, { key: 'example-key-0123456789' }).text).toBe('My key is [REDACTED].');
  });

  it('says why it stopped, and passes over tools that nobody offered', () => {
    expect(['model_length', 'sensitive', 'stop'].map((one) => read(delta({}, one)).ending)).toEqual(['length', 'content_filter', 'stop']);
    // A word that means something else in JavaScript.
    expect(['constructor', 'toString', '__proto__'].map((one) => read(delta({}, one)).ending)).toEqual(['constructor', 'toString', '__proto__']);
    expect(read(said({ content: 'Half' }) + line({ message: {}, done: true, done_reason: 'length' }))).toMatchObject({ text: 'Half', ending: 'length' });
    expect(read(delta({ tool_calls: [{ function: { name: 'look' } }] }) + delta({}, 'tool_calls'))).toMatchObject({ text: '', ending: 'tool_calls' });
  });
});

describe('an answer that is not complete', () => {
  it('has no ending, also when its last word is [DONE]', () => {
    expect(read(said({ content: 'Half an' }))).toMatchObject({ text: 'Half an', ending: null, broken: null });
    expect(read(`${delta({ content: 'Half an' })}data: [DONE]\n\n`)).toMatchObject({ text: 'Half an', ending: null });
    expect(read('')).toMatchObject({ text: '', ending: null });
  });

  it('stops at an error in any shape, and keeps what came before', () => {
    const errors = [
      line({ error: 'unexpected EOF' }),
      event({ error: { message: 'unexpected EOF', code: 500 } }) + END,
      'error: {"message":"unexpected EOF"}\n\n',
      event({ object: 'error', message: 'unexpected EOF' }),
      event({ choices: [{ delta: {}, error: { message: 'unexpected EOF' }, finish_reason: 'error' }] }),
    ];
    for (const error of errors) {
      expect(read(delta({ content: 'Half ' }) + error), error).toMatchObject({ text: 'Half ', shown: { text: 'Half ' }, broken: ['error', 'unexpected EOF'] });
    }
    for (const ending of ['error', 'network_error', 'abort', 'insufficient_system_resource']) {
      expect(read(delta({}, ending)).broken, ending).toEqual(['error', '']);
    }
  });

  it('stops as soon as another computer writes it', () => {
    for (const mark of [{ remote_host: 'https://models.example.com' }, { remote_model: 'large:120b' }]) {
      const sent = line({ ...mark, message: { content: 'From afar' }, done: false }) + DONE;
      expect(read(sent)).toMatchObject({ text: '', broken: ['passes-on', ''] });
    }
  });

  it('stops at lines, answers and streams without end', () => {
    const long = 'x'.repeat(STREAM_LIMITS.lineBytes + 1);
    expect(read(`${delta({ content: 'So far' })}${long}`, { cut: 50_000 })).toMatchObject({ text: 'So far', broken: ['too-long', ''] });
    const reader = new AnswerReader();
    const piece = Buffer.from(delta({ content: 'y'.repeat(400_000) }));
    expect(() => {
      for (let n = 0; n < 6; n += 1) reader.push(piece);
    }).toThrow(new BrokenAnswer('too-long'));
    const pings = new AnswerReader();
    const ping = Buffer.from(`:${' '.repeat(900_000)}\n`);
    expect(() => {
      for (let n = 0; n < 72; n += 1) pings.push(ping);
    }).toThrow(new BrokenAnswer('too-long'));
    // Lists in lists: only the two that services send are read.
    const deep = `data: {"choices":[{"delta":{"content":${'[{"type":"text","text":'.repeat(20_000)}"x"${'}]'.repeat(20_000)}}}]}\n\n`;
    expect(read(deep + END)).toMatchObject({ text: '', ending: 'stop', broken: null });
    // One piece can be larger than one line.
    const whole = { choices: [{ message: { content: 'z'.repeat(1_500_000) }, finish_reason: 'stop' }] };
    expect(read(JSON.stringify(whole), { cut: 65_536, isJson: true })).toMatchObject({ ending: 'stop', broken: null });
  });

  it('is not taken from a page, or with a hole in it', () => {
    expect(read('<!DOCTYPE html>\n<p>Sign in</p>\n')).toMatchObject({ text: '', broken: ['broke-off', ''] });
    expect(read(`${delta({ content: 'One ' })}data: {"choices":[{"delta":\n\n${delta({ content: 'three' })}${END}`)).toMatchObject({
      text: 'One ',
      broken: ['broke-off', ''],
    });
    expect(read('Not found').ending).toBeNull();
    expect(read(`data: ping\n\ndata:\n\n${delta({ content: 'Still here.' })}${END}`)).toMatchObject({ text: 'Still here.', ending: 'stop' });
  });
});

describe('thinking inside the text', () => {
  const stream = (text: string, size: number) =>
    [...text].reduce<string[]>((all, sign, n) => (n % size ? [...all.slice(0, -1), all.at(-1)! + sign] : [...all, sign]), []).map((content) => said({ content })).join('') + DONE;

  it('is parted from the answer, wherever the marks are cut', () => {
    for (const size of [1, 3, 8, 200]) {
      const sent = stream('\n<think>\nIs it 5 < 6? Then <b>.\n</think>\n\nIt is 5. A tag like </think> stays.', size);
      const { text, thinking, shown } = read(sent);
      expect([text, thinking]).toEqual(['It is 5. A tag like </think> stays.', '\nIs it 5 < 6? Then <b>.\n']);
      expect(shown).toEqual({ text, thinking });
    }
  });

  it('is all that comes before a mark that was never opened', () => {
    for (const size of [1, 4, 200]) {
      const { text, thinking } = read(stream('Okay, two plus three.\n</think>\n\nIt is 5.', size));
      expect([text, thinking]).toEqual(['It is 5.', 'Okay, two plus three.\n']);
    }
  });

  it('is not what an answer says about the mark', () => {
    for (const text of [
      'Close it with `</think>` and go on.',
      'So:\n```\n<think>\n</think>\n```\nDone.',
      'The marks <think> and </think> stand around what it thinks.',
      '<thinking> is another tag.',
      '<',
      '  Two spaces.',
    ]) {
      for (const size of [1, 2, 200]) expect(read(stream(text, size)), text).toMatchObject({ text, thinking: '' });
    }
    // Whoever thinks about the mark still ends with it.
    const about = 'He asks about <think> and `</think>`.\n```\n```\n';
    expect(read(stream(`${about}</think>\n\nBoth are marks.`, 3))).toMatchObject({ text: 'Both are marks.', thinking: about });
    const apart = said({ thinking: 'Hm.' }) + stream('Then comes\n</think>\nin the text.', 5);
    expect(read(apart)).toMatchObject({ text: 'Then comes\n</think>\nin the text.', thinking: 'Hm.' });
  });

  it('is looked for quickly in a long answer about the mark', () => {
    const content = 'Write `</think>` here.\n'.repeat(200);
    const sent = said({ content }).repeat(300) + DONE;
    const began = performance.now();
    expect(read(sent).text).toBe(content.repeat(300));
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it('that never ends leaves no answer', () => {
    expect(read(stream('<think>\nOn and on', 3))).toMatchObject({ text: '', thinking: '\nOn and on' });
  });
});

describe('a key that a server repeats', () => {
  const KEY = 'example-key-0123456789';

  it('is not shown, wherever it is cut', () => {
    for (const size of [1, 5, 13, 400]) {
      const words = `Your key ${KEY} is ${encodeURIComponent(`${KEY}`)}, or (${KEY}). Bye.`;
      const pieces = words.match(new RegExp(`.{1,${size}}`, 'g'))!;
      for (const field of ['content', 'reasoning_content']) {
        const sent = pieces.map((piece) => delta({ [field]: piece })).join('') + END;
        const { text, thinking, shown } = read(sent, { key: KEY });
        const seen = JSON.stringify([text, thinking, shown]);
        expect(seen, `${field} in pieces of ${size}`).not.toMatch(/example-key|0123/);
        expect(text + thinking).toBe('Your key [REDACTED] is [REDACTED], or ([REDACTED]). Bye.');
        expect(shown).toEqual({ text, thinking });
      }
    }
  });

  it('leaves nothing of it behind when the answer ends in the middle of it', () => {
    const seen = (words: string) => read(delta({ content: words }), { key: KEY }).text;
    for (const cut of [8, 14, 21]) {
      expect(seen(`Your key is ${KEY.slice(0, cut)}`), String(cut)).toBe('Your key is [REDACTED]');
      expect(seen(`Your key is "${KEY.slice(0, cut).toUpperCase()}`), String(cut)).toBe('Your key is "[REDACTED]');
    }
    expect(seen(`In base64: ${Buffer.from(KEY).toString('base64').slice(0, 20)}`)).toBe('In base64: [REDACTED]');
    // So few letters are in many words.
    expect(seen('This is an example')).toBe('This is an example');
  });

  it('is found also with signs between its letters that nobody sees, and written as in HTML', () => {
    const NAMES: Record<string, string> = { '-': '&#45;', '/': '&sol;', '+': '&plus;', _: '&lowbar;', '.': '&period;' };
    const key = 'sk-example_01234/56+789.abc';
    const letters = [...key];
    const forms = {
      unseen: letters.join('\u200b'),
      several: letters.map((letter, n) => letter + ['\u200d', '\ufeff\u2060', '\u00ad', '\u{e0041}'][n % 4]!).join(''),
      decimal: letters.map((letter) => `&#${letter.codePointAt(0)};`).join(''),
      long: letters.map((letter) => `&#00${letter.codePointAt(0)};`).join(''),
      hex: letters.map((letter) => `&#x${letter.codePointAt(0)!.toString(16)};`).join(''),
      withoutEnds: letters.map((letter) => `&#${letter.codePointAt(0)}`).join(''),
      named: letters.map((letter) => NAMES[letter] ?? letter).join(''),
      unseenInHtml: letters.slice(0, 5).join('&ZeroWidthSpace;') + letters.slice(5).join('&#8203;'),
      inAnAddress: [...encodeURIComponent(key)].join('\u200b'),
      base64: [...Buffer.from(key).toString('base64')].join('\u200b'),
    };
    for (const [name, form] of Object.entries(forms)) {
      for (const size of [1, 7, 5_000]) {
        const pieces = `It is ${form}, or (${form}). Bye.`.match(new RegExp(`.{1,${size}}`, 'gsu'))!;
        const { text, shown } = read(pieces.map((piece) => delta({ content: piece })).join('') + END, { key });
        // What stands behind the last letter may stay.
        expect(text.replace(/[=\u00ad]/g, ''), `${name} in pieces of ${size}`).toBe('It is [REDACTED], or ([REDACTED]). Bye.');
        expect(shown.text).toBe(text);
      }
      // The end is missing, and with it the last sign or a part of it.
      const { text } = read(delta({ content: `It is ${form.slice(0, -3)}` }), { key });
      expect(text, `${name} without its end`).toBe('It is [REDACTED]');
    }
  });

  it('changes nothing else that is written like this', () => {
    const words = 'Write &lt;b&gt; or &#97;, &constructor; and &nothing;. 👩\u200d👩\u200d👧 AT&T \u200fשלום\u200f &#x1F30A &#9999999; &#';
    for (const cut of [1, 5_000]) expect(read(delta({ content: words }) + END, { key: KEY, cut }).text).toBe(words);
    expect(read(delta({ content: 'a\u200b'.repeat(5_000) }) + END, { key: KEY }).text).toHaveLength(10_000);
  });

  it('does not hold back a long text without spaces', () => {
    const reader = new AnswerReader({ key: KEY });
    reader.push(Buffer.from(delta({ content: '海'.repeat(1_000) })));
    expect(reader.take()[0]!.text.length).toBeGreaterThan(900);
    reader.push(Buffer.from(END));
    reader.flush();
    expect(reader.text).toHaveLength(1_000);
  });

  it('holds back nothing but what may become the key', () => {
    const reader = new AnswerReader({ key: KEY });
    const shown = (content: string): string => {
      reader.push(Buffer.from(delta({ content })));
      return reader.take().map(({ text }) => text).join('');
    };
    for (const piece of ['海', '面', 'مرحبا', '\u200f', '👩', '?!', '\n==']) expect(shown(piece), piece).toBe(piece);
    expect([shown('An exam'), shown('ple '), shown('AT&T'), shown(' &a'), shown('mp;')]).toEqual(['An ', 'example ', 'AT', '&T ', '&amp;']);
    expect([shown('exam\u200bple-key-01234'), shown('56789')]).toEqual(['', '[REDACTED]']);
  });

  it('stays when it is only a word that programs take for a key', () => {
    const words = 'Install LM-Studio, with lm-studio or not-needed as the key, sk-no-key-required, 0123456789 or 00000000.';
    for (const key of ['lm-studio', 'not-needed', 'anything', 'sk-no-key-required', '12345678', '00000000']) {
      expect(read(delta({ content: words }) + END, { key }).text, key).toBe(words);
    }
    // Nobody writes these by chance.
    for (const key of ['correct-horse-battery-staple', 'kwjqhzbtrxmvplgnkwjqh', 'token-abc123', '48291735']) {
      expect(read(delta({ content: `It is ${key}.` }) + END, { key }).text, key).toBe('It is [REDACTED].');
    }
  });

  it('may begin at the end of an answer that is complete', () => {
    const words = 'Such keys begin with sk-proj-';
    const key = `sk-proj-${'abcDEF'}0123456789`;
    expect(read(delta({ content: words }) + END, { key }).text).toBe(words);
    expect(read(delta({ content: `Yours is ${key.slice(0, 12)}` }, 'length'), { key }).text).toBe('Yours is [REDACTED]');
  });

  it('is looked for without delay in a long answer of many small pieces', () => {
    const pieces = '&lt;b&gt;a&amp;b&lt;/b&gt;'.repeat(6_000).match(/.{1,3}/g)!.map((content) => Buffer.from(delta({ content })));
    const took = (key?: string): number => {
      const reader = new AnswerReader(key ? { key } : {});
      const began = performance.now();
      for (const piece of pieces) reader.push(piece);
      return performance.now() - began;
    };
    took();
    expect(took(`sk-${'aB3-_dE9'.repeat(20)}`)).toBeLessThan(3 * took() + 1_000);
  });
});

describe('what a server counted', () => {
  const counted = (usage: object) => read(event({ choices: [], usage })).counted;

  it('is taken from every place where servers put it', () => {
    expect(read(DONE).counted).toEqual({ input: 31, output: 9 });
    expect(read(delta({}, 'stop') + USAGE).counted).toEqual({ input: 31, output: 9 });
    expect(read(event({ choices: [{ delta: {}, usage: { prompt_tokens: 5, completion_tokens: 6 } }] })).counted).toEqual({ input: 5, output: 6 });
    expect(read(event({ choices: [], x_groq: { usage: { prompt_tokens: 5, completion_tokens: 6 } } })).counted).toEqual({ input: 5, output: 6 });
    expect(read(delta({}, 'stop')).counted).toEqual({});
  });

  it('has thinking apart from the answer, so that nobody pays for it twice', () => {
    const more = { completion_tokens_details: { reasoning_tokens: 70 }, prompt_tokens_details: { cached_tokens: 12 }, cost: 0.002 };
    expect(counted({ prompt_tokens: 40, completion_tokens: 100, ...more })).toEqual({ input: 40, output: 30, thinking: 70, cached: 12, costUsd: 0.002 });
    expect(counted({ prompt_tokens: 40, completion_tokens: 10, ...more })).toMatchObject({ output: 10 });
    expect(counted({ prompt_tokens: 40, prompt_cache_hit_tokens: 8 })).toEqual({ input: 40, cached: 8 });
  });

  it('is only what can be', () => {
    for (const odd of ['-5', '1e999', '1e300', '2.5', '"7"', 'null', '10000001']) {
      const sent = `data: {"choices":[],"usage":{"prompt_tokens":${odd},"completion_tokens":${odd},"cost":${odd.replace(/^\d.*/, '-1')}}}\n\n`;
      expect(read(sent).counted, odd).toEqual({});
    }
    expect(counted({ prompt_tokens: 0, completion_tokens: 10_000_000, cost: 0 })).toEqual({ input: 0, output: 10_000_000 });
  });

  it('says how fast it reads and writes', () => {
    const times = { prompt_eval_count: 500, prompt_eval_cached_count: 100, prompt_eval_duration: 2e9, eval_count: 20, eval_duration: 1e9 };
    expect(read(line({ message: {}, done: true, ...times })).timing).toEqual({ read: 400, readMs: 2_000, written: 20, writeMs: 1_000 });
    const timings = { prompt_n: 400, prompt_ms: 2_000, predicted_n: 20, predicted_ms: 1_000 };
    expect(read(event({ choices: [], usage: { prompt_tokens: 500 }, timings })).timing).toEqual({ read: 400, readMs: 2_000, written: 20, writeMs: 1_000 });
    expect(read(DONE).timing).toBeNull();
  });
});
