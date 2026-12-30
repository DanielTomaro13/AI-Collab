import type { LinkedColour, LinkedSpeed, Place } from '../../shared/linked.js';
import type { LinkedId, QualityTier } from '../../shared/types.js';

/** Which fields tell a server how long to think. `no`: none. */
export const THINKS = ['no', 'ollama', 'deepseek', 'qwen', 'effort', 'nested'] as const;
export type Thinks = (typeof THINKS)[number];

/** Dollars per million tokens. */
export interface Price {
  in: number;
  out: number;
}
/** One price for each of the two models, and who said so: a table in the app, the list of the service, or the owner. */
export type LinkedPrice = Record<QualityTier, Price> & { from: 'app' | 'list' | 'owner'; at: number };

/** What the owner chose on the Mac and what the test found out. */
export interface LinkedSettings {
  models: Record<QualityTier, string>;
  /** Tokens. For Ollama exactly the `num_ctx` of every question. */
  context: number;
  seesPictures: boolean;
  thinks: Thinks;
  /** Null: not known. At own computers nothing costs money, whatever stands here. */
  price: LinkedPrice | null;
  /** The company sends questions on to others. */
  passesOn: boolean;
  /** "This Mac never leaves my home network": only then an http address there is used without the owner choosing it. */
  staysHome: boolean;
  /** It may divide the work in a team. */
  mayLead: boolean;
  /** What the server counted in earlier answers, divided by what the app had counted. */
  countFactor: number;
  speed: LinkedSpeed | null;
  /** When it passed its test. Null: never. */
  testedAt: number | null;
  /** Short names it had before. */
  earlier: string[];
}

export const NEW_SETTINGS: LinkedSettings = {
  models: { fast: '', deep: '' },
  context: 8_192,
  seesPictures: false,
  thinks: 'no',
  price: null,
  passesOn: false,
  staysHome: false,
  mayLead: false,
  countFactor: 1,
  speed: null,
  testedAt: null,
  earlier: [],
};

/** One row of `linked_ais`. */
export interface LinkedAi {
  id: LinkedId;
  name: string;
  short: string;
  letters: string;
  colour: LinkedColour;
  /** A key of `KNOWN_AIS`. */
  choice: string;
  speaks: 'ollama' | 'chat';
  place: Place;
  placeName: string;
  /** Null once it was removed. */
  address: string | null;
  settings: LinkedSettings;
  byItself: boolean;
  isOn: boolean;
  createdAt: number;
  updatedAt: number;
  removedAt: number | null;
}

/** What lies in a file of its own on this Mac. Only with it the app goes to an address, and only it holds a key. */
export interface Permit {
  address: string;
  place: Place;
  key?: string;
}

export interface OpenLink {
  ai: LinkedAi;
  permit: Permit;
}
