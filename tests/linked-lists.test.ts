import { afterEach, describe, expect, it } from 'vitest';
import { OTHER_ADDRESS, knownAi } from '../src/server/linked/known-ais.js';
import { factsOf, linkTo, lookOnThisMac, modelsOf, ollamaAt, readModels, suggested } from '../src/server/linked/lists.js';
import type { OpenLink } from '../src/server/linked/types.js';
import { ollama, others, Reply, startLists, type Lists } from './stand-in-lists.js';

const servers: Lists[] = [];
afterEach(async () => void (await Promise.all(servers.splice(0).map((server) => server.close()))));
async function serve(answers: Lists['answers']): Promise<Lists> {
  const server = await startLists(answers);
  servers.push(server);
  return server;
}
const signal = AbortSignal.timeout(20_000);
const to = (server: Lists, choice = OTHER_ADDRESS, key?: string): OpenLink => {
  const known = knownAi(choice);
  return linkTo(known, { address: known.speaks === 'ollama' ? server.url : `${server.url}/v1`, place: 'this-mac', ...(key ? { key } : {}) });
};
const namesIn = (answer: unknown) => readModels(answer).models.map(({ name }) => name);

describe('a list of models', () => {
  it('may have any of the forms that servers use', () => {
    expect(namesIn({ data: [{ id: 'a' }, { id: 'b' }] })).toEqual(['a', 'b']);
    expect(namesIn({ models: [{ name: 'a:8b' }] })).toEqual(['a:8b']);
    expect(namesIn({ models: [{ key: 'maker/a', display_name: 'A' }] })).toEqual(['maker/a']);
    expect(namesIn([{ id: 'a' }, { id: 'a' }, 'text', null, {}])).toEqual(['a']);
    for (const answer of [null, 'text', 7, {}, { data: 'text' }]) expect(readModels(answer)).toEqual({ models: [], elsewhere: 0, odd: 0 });
  });

  it('leaves out what a company answers, and says how many', () => {
    const list = readModels({ models: [
      { name: 'small:8b' }, { name: 'large:120b-cloud' }, { name: 'large:cloud' },
      { name: 'mine', remote_model: 'large:120b', remote_host: 'https://models.example.com' }, { id: 'far', owned_by: 'remote' },
    ] });
    expect(list.models.map(({ name }) => name)).toEqual(['small:8b']);
    expect(list.elsewhere).toBe(4);
  });

  it('leaves out names that nobody could use, and never shows the place of a file', () => {
    const odd = ['two words', '<b>bold</b>', "it's", '`x`', 'a\u202eb', 'x'.repeat(201), '/work/models/a.gguf', '~/a.gguf', 'C:\\a.gguf'];
    const list = readModels({ data: ['fine', ...odd].map((id) => ({ id })) });
    expect(list.models.map(({ name }) => name)).toEqual(['fine']);
    expect(list.odd).toBe(odd.length);
    expect(namesIn({ data: [{ id: '/work/models/small-Q4.gguf', owned_by: 'llamacpp' }] })).toEqual(['small-Q4.gguf']);
  });

  it('leaves out models that write no text', () => {
    expect(namesIn({ data: [
      { id: 'sorts', type: 'embedding' }, { id: 'writes', type: 'llm' }, { id: 'embeds', capabilities: ['embedding'] },
      { id: 'paints', architecture: { output_modalities: ['image'] } }, { id: 'listens', capabilities: { completion_chat: false } },
    ] })).toEqual(['writes']);
  });

  it('is not longer than anybody can read', () => {
    expect(readModels({ data: Array.from({ length: 2_500 }, (_, n) => ({ id: `m${n}` })) }).models).toHaveLength(2_000);
  });

  it.each<[string, Record<string, unknown>, object]>([
    ['Ollama', { name: 'a', details: { context_length: 40_960 }, capabilities: ['completion', 'vision', 'thinking'] }, { most: 40_960, now: null, seesPictures: true, thinks: true }],
    ['LM Studio', { key: 'a', type: 'llm', max_context_length: 131_072, capabilities: { vision: false }, loaded_instances: [{ config: { context_length: 4_096 } }] }, { most: 131_072, now: 4_096, seesPictures: false }],
    ['llama.cpp', { id: 'a', owned_by: 'llamacpp', meta: { n_ctx: 8_192 } }, { most: 8_192, now: 8_192, seesPictures: null }],
    ['vLLM', { id: 'a', owned_by: 'vllm', max_model_len: 32_768 }, { most: 32_768, now: 32_768 }],
    ['OpenRouter', { id: 'a', context_length: 200_000, pricing: { prompt: '0.0000005', completion: '0.0000015' }, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } }, { most: 200_000, now: null, seesPictures: true, price: { in: 0.5, out: 1.5 } }],
    ['Kimi', { id: 'a', context_length: 262_144, supports_image_in: true }, { most: 262_144, seesPictures: true, price: null }],
  ])('is read as %s says it', (_, entry, facts) => {
    expect(readModels({ data: [entry] }).models[0]).toMatchObject({ name: entry.id ?? entry.key ?? entry.name, ...facts });
  });

  it('counts with the dearest and the smallest of the companies that may answer', () => {
    const providers = [
      { provider: 'one', status: 'live', context_length: 128_000, pricing: { input: 0.3, output: 4 } },
      { provider: 'two', status: 'live', context_length: 64_000, pricing: { input: 0.5, output: 2 } },
      { provider: 'three', status: 'error', context_length: 1_000, pricing: { input: 99, output: 99 } },
    ];
    expect(readModels({ data: [{ id: 'a', providers }] }).models[0]).toMatchObject({ most: 64_000, price: { in: 0.5, out: 4 } });
  });

  it('takes no number that cannot be', () => {
    for (const pricing of [{ prompt: '-1', completion: '-1' }, { prompt: 'free', completion: '0' }, { prompt: '9', completion: '9' }, { prompt: '', completion: '' }]) {
      expect(readModels({ data: [{ id: 'a', pricing }] }).models[0]!.price).toBeNull();
    }
    for (const context_length of [-1, 0, 1e12, 'much', null]) expect(readModels({ data: [{ id: 'a', context_length }] }).models[0]!.most).toBeNull();
    expect(readModels({ data: [{ id: 'a', pricing: { prompt: '0', completion: '0' } }] }).models[0]!.price).toEqual({ in: 0, out: 0 });
  });
});

describe('asking a server for its models', () => {
  it('uses the way of each one', async () => {
    const own = await serve(ollama());
    expect((await modelsOf(to(own, 'ollama'), signal))!.models.map(({ name }) => name)).toEqual(['small:8b', 'tiny:1b']);
    const studio = await serve({ '/api/v1/models': { models: [{ key: 'maker/small', type: 'llm' }, { key: 'sorts', type: 'embedding' }] }, ...others(['wrong']) });
    expect((await modelsOf(to(studio, 'lm-studio'), signal))!.models.map(({ name }) => name)).toEqual(['maker/small']);
    const older = await serve(others(['maker/small']));
    expect((await modelsOf(to(older, 'lm-studio'), signal))!.models.map(({ name }) => name)).toEqual(['maker/small']);
  });

  it('says when there is no list, when it wants another key, and when it has a problem', async () => {
    const at = async (answer: unknown, key?: string) => modelsOf(to(await serve({ '/v1/models': answer }), OTHER_ADDRESS, key), signal);
    expect(await at(undefined)).toBeNull();
    expect(await at('<html>Welcome</html>')).toBeNull();
    expect(await at({ hello: 'you' })).toBeNull();
    expect(await at({ data: [] })).toEqual({ models: [], elsewhere: 0, odd: 0 });
    await expect(at(new Reply(401))).rejects.toMatchObject({ kind: 'sign_in', message: 'It wants a key.' });
    await expect(at(new Reply(403), 'made-up-key')).rejects.toMatchObject({ kind: 'sign_in', message: 'It did not take this key.' });
    await expect(at(new Reply(503))).rejects.toMatchObject({ kind: 'away' });
  });

  it('takes no list that is far too long', async () => {
    const server = await serve(others(['x'.repeat(3 * 1024 * 1024)]));
    await expect(modelsOf(to(server), signal)).rejects.toThrow();
  });
});

describe('what one model says about itself', () => {
  it('comes from the place where each server has it, and never fails', async () => {
    const own = await serve(ollama([{ name: 'small:8b', most: 131_072, can: ['completion', 'vision'] }]));
    expect(await factsOf(to(own, 'ollama'), 'small:8b', signal)).toEqual({ most: 131_072, seesPictures: true, thinks: false });
    expect(await factsOf(to(own, 'ollama'), 'gone', signal)).toEqual({});
    const cpp = await serve({ '/props': { default_generation_settings: { n_ctx: 8_192 }, modalities: { vision: true }, model_path: '/work/models/a.gguf' } });
    expect(await factsOf(to(cpp, 'llama-cpp'), 'a.gguf', signal)).toEqual({ now: 8_192, seesPictures: true });
    expect(cpp.asked[0]!.what).toBe('GET /props?model=a.gguf');
    const older = await serve({});
    expect(await factsOf(to(older, 'llama-cpp'), 'a.gguf', signal)).toEqual({});
    await older.close();
    expect(await factsOf(to(older, 'llama-cpp'), 'a.gguf', signal)).toEqual({});
  });
});

describe('whether Ollama is there', () => {
  it('is told by what only the real one knows, and by its version', async () => {
    const at = async (answers: Lists['answers']) => ollamaAt(to(await serve(answers), 'ollama'), signal);
    expect(await at(ollama())).toBe('yes');
    expect(await at(ollama([], '0.0.0'))).toBe('yes');
    const withoutLock = (version: string) => at({ ...ollama([], version), '/api/show': new Reply(404, { error: "model 'x:cloud:local' not found" }) });
    expect(await withoutLock('0.17.9')).toBe('old');
    // Another program that says it was Ollama, which cannot promise anything.
    expect(await withoutLock('0.40.0')).toBe('no');
    expect(await withoutLock('0.0.0')).toBe('no');
    expect(await at(others())).toBe('no');
  });
});

describe('looking on this Mac', () => {
  const look = (servers: [Lists, string, string?][]) => lookOnThisMac(signal, servers.map(([{ port }, choice, name]) => ({ port, choice, ...(name ? { name } : {}) })));

  it('finds who answers, and calls it by its name only when it says so', async () => {
    const [own, studio, cpp, other, page] = await Promise.all([
      serve(ollama()), serve(others()), serve(others([{ id: 'a', owned_by: 'llamacpp' }])), serve(others()), serve({ '/v1/models': '<html>A page of somebody</html>' }),
    ]);
    const gone = await serve({});
    await gone.close();
    const found = await look([[own, 'ollama'], [studio, 'lm-studio'], [cpp, 'llama-cpp'], [other, 'llama-cpp'], [page, 'other'], [gone, 'ollama']]);
    expect(found).toEqual([
      { choice: 'ollama', name: 'Ollama', address: own.url },
      { choice: 'lm-studio', name: 'LM Studio', address: `${studio.url}/v1` },
      { choice: 'llama-cpp', name: 'llama.cpp', address: `${cpp.url}/v1` },
      { choice: 'other', name: `A program at ${other.port}`, address: `${other.url}/v1` },
    ]);
  });

  it('sees one that wants a key, and does nothing but look', async () => {
    const locked = await serve({ '/v1/models': new Reply(401) });
    expect(await look([[locked, 'other', 'Jan']])).toEqual([{ choice: 'other', name: 'Jan', address: `${locked.url}/v1` }]);
    expect(locked.asked.map(({ what }) => what)).toEqual(['GET /v1/models']);
    expect(locked.asked[0]!.headers.authorization).toBeUndefined();
  });
});

describe('a suggestion', () => {
  it('is only what the server has', () => {
    const deepseek = knownAi('deepseek');
    const list = readModels({ data: [{ id: 'deepseek-v4-pro' }] });
    expect(suggested(deepseek, list, 'deep')).toBe('deepseek-v4-pro');
    expect(suggested(deepseek, list, 'fast')).toBeUndefined();
    expect(suggested(deepseek, null, 'fast')).toBeUndefined();
  });
});
