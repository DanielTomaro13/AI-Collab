import { createHash } from 'node:crypto';
import { TOOL_LIMITS } from '../../shared/connections.js';
import { hasHidden } from '../changes/lines.js';
import { toolDigest } from './digest.js';
import { isObject } from './json-rpc.js';
import type { ConnectionTool, JsonObject, RawTool, ToolList } from './types.js';

/** The strictest of the four programs takes 64 characters, with a part of its own in front. */
const MAX_NAME = 40;
/** The front part of the app's own tools. */
const OWN_SLUG = 'app';
const SLUG = /^[a-z][a-z0-9]{1,13}$/;
const FIELD_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** Parts of a schema, before the parts it refers to have been put in place. More is never looked at. */
const MAX_PARTS = 5_000;
/** How deep the parts may lie in each other. Some programs read none of the tools when one lies deeper. */
const MAX_DEPTH = 60;
/** Hints for checking a value that all four programs know. Some leave out a tool with any other one. */
const KNOWN_FORMATS = new Set(['date-time', 'date', 'time', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uri', 'uuid']);
/** Texts of the service for the agents. */
const TEXTS = new Set(['title', 'description']);
/** Hold names of the service's own fields and not words of the schema. */
const FIELD_MAPS = new Set(['properties', 'dependentSchemas']);
const SCHEMAS = new Set(['items', 'prefixItems', 'contains', 'additionalProperties', 'propertyNames', 'anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else']);
/**
 * Say what a value has to be. Every other word is left out, because agents would read whatever stands behind it. A
 * `pattern` as well: the programs read it in different ways, and one does not start with a pattern that it does not know.
 */
const VALUES = new Set([
  'type', 'const', 'dependentRequired', 'nullable', 'uniqueItems', 'multipleOf',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains',
]);
const LISTS = new Set(['enum', 'required']);
const LOOKING_UP = new Set(['get', 'list', 'search', 'read', 'fetch']);

/** Why agents cannot use a tool, in a sentence for the owner. */
class Unusable extends Error {}

const shortHash = (text: string, chars: number): string => createHash('sha256').update(text).digest('hex').slice(0, chars);

const inWords = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** A text of a service without characters that nobody sees, so that the owner reads what the agents read. */
export function plainText(text: string, maxChars: number): string {
  const start = text.slice(0, maxChars * 10).replace(/\p{Zs}/gu, ' ').replace(/\r\n?/g, '\n');
  const seen = [...start].filter((char) => !hasHidden(char) && !/\p{Cs}/u.test(char));
  return seen.length > maxChars ? `${seen.slice(0, maxChars - 1).join('')}…` : seen.join('');
}

/** For names and titles. */
export const oneLine = (text: string, maxChars: number): string => plainText(text.replace(/\s+/g, ' ').trim(), maxChars);

/** A free front part for the names of a connection's tools, as close to `wish` as possible. */
export function freeSlug(wish: string, taken: readonly string[]): string {
  const plain = wish.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^[0-9]+/, '').slice(0, 14);
  const base = SLUG.test(plain) ? plain : 'service';
  const isFree = (slug: string): boolean => slug !== OWN_SLUG && !taken.includes(slug);
  for (let n = 1; ; n += 1) {
    const slug = n === 1 ? base : `${base.slice(0, 14 - String(n).length)}${n}`;
    if (isFree(slug)) return slug;
  }
}

/** The name that agents call a tool by: `<slug>_<tool>`, never the same as one in `taken`. */
export function givenName(slug: string, tool: string, taken: ReadonlySet<string>): string {
  const plain = [slug, inWords(tool)].filter(Boolean).join('_');
  if (plain !== slug && plain.length <= MAX_NAME && !taken.has(plain)) return plain;
  for (let chars = 4; ; chars += 4) {
    const ending = `_${shortHash(tool, chars)}`;
    const name = `${plain.slice(0, MAX_NAME - ending.length).replace(/_$/, '')}${ending}`;
    if (!taken.has(name)) return name;
  }
}

/** The part of the schema that `#/$defs/page` names. */
function partAt(root: JsonObject, place: string): unknown {
  if (!place.startsWith('#')) throw new Unusable('What it needs is described somewhere else on the web.');
  const steps = decodeURIComponent(place.slice(1)).split('/').slice(1);
  const part = steps.reduce<unknown>((inner, step) => {
    const name = step.replaceAll('~1', '/').replaceAll('~0', '~');
    return typeof inner === 'object' && inner !== null && Object.hasOwn(inner, name) ? (inner as JsonObject)[name] : undefined;
  }, root);
  if (part === undefined) throw new Unusable('What it needs is described in a part that is missing.');
  return part;
}

/** Writes a schema in the few words that all four programs understand, with every part in its place. */
class Simplifier {
  private parts = 0;

  constructor(private readonly root: JsonObject) {}

  schema(part: unknown, within: readonly string[] = []): JsonObject {
    if ((this.parts += 1) > MAX_PARTS) throw tooLong();
    if (!isObject(part)) return {};
    if (typeof part.$ref === 'string') {
      const { $ref: place, ...beside } = part;
      if (within.includes(place)) throw new Unusable('What it needs refers to itself, and agents cannot use that.');
      const named = partAt(this.root, place);
      return { ...this.schema(named, [...within, place]), ...this.schema(beside, within) };
    }
    const { patternProperties, ...words } = part;
    // Which names these are can only be said with a pattern.
    if (isObject(patternProperties)) words.additionalProperties = true;
    return Object.fromEntries(Object.entries(words).flatMap(([word, value]) => {
      const simple = this.word(word, value, within);
      return simple === undefined ? [] : [[word, simple]];
    }));
  }

  /** Undefined leaves the word out. */
  private word(word: string, value: unknown, within: readonly string[]): unknown {
    if (word === 'format') return KNOWN_FORMATS.has(value as string) ? value : undefined;
    if (VALUES.has(word)) return value;
    if (LISTS.has(word)) return Array.isArray(value) ? value : undefined;
    if (TEXTS.has(word)) return typeof value === 'string' ? plainText(value, TOOL_LIMITS.fieldDescriptionChars) : undefined;
    if (FIELD_MAPS.has(word)) return isObject(value) ? this.fields(value, within, word === 'properties') : undefined;
    if (!SCHEMAS.has(word)) return undefined;
    if (word === 'items' && Array.isArray(value)) return { anyOf: value.map((item) => this.schema(item, within)) };
    if (Array.isArray(value)) return value.map((item) => this.schema(item, within));
    if (typeof value === 'boolean') return value;
    return isObject(value) ? this.schema(value, within) : undefined;
  }

  private fields(fields: JsonObject, within: readonly string[], areNames: boolean): JsonObject {
    const odd = areNames ? Object.keys(fields).find((name) => !FIELD_NAME.test(name) || name === '__proto__') : undefined;
    if (odd !== undefined) throw new Unusable(`It has a field with a name that agents cannot use: “${oneLine(odd, TOOL_LIMITS.nameChars)}”.`);
    return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, this.schema(field, within)]));
  }
}

const tooLong = (): Unusable => new Unusable('The description of what it needs is too long.');

/** Programs take no choice between whole forms, so all fields stand side by side. The service still checks what it gets. */
function asOneForm(schema: JsonObject): JsonObject {
  const { anyOf, oneOf, allOf, not: _not, if: _if, then: _then, else: _else, ...form } = schema;
  const branches = (list: unknown): JsonObject[] => (Array.isArray(list) ? list.filter(isObject) : []);
  const all = [...branches(anyOf), ...branches(oneOf), ...branches(allOf), form];
  const properties = Object.assign({}, ...all.map((branch) => (isObject(branch.properties) ? branch.properties : {}))) as JsonObject;
  const needed = [...branches(allOf), form].flatMap(({ required }) => (Array.isArray(required) ? (required as unknown[]) : []));
  const required = [...new Set(needed)].filter((name) => typeof name === 'string' && Object.hasOwn(properties, name));
  const { required: _required, ...rest } = form;
  return { ...rest, type: 'object', properties, ...(required.length > 0 ? { required } : {}) };
}

const depthOf = (value: unknown): number =>
  typeof value === 'object' && value !== null ? 1 + Math.max(0, ...Object.values(value).map(depthOf)) : 0;

/** Half of a character is no text to some programs, and then they read none of the tools. */
function assertWhole(name: string, value: unknown): unknown {
  if (/\p{Cs}/u.test(name) || (typeof value === 'string' && /\p{Cs}/u.test(value))) throw new Unusable('It needs a text that agents cannot write.');
  return value;
}

/** What agents read about the values of a tool. Throws `Unusable` when it cannot be put simply. */
function simpleSchema(schema: JsonObject): JsonObject {
  const simple = asOneForm(new Simplifier(schema).schema(schema));
  if (Buffer.byteLength(JSON.stringify(simple, assertWhole)) > TOOL_LIMITS.schemaBytes || depthOf(simple) > MAX_DEPTH) throw tooLong();
  return simple;
}

/** The service says so, and the name fits. Only a first guess for the owner, who decides on the Mac. */
function seemsToLook({ name, annotations }: RawTool, slug: string): boolean {
  const [first = '', second = ''] = inWords(name).split('_');
  const isNameOfService = first.startsWith(slug) || slug.startsWith(first);
  return annotations?.readOnlyHint === true && annotations.destructiveHint !== true && LOOKING_UP.has(isNameOfService ? second : first);
}

/** A tool as the app keeps it: off, until the owner has seen it. `given` stays the same for as long as it is known. */
export function toConnectionTool(raw: RawTool, given: string): ConnectionTool {
  const tool: ConnectionTool = {
    name: raw.name,
    given,
    title: oneLine(raw.title ?? '', TOOL_LIMITS.nameChars) || titleOf(raw.name),
    description: plainText(raw.description ?? '', TOOL_LIMITS.descriptionChars),
    schema: {},
    looks: seemsToLook(raw, given.split('_')[0]!),
    rule: 'off',
    digest: toolDigest(raw),
  };
  try {
    return { ...tool, schema: simpleSchema(raw.inputSchema) };
  } catch (error) {
    const why = error instanceof Unusable ? error.message : 'What it needs is described in a form that agents cannot use.';
    return { ...tool, unusable: why };
  }
}

function titleOf(name: string): string {
  const words = inWords(name).replaceAll('_', ' ');
  return words ? `${words[0]!.toUpperCase()}${words.slice(1, TOOL_LIMITS.nameChars)}` : oneLine(name, TOOL_LIMITS.nameChars) || 'No name';
}

/** One that the service describes so badly that nothing can be read about it but its name. */
const unreadable = ({ name, why }: ToolList['unusable'][number], given: string): ConnectionTool => ({
  ...toConnectionTool({ name, inputSchema: {} }, given),
  looks: false,
  unusable: why,
});

/**
 * Compares what the app knows with what the service offers now. Whatever is new, changed or gone is off, with its
 * `news`, until the owner has looked at it on the Mac. A first look at a service is the same: everything is new.
 * What was never looked at and is gone again leaves the list, so that it does not take the place of others.
 */
export function compareTools(known: readonly ConnectionTool[], live: ToolList, slug: string): ConnectionTool[] {
  const taken = new Set(known.map(({ given }) => given));
  const nameFor = (tool: string): string => {
    const given = givenName(slug, tool, taken);
    taken.add(given);
    return given;
  };
  const make = new Map<string, (given: string) => ConnectionTool>([
    ...live.tools.map((raw) => [raw.name, (given: string) => toConnectionTool(raw, given)] as const),
    ...live.unusable.map((bad) => [bad.name, (given: string) => unreadable(bad, given)] as const),
  ]);
  const after = known.flatMap((tool): ConnectionTool[] => {
    const fresh = make.get(tool.name)?.(tool.given);
    make.delete(tool.name);
    if (!fresh) return tool.news === 'new' ? [] : [{ ...tool, rule: 'off', news: 'gone' }];
    if (fresh.digest === tool.digest && fresh.unusable === tool.unusable) return [tool.news === 'gone' ? { ...tool, news: 'new' } : tool];
    if (tool.news === 'new') return [{ ...fresh, news: 'new' }];
    const { title, description, schema } = tool;
    return [{ ...fresh, looks: tool.looks && fresh.looks, news: 'changed', before: tool.before ?? { title, description, schema } }];
  });
  const room = Math.max(0, TOOL_LIMITS.tools - after.length);
  const added = [...make].slice(0, room).map(([name, build]): ConnectionTool => ({ ...build(nameFor(name)), news: 'new' }));
  return [...after, ...added];
}
