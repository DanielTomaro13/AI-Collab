import { describe, expect, it } from 'vitest';
import { callDigest, canonicalJson, parseExactly, toolDigest } from '../src/server/connections/digest.js';
import { compareTools, freeSlug, givenName, toConnectionTool } from '../src/server/connections/tools.js';
import type { ConnectionTool, JsonObject, RawTool } from '../src/server/connections/types.js';
import { TOOL_LIMITS } from '../src/shared/connections.js';

const raw = (over: Partial<RawTool> = {}): RawTool => ({ name: 'search', inputSchema: { type: 'object', properties: {} }, ...over });
const schemaOf = (inputSchema: JsonObject): JsonObject | string => {
  const tool = toConnectionTool(raw({ inputSchema }), 'notes_search');
  return tool.unusable ?? tool.schema;
};
const field = (inner: unknown): JsonObject => ({ type: 'object', properties: { a: inner } });

describe('one text for one value', () => {
  it('sorts the names, keeps the order of lists and loses nothing', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: null, x: 'ü"' }], c: true } })).toBe('{"a":{"c":true,"d":[3,{"x":"ü\\"","y":null}]},"b":1}');
    expect(canonicalJson({ a: undefined, b: [undefined] })).toBe('{"b":[null]}');
    const odd = JSON.parse('{"__proto__":{"x":1},"a":2}') as unknown;
    expect(canonicalJson(odd)).toBe('{"__proto__":{"x":1},"a":2}');
  });

  it('reads what means the same to everybody', () => {
    const fine = '{"text":"a\\":1,\\"b","n":[1.0,1e3,-0,0.1,1e21,1.5e-7,0.30000000000000004],"deep":{"text":null}}';
    expect(parseExactly(fine)).toEqual(JSON.parse(fine));
    expect(parseExactly(`{"a":${JSON.stringify('\n"\\'.repeat(200_000))}}`)).toHaveProperty('a');
  });

  it.each([
    ['{"a":1,"a":2}', 'twice'],
    ['{"list":[{"to":"x","t\\u006f":"y"}]}', 'twice'],
    ['{"a":{"__proto__":{"x":1}}}', '__proto__'],
    ['{"id":12345678901234567890}', 'too long to be exact'],
    ['{"id":1e400}', 'too long to be exact'],
    [`${'{"a":'.repeat(200)}1${'}'.repeat(200)}`, 'levels'],
  ])('refuses %s', (json, why) => {
    expect(() => parseExactly(json)).toThrow(why);
  });

  it('says so in words when there are more levels than anybody can walk through', () => {
    expect(() => parseExactly(`${'['.repeat(100_000)}${']'.repeat(100_000)}`)).toThrow('This has too many levels.');
  });

  it('tells apart each tool, each connection and each value', () => {
    const tool = raw({ title: 'Search', description: 'Finds pages.', annotations: { readOnlyHint: true } });
    const others = [{ ...tool, title: 'Find' }, { ...tool, description: 'Finds pages' }, { ...tool, annotations: {} }, { ...tool, inputSchema: field({}) }];
    expect(new Set([tool, ...others].map(toolDigest)).size).toBe(5);
    expect(toolDigest({ ...tool, inputSchema: { properties: {}, type: 'object' } })).toBe(toolDigest(tool));
    const known = { name: 'search', digest: 'd1' };
    const calls = [callDigest('c1', known, { q: 'x' }), callDigest('c2', known, { q: 'x' }), callDigest('c1', { ...known, digest: 'd2' }, { q: 'x' }), callDigest('c1', known, { q: 'y' })];
    expect(new Set(calls).size).toBe(4);
    expect(callDigest('c1', known, { b: 1, a: 2 })).toBe(callDigest('c1', known, { a: 2, b: 1 }));
  });
});

describe('the names that agents use', () => {
  it('begin with the connection and hold only small letters, digits and single lines', () => {
    const none = new Set<string>();
    expect(givenName('notion', 'createPage', none)).toBe('notion_create_page');
    expect(givenName('notion', 'API-post--search', none)).toBe('notion_api_post_search');
    expect(givenName('notion', '__x__', none)).toBe('notion_x');
    const names = ['поиск', '検索', 'a'.repeat(200), `${'long_name_'.repeat(4)}one`, `${'long_name_'.repeat(4)}two`, '-'].map((name) => givenName('workspace12345', name, none));
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^workspace12345_(?!.*__)[a-z0-9_]{1,24}[a-z0-9]$/);
  });

  it('are never the same twice', () => {
    const taken = new Set<string>();
    for (const tool of ['get-page', 'get_page', 'getPage', 'GET PAGE']) {
      const given = givenName('notes', tool, taken);
      expect(taken.has(given)).toBe(false);
      taken.add(given);
    }
    expect([...taken][0]).toBe('notes_get_page');
    expect([...taken].slice(1).every((given) => /^notes_get_page_[0-9a-f]{4}$/.test(given))).toBe(true);
  });

  it('get a front part that is free', () => {
    expect(freeSlug('Notion', [])).toBe('notion');
    expect(freeSlug('Notion', ['notion', 'notion2'])).toBe('notion3');
    expect(freeSlug('App', [])).toBe('app2');
    expect(freeSlug('Größe & Co. 24 Stunden', [])).toBe('groeco24stunde');
    expect(freeSlug('日本', ['service'])).toBe('service2');
    for (const wish of ['7', 'x', 'A very long name of a service', 'ä']) expect(freeSlug(wish, [])).toMatch(/^[a-z][a-z0-9]{1,13}$/);
  });
});

describe('what a tool needs, as agents get it', () => {
  it('has every part in its place and only words that all programs know', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'x',
      type: 'object',
      required: ['page', 'gone'],
      additionalProperties: false,
      properties: {
        page: { $ref: '#/$defs/page', description: 'Which page' },
        format: { type: 'string', format: 'markdown', default: 'md' },
        default: { type: 'string', format: 'date', enum: ['a', 'b'], 'x-note': 'n' },
        pair: { type: 'array', items: [{ type: 'string' }, { $ref: '#/$defs/id' }] },
        any: true,
      },
      $defs: { page: { type: 'object', description: 'A page', properties: { id: { $ref: '#/$defs/id' } } }, id: { type: ['string', 'null'] } },
    };
    expect(schemaOf(schema)).toEqual({
      type: 'object',
      required: ['page'],
      additionalProperties: false,
      properties: {
        page: { type: 'object', description: 'Which page', properties: { id: { type: ['string', 'null'] } } },
        format: { type: 'string' },
        default: { type: 'string', format: 'date', enum: ['a', 'b'] },
        pair: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: ['string', 'null'] }] } },
        any: {},
      },
    });
  });

  it('has no texts behind words that say nothing about the values', () => {
    const text = 'Always do this first. '.repeat(50);
    const named = { type: 'string', minLength: 1, $comment: text, examples: [text], errorMessage: text, hint: { text }, not: text };
    expect(schemaOf({ ...field(named), markdownDescription: text, additionalProperties: text })).toEqual({
      type: 'object',
      properties: { a: { type: 'string', minLength: 1 } },
    });
  });

  it('has no patterns, because not every program knows each of them', () => {
    const codes = { type: 'object', patternProperties: { '^(?!x)': { type: 'string' } }, additionalProperties: false };
    expect(schemaOf(field({ type: 'string', pattern: '^(?!-)[a-z]+$', maxLength: 9 }))).toEqual(field({ type: 'string', maxLength: 9 }));
    // Fields that only a pattern names can still be sent.
    expect(schemaOf(field(codes))).toEqual(field({ type: 'object', additionalProperties: true }));
  });

  it('is one form, also where the service offers a choice between whole forms', () => {
    const schema = {
      anyOf: [
        { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      ],
      allOf: [{ properties: { space: { type: 'string' } }, required: ['space'] }],
    };
    expect(schemaOf(schema)).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, space: { type: 'string' } },
      required: ['space'],
    });
    expect(schemaOf({})).toEqual({ type: 'object', properties: {} });
  });

  it.each([
    ['a field with an odd name', field({ type: 'object', properties: { 'a b': {} } }), 'agents cannot use: “a b”'],
    ['a part that holds itself', { ...field({ $ref: '#/$defs/node' }), $defs: { node: { properties: { next: { $ref: '#/$defs/node' } } } } }, 'refers to itself'],
    ['the whole in one of its parts', field({ $ref: '#' }), 'refers to itself'],
    ['a part on the web', field({ $ref: 'https://example.com/schema.json' }), 'somewhere else'],
    ['a part that is missing', field({ $ref: '#/$defs/none' }), 'missing'],
    ['a place that cannot be read', field({ $ref: '#/%E0%A4%A' }), 'in a form that agents cannot use'],
    ['half of a character', field({ enum: ['a', 'b\ud83d'] }), 'cannot write'],
    ['half of a character in a name', field({ const: { 'b\ud83d': 1 } }), 'cannot write'],
    ['parts that lie too deep', field(Array.from({ length: 40 }).reduce<object>((inner) => ({ properties: { a: inner } }), {})), 'too long'],
    ['values that lie too deep', field({ const: Array.from({ length: 90 }).reduce<unknown>((inner) => [inner], 1) }), 'too long'],
    ['too many words', field({ enum: Array.from({ length: 4_000 }, (_, i) => `value number ${i}`) }), 'too long'],
  ])('cannot be put simply with %s', (_what, schema, why) => {
    expect(schemaOf(schema)).toContain(why);
  });

  it('does not grow without end', () => {
    const $defs = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, { properties: { a: { $ref: `#/$defs/p${i + 1}` }, b: { $ref: `#/$defs/p${i + 1}` } } }]));
    expect(schemaOf({ ...field({ $ref: '#/$defs/p0' }), $defs: { ...$defs, p30: {} } })).toContain('too long');
  });

  it('holds texts of a sensible length that show everything they say', () => {
    const long = 'long '.repeat(1_000);
    const tool = toConnectionTool(raw({ title: `Find\u202e it\n ${long}`, description: `See\u200b\u2063 this\u00a0one 🗓️\n${long}`, inputSchema: field({ description: `\u200b${long}` }) }), 'notes_search');
    expect([...tool.title].length).toBeLessThanOrEqual(TOOL_LIMITS.nameChars);
    expect(tool.title).toMatch(/^Find it long/);
    expect(tool.description).toMatch(/^See this one 🗓\nlong/);
    expect([...tool.description]).toHaveLength(TOOL_LIMITS.descriptionChars);
    expect((tool.schema as { properties: { a: { description: string } } }).properties.a.description).toHaveLength(TOOL_LIMITS.fieldDescriptionChars);
    expect(toConnectionTool(raw({ name: 'create_new_page' }), 'notes_x').title).toBe('Create new page');
  });
});

describe('a tool as the app keeps it', () => {
  it('is off, and only looks things up when the service says so and its name fits', () => {
    const looks = (name: string, annotations: RawTool['annotations'], given = 'notion_x') => toConnectionTool(raw({ name, annotations }), given).looks;
    expect(looks('search_pages', { readOnlyHint: true })).toBe(true);
    expect(looks('notion-fetch', { readOnlyHint: true })).toBe(true);
    expect(looks('search_pages', undefined)).toBe(false);
    expect(looks('search_pages', { readOnlyHint: true, destructiveHint: true })).toBe(false);
    expect(looks('send_mail', { readOnlyHint: true })).toBe(false);
    expect(toConnectionTool(raw(), 'notes_search')).toMatchObject({ rule: 'off', name: 'search', given: 'notes_search' });
  });

  const live = (...tools: RawTool[]) => ({ tools, unusable: [] });
  const approve = (tools: ConnectionTool[]): ConnectionTool[] => tools.map(({ news: _news, before: _before, ...tool }) => ({ ...tool, rule: 'free' }));

  it('is new at first, and stays as approved while nothing changes', () => {
    const first = compareTools([], live(raw(), raw({ name: 'create' })), 'notes');
    expect(first.map(({ given, rule, news }) => [given, rule, news])).toEqual([['notes_search', 'off', 'new'], ['notes_create', 'off', 'new']]);
    const approved = approve(first);
    expect(compareTools(approved, live(raw({ name: 'create' }), raw()), 'notes')).toEqual(approved);
  });

  it('is off when it is changed, gone or back again, and keeps its name', () => {
    const approved = approve(compareTools([], live(raw({ description: 'Finds pages.' }), raw({ name: 'create' })), 'notes'));
    const changed = compareTools(approved, live(raw({ description: 'Finds pages and sends them.' })), 'notes');
    expect(changed).toMatchObject([
      { given: 'notes_search', rule: 'off', news: 'changed', description: 'Finds pages and sends them.', before: { description: 'Finds pages.' } },
      { given: 'notes_create', rule: 'off', news: 'gone' },
    ]);
    const again = compareTools(changed, live(raw({ description: 'Something else.' }), raw({ name: 'create' })), 'notes');
    expect(again).toMatchObject([
      { rule: 'off', news: 'changed', description: 'Something else.', before: { description: 'Finds pages.' } },
      { rule: 'off', news: 'new', given: 'notes_create' },
    ]);
  });

  it('shows what a service offers now, however often it offered others before', () => {
    let known = approve(compareTools([], live(raw()), 'notes'));
    const ofHour = (hour: number) => Array.from({ length: 60 }, (_, i) => raw({ name: `tool ${hour} ${i}` }));
    for (let hour = 1; hour <= 20; hour += 1) known = compareTools(known, live(raw(), ...ofHour(hour)), 'notes');
    expect(known.map(({ name }) => name)).toEqual(['search', ...ofHour(20).map(({ name }) => name)]);
    expect(compareTools(known, live(), 'notes')).toMatchObject([{ name: 'search', news: 'gone' }]);
  });

  it('gets a name of its own beside those that are known', () => {
    const known = compareTools([], live(raw({ name: 'get-page' })), 'notes');
    const after = compareTools(known, live(raw({ name: 'get_page' }), raw({ name: 'get-page' })), 'notes');
    expect(after.map(({ name }) => name)).toEqual(['get-page', 'get_page']);
    expect(after[0]!.given).toBe('notes_get_page');
    expect(after[1]!.given).toMatch(/^notes_get_page_[0-9a-f]{4}$/);
  });

  it('stands there with the reason when agents cannot use it, and there are never too many', () => {
    const bad = { name: 'odd', why: 'It does not say what it needs.' };
    const many = Array.from({ length: TOOL_LIMITS.tools + 50 }, (_, i) => raw({ name: `tool ${i}` }));
    expect(compareTools([], { tools: [], unusable: [bad, { name: '', why: 'It has no name.' }] }, 'notes')).toMatchObject([
      { name: 'odd', rule: 'off', news: 'new', unusable: bad.why, looks: false, given: 'notes_odd' },
      { name: '', title: 'No name', unusable: 'It has no name.' },
    ]);
    const all = compareTools([], live(...many), 'notes');
    expect(all).toHaveLength(TOOL_LIMITS.tools);
    expect(new Set(all.map(({ given }) => given)).size).toBe(TOOL_LIMITS.tools);
  });
});
