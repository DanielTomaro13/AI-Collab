import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import type { DbClient } from '../src/server/db/client.js';
import { colourFor, lettersOf, newLinkedId, shortFor } from '../src/server/linked/names.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { NEW_SETTINGS, type LinkedAi, type LinkedSettings } from '../src/server/linked/types.js';
import { setLinkedNames } from '../src/shared/wording.js';
import { PROVIDER_IDS, isBuiltIn, type LinkedId, type ProviderId, type TransportMode } from '../src/shared/types.js';

export interface LinkedInput extends Partial<Omit<LinkedAi, 'settings'>> {
  settings?: Partial<LinkedSettings>;
}

const DAY = Date.UTC(2026, 11, 30);

/** On this Mac, large enough for teams, tested, and the app may take it by itself. */
export const STUDY: LinkedInput = {
  id: 'own:study00001',
  name: 'Study',
  choice: 'ollama',
  speaks: 'ollama',
  place: 'this-mac',
  placeName: 'Ollama',
  address: 'http://127.0.0.1:11434',
  byItself: true,
  settings: { models: { fast: 'small:8b', deep: 'small:8b' }, context: 16_384, thinks: 'ollama' },
};

/** On another computer at home, over http, so that only the owner chooses it. */
export const GARAGE: LinkedInput = {
  id: 'own:garage0001',
  name: 'Garage',
  choice: 'llama-cpp',
  speaks: 'chat',
  place: 'own-network',
  placeName: 'mini.local',
  address: 'http://mini.local:8080/v1',
  settings: { models: { fast: 'local', deep: 'local' }, context: 8_192 },
};

/** A company that costs money, which the app may take by itself. */
export const CLOUD: LinkedInput = {
  id: 'own:cloud00001',
  name: 'Cloud Example',
  choice: 'other',
  speaks: 'chat',
  place: 'company',
  placeName: 'Cloud Example (api.example.com)',
  address: 'https://api.example.com/v1',
  byItself: true,
  settings: {
    models: { fast: 'cloud-fast', deep: 'cloud-deep' },
    context: 128_000,
    mayLead: true,
    price: { fast: { in: 0.5, out: 1.5 }, deep: { in: 2, out: 8 }, from: 'owner', at: DAY },
  },
};

/** The same with a price of 0, which the owner confirmed. */
export const FREE: LinkedInput = {
  ...CLOUD,
  settings: { ...CLOUD.settings, price: { fast: { in: 0, out: 0 }, deep: { in: 0, out: 0 }, from: 'owner', at: DAY } },
};

/** A linked AI as it stands in the database. Whatever is not said is made up from its name, as on the Mac. */
export function linkedAi(input: LinkedInput = STUDY, others: readonly LinkedAi[] = []): LinkedAi {
  const { settings, ...rest } = { ...STUDY, id: newLinkedId(), ...input };
  const name = rest.name!;
  return {
    name,
    short: shortFor(name, others.map((ai) => ai.short)),
    letters: lettersOf(name),
    colour: colourFor(others.map((ai) => ai.colour)),
    choice: 'other',
    speaks: 'chat',
    place: 'company',
    placeName: name,
    address: null,
    byItself: false,
    isOn: true,
    createdAt: DAY + others.length,
    updatedAt: DAY + others.length,
    removedAt: null,
    ...rest,
    settings: { ...NEW_SETTINGS, testedAt: DAY, ...settings },
  };
}

/** Writes a row, as the page on the Mac does. Without a file for address and key, so nothing can be sent to it. */
export function addLinked(db: DbClient, input: LinkedInput = STUDY): LinkedAi {
  const ai = linkedAi(input, new LinkedStore(db).all());
  db.run(
    `INSERT INTO linked_ais (id, name, short, letters, colour, choice, speaks, place, place_name, address, settings_json,
       by_itself, is_on, created_at, updated_at, removed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ai.id,
    ai.name,
    ai.short,
    ai.letters,
    ai.colour,
    ai.choice,
    ai.speaks,
    ai.place,
    ai.placeName,
    ai.address,
    JSON.stringify(ai.settings),
    ai.byItself ? 1 : 0,
    ai.isOn ? 1 : 0,
    ai.createdAt,
    ai.updatedAt,
    ai.removedAt,
  );
  setLinkedNames([ai]);
  return ai;
}

/** As the page on the Mac does: the row stays, without its address. */
export function removeLinked(db: DbClient, id: LinkedId): void {
  db.run('UPDATE linked_ais SET removed_at = ?, address = NULL, is_on = 0 WHERE id = ?', DAY + 1000, id);
}

/** Nobody signed in to one of the four. */
export function withoutTheFour(adapters: Pick<AdapterRegistryLike, 'getHealth'>): void {
  const healthOf = adapters.getHealth.bind(adapters);
  adapters.getHealth = async (id, forceRefresh) => {
    const health = await healthOf(id, forceRefresh);
    return isBuiltIn(id) ? { ...health, ready: false, authStatus: 'missing' } : health;
  };
}

/** What a made-up registry says about linked AIs when there are none. */
export const noLinked = (transportOf: (id: ProviderId) => TransportMode = () => 'cli-oneshot') =>
  ({
    ids: () => [...PROVIDER_IDS],
    has: (id) => isBuiltIn(id),
    costsMoney: (id) => transportOf(id) === 'api',
    placeOf: () => 'built-in',
    linkedOf: () => null,
    linkedMentions: () => [],
    linkedAnswer: async () => null,
    getLinkedHealth: async () => [],
    roomOf: () => null,
  }) satisfies Partial<AdapterRegistryLike>;
