import type { QualityTier } from '../../shared/types.js';
import { isObject } from '../connections/json-rpc.js';
import { OWN_PORTS, readText } from '../connections/safe-fetch.js';
import { ServiceError, type JsonObject } from '../connections/types.js';
import { askServer, type AskOptions } from './ask.js';
import { knownAi, type KnownAi } from './known-ais.js';
import { newLinkedId } from './names.js';
import { scrubKey } from './permit.js';
import { NEW_SETTINGS, type LinkedAi, type OpenLink, type Permit, type Price } from './types.js';

/* What a server says about its models. Every text from there is only shown, and a name goes back only to that server. */

const LIST_MS = 10_000;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 2_000;
const LOOK_MS = 1_000;
const MAX_LOOK_BYTES = 64 * 1024;
/** Prices are for a million tokens. Nobody asks for more than this. */
const MAX_PRICE = 100_000;

export interface Model {
  name: string;
  /** Most tokens that it takes in at once. Null: the server does not say. */
  most: number | null;
  /** What it has room for right now, where the owner sets that in the other program. */
  now: number | null;
  seesPictures: boolean | null;
  thinks: boolean | null;
  price: Price | null;
}

export interface ModelList {
  models: Model[];
  /** So many are left out, because another company answers them. */
  elsewhere: number;
  /** So many are left out, because their name cannot be used. */
  odd: number;
}

/** Letters, digits and the signs that names of models have. Nothing that means something on a page or in a command. */
const MODEL_NAME = /^[!-~]{1,200}$/;
/** Not the key either: a name is kept in the database and shown on the phone. */
export const isNameOfModel = (name: string, permit: Pick<Permit, 'key'> = {}): boolean =>
  MODEL_NAME.test(name) && !/[<>"'\\`]/.test(name) && scrubKey(permit, name) === name;

const numberIn = (value: unknown, most: number): number | null => {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= most ? number : null;
};
/** Tokens. */
const roomIn = (...values: unknown[]): number | null => {
  for (const value of values) {
    const tokens = numberIn(value, 1e8);
    if (tokens) return Math.floor(tokens);
  }
  return null;
};
const inside = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((at, name) => (isObject(at) ? at[name] : undefined), value);
const listOf = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isObject) : []);
const has = (value: unknown, word: string): boolean | null => (Array.isArray(value) ? value.includes(word) : null);

/** OpenRouter: dollars for one token, as text. Hugging Face: for a million, for each company that may answer. */
function priceIn(entry: JsonObject): Price | null {
  const [perIn, perOut] = [numberIn(inside(entry, 'pricing', 'prompt'), 1), numberIn(inside(entry, 'pricing', 'completion'), 1)];
  if (perIn !== null && perOut !== null) return { in: rounded(perIn * 1e6), out: rounded(perOut * 1e6) };
  // Nobody knows which of them will answer, so the highest counts.
  const all = companiesIn(entry).flatMap(({ pricing }) => {
    const [input, output] = [numberIn(inside(pricing, 'input'), MAX_PRICE), numberIn(inside(pricing, 'output'), MAX_PRICE)];
    return input === null || output === null ? [] : [{ in: input, out: output }];
  });
  if (all.length === 0) return null;
  return { in: Math.max(...all.map((price) => price.in)), out: Math.max(...all.map((price) => price.out)) };
}
const rounded = (dollars: number): number => Number(dollars.toFixed(6));
const companiesIn = (entry: JsonObject): JsonObject[] => listOf(entry.providers).filter(({ status }) => status !== 'error');
/** The one with the least room may answer. */
const leastOfCompanies = (entry: JsonObject): number | null => {
  const all = companiesIn(entry).flatMap(({ context_length: room }) => roomIn(room) ?? []);
  return all.length > 0 ? Math.min(...all) : null;
};

/** Ollama and Jan also list models that a company answers. */
const isElsewhere = (entry: JsonObject, name: string): boolean =>
  Boolean(entry.remote_model ?? entry.remote_host) || entry.owned_by === 'remote' || /[:-]cloud$/.test(name);

/** Such as models that only sort or paint. A server that does not say what a model is for lists it as well. */
const isForTexts = (entry: JsonObject): boolean =>
  (entry.type === undefined || !['embedding', 'decision'].includes(String(entry.type))) &&
  has(entry.capabilities, 'completion') !== false &&
  inside(entry, 'capabilities', 'completion_chat') !== false &&
  has(inside(entry, 'architecture', 'output_modalities'), 'text') !== false;

/** llama.cpp calls a model by the place of its file. It answers to any name, and nobody else has to know that place. */
const nameIn = (entry: JsonObject): string => {
  const name = String(entry.key ?? entry.id ?? entry.name ?? entry.model ?? '');
  return entry.owned_by === 'llamacpp' ? (name.split(/[/\\]/).at(-1) ?? '') : name;
};
const isPlaceOfFile = (name: string): boolean => /^(?:[/~.]|[A-Za-z]:[/\\])/.test(name);

function modelIn(entry: JsonObject, name: string): Model {
  const { capabilities } = entry;
  const instances = listOf(entry.loaded_instances);
  const taken = has(inside(entry, 'architecture', 'input_modalities'), 'image');
  const vision = inside(entry, 'capabilities', 'vision') ?? entry.supports_image_in ?? entry.supports_vision ?? has(capabilities, 'vision') ?? taken;
  const thinks = has(capabilities, 'thinking');
  return {
    name,
    most: roomIn(
      leastOfCompanies(entry),
      entry.context_length,
      entry.max_context_length,
      entry.max_model_len,
      entry.context_window,
      inside(entry, 'details', 'context_length'),
      inside(entry, 'meta', 'n_ctx'),
    ),
    now: roomIn(...instances.map((one) => inside(one, 'config', 'context_length')), inside(entry, 'meta', 'n_ctx'), entry.max_model_len),
    seesPictures: typeof vision === 'boolean' ? vision : null,
    thinks,
    price: priceIn(entry),
  };
}

/** Reads the lists of every server that the app knows: `data`, `models`, or a list by itself. */
export function readModels(answer: unknown, permit?: Pick<Permit, 'key'>): ModelList {
  const given = isObject(answer) ? (Array.isArray(answer.data) ? answer.data : answer.models) : answer;
  const list: ModelList = { models: [], elsewhere: 0, odd: 0 };
  const seen = new Set<string>();
  for (const entry of listOf(given)) {
    const name = nameIn(entry);
    if (!name || seen.has(name) || !isForTexts(entry)) continue;
    seen.add(name);
    if (isElsewhere(entry, name)) list.elsewhere += 1;
    else if (!isNameOfModel(name, permit) || isPlaceOfFile(name)) list.odd += 1;
    else if (list.models.length < MAX_MODELS) list.models.push(modelIn(entry, name));
  }
  return list;
}

/** What a server answers to one short request. `null`: it does not know the address, or this is no answer of it. */
async function askFor(link: OpenLink, path: string, o: Omit<AskOptions, 'signal'> & { signal: AbortSignal; ms?: number; maxBytes?: number }): Promise<{ status: number; body: unknown }> {
  const { ms = LIST_MS, maxBytes = MAX_LIST_BYTES, signal, ...rest } = o;
  const late = AbortSignal.timeout(ms);
  try {
    const response = await askServer(link, path, { ...rest, signal: AbortSignal.any([signal, late]) });
    const text = await readText(response, maxBytes);
    return { status: response.status, body: parsed(text) };
  } catch (error) {
    if (late.aborted && !signal.aborted) throw new ServiceError('slow', 'It took too long to answer.');
    throw error;
  }
}
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const isGood = (status: number): boolean => status >= 200 && status < 300;

/**
 * The models of a server, best known first where it says more in a second place. Null: it answers, but has no list.
 * Throws a `ServiceError` when it does not answer or does not take the key.
 */
export async function modelsOf(link: OpenLink, signal: AbortSignal): Promise<ModelList | null> {
  const known = knownAi(link.ai.choice);
  if (known.key === 'lm-studio') {
    // Here it also says how much room each model has, and what it can see. An older one does not know the address.
    const { status, body } = await askFor(link, known.facts!, { fromTop: true, signal });
    if (isGood(status) && isObject(body)) return readModels(body, link.permit);
  }
  const { status, body } = await askFor(link, link.ai.speaks === 'ollama' ? '/api/tags' : known.list, { signal });
  if (status === 401 || status === 403) throw new ServiceError('sign_in', link.permit.key ? 'It did not take this key.' : 'It wants a key.');
  if (status >= 500 || status === 429) throw new ServiceError('away', `It answers, but only with an error (${status}).`);
  const looksLikeOne = isGood(status) && (Array.isArray(body) || (isObject(body) && (Array.isArray(body.data) || Array.isArray(body.models))));
  return looksLikeOne ? readModels(body, link.permit) : null;
}

/** What only one model says about itself, once it was chosen. Never fails: then nothing is known. */
export async function factsOf(link: OpenLink, name: string, signal: AbortSignal): Promise<Partial<Omit<Model, 'name'>>> {
  const { choice, speaks } = link.ai;
  try {
    if (speaks === 'ollama') {
      const { status, body } = await askFor(link, '/api/show', { method: 'POST', body: JSON.stringify({ model: name }), signal });
      if (!isGood(status) || !isObject(body)) return {};
      const info = isObject(body.model_info) ? body.model_info : {};
      const length = Object.keys(info).find((key) => key.endsWith('.context_length'));
      const { capabilities } = body;
      return { most: roomIn(length && info[length]), seesPictures: has(capabilities, 'vision'), thinks: has(capabilities, 'thinking') };
    }
    if (choice === 'llama-cpp') {
      const { status, body } = await askFor(link, `/props?model=${encodeURIComponent(name)}`, { fromTop: true, signal });
      if (!isGood(status)) return {};
      const vision = inside(body, 'modalities', 'vision');
      return { now: roomIn(inside(body, 'default_generation_settings', 'n_ctx')), ...(typeof vision === 'boolean' ? { seesPictures: vision } : {}) };
    }
    if (choice === 'lm-studio') return (await modelsOf(link, signal))?.models.find((model) => model.name === name) ?? {};
  } catch (error) {
    if (signal.aborted) throw error;
  }
  return {};
}

/** Since this version `:local` behind the name of a model keeps a question on that computer. */
const OLLAMA_WITH_LOCK = [0, 18] as const;

/** `old`: an Ollama that cannot promise yet that a question stays there. `no`: another program. */
export async function ollamaAt(link: OpenLink, signal: AbortSignal): Promise<'yes' | 'old' | 'no'> {
  const { status, body } = await askFor(link, '/api/version', { fromTop: true, signal, maxBytes: MAX_LOOK_BYTES });
  const version = isGood(status) ? inside(body, 'version') : undefined;
  if (typeof version !== 'string') return 'no';
  // Other programs say they were Ollama. Only the real one knows that these two words cannot stand together.
  const lock = await askFor(link, '/api/show', { method: 'POST', body: JSON.stringify({ model: 'x:cloud:local' }), fromTop: true, signal, maxBytes: MAX_LOOK_BYTES });
  if (lock.status === 400 && /:local.*:cloud/.test(String(inside(lock.body, 'error')))) return 'yes';
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const isOld = major < OLLAMA_WITH_LOCK[0] || (major === OLLAMA_WITH_LOCK[0] && minor < OLLAMA_WITH_LOCK[1]);
  // A development build calls itself 0.0.0 and would have passed the test above.
  return isOld && version !== '0.0.0' ? 'old' : 'no';
}

/** Something that is not linked yet, so that it can be asked. */
export const linkTo = (known: Pick<KnownAi, 'key' | 'speaks' | 'thinks'>, permit: OpenLink['permit'], more: Partial<LinkedAi> = {}): OpenLink => ({
  ai: {
    id: newLinkedId(), name: '', short: '', letters: '', colour: 1, choice: known.key, speaks: known.speaks, place: permit.place, placeName: '',
    address: permit.address, settings: { ...NEW_SETTINGS, thinks: known.thinks }, byItself: false, isOn: false, createdAt: 0, updatedAt: 0, removedAt: null, ...more,
  },
  permit,
});

export interface FoundHere {
  /** A key of `KNOWN_AIS`. */
  choice: string;
  name: string;
  address: string;
}

/** Where programs with models listen on this Mac. */
const LOOKS: ReadonlyArray<{ port: number; choice: string; name?: string }> = [
  { port: 11434, choice: 'ollama' },
  { port: 1234, choice: 'lm-studio' },
  { port: 1337, choice: 'other', name: 'Jan' },
  { port: 9931, choice: 'llama-cpp' },
  { port: 8080, choice: 'llama-cpp' },
  { port: 8000, choice: 'other' },
];
/** Who calls itself so in its list. */
const OWNERS: Record<string, { choice: string; name: string }> = {
  llamacpp: { choice: 'llama-cpp', name: 'llama.cpp' },
  vllm: { choice: 'other', name: 'vLLM' },
};

/**
 * Asks once at each usual port of this Mac who is there. Only when the owner presses the button for it. It links
 * nothing, and nothing leaves the Mac. `ports`: only tests set it.
 */
export async function lookOnThisMac(signal: AbortSignal, ports: typeof LOOKS = LOOKS): Promise<FoundHere[]> {
  const looks = ports.filter(({ port }) => !OWN_PORTS.has(port)).map(async ({ port, choice, name }): Promise<FoundHere[]> => {
    const known = knownAi(choice);
    const top = `http://127.0.0.1:${port}`;
    const isOllama = known.speaks === 'ollama';
    const link = linkTo(known, { address: isOllama ? top : `${top}/v1`, place: 'this-mac' });
    try {
      const { status, body } = await askFor(link, isOllama ? '/api/version' : '/models', { signal, ms: LOOK_MS, maxBytes: MAX_LOOK_BYTES });
      if (!isGood(status) && status !== 401) return [];
      if (isOllama) return typeof inside(body, 'version') === 'string' ? [{ choice, name: known.name, address: top }] : [];
      const list = isObject(body) && Array.isArray(body.data) ? listOf(body.data) : null;
      if (!list && status !== 401) return [];
      const owner = OWNERS[String(list?.[0]?.owned_by)];
      // On a port that many programs use, only the one that says its name is called by it.
      const usual = choice === 'llama-cpp' ? { choice: 'other', name: `A program at ${port}` } : { choice, name: name ?? (choice === 'other' ? `A program at ${port}` : known.name) };
      return [{ ...usual, ...owner, address: link.permit.address }];
    } catch {
      return [];
    }
  });
  return (await Promise.all(looks)).flat();
}

/** One of the names in the list, if it is there. */
export const suggested = (known: KnownAi, list: ModelList | null, quality: QualityTier): string | undefined =>
  list?.models.find((model) => model.name === known.models?.[quality])?.name;
