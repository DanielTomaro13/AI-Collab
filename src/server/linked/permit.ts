import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PLACES, type Place } from '../../shared/linked.js';
import { LinkedIdSchema, type LinkedId } from '../../shared/types.js';
import { finderOf, takeOut, writePrivately, type KeyFinder } from '../connections/keys.js';
import { refuse } from '../connections/safe-fetch.js';
import { isWhole } from './place.js';
import type { Permit } from './types.js';

/** The files with address and key: `<dataDir>/linked/<id without "own:">.json`, for the owner alone. */
export interface Permits {
  /** Null when there is none, when nobody here can read it, or when it does not make sense. */
  read(id: LinkedId): Permit | null;
  write(id: LinkedId, permit: Permit): void;
  remove(id: LinkedId): void;
  /** Of every file that is there, also when no AI belongs to it any more. */
  ids(): LinkedId[];
}

/** Visible signs only, because a key goes into a header. */
const KEY = /^[\x21-\x7e]{1,512}$/;
const SHORTEST_KEY_OF_A_COMPANY = 8;

const PermitSchema = z.strictObject({ address: z.string(), place: z.enum(PLACES), key: z.string().regex(KEY).optional() });

export function permitsOf(dataDir: string): Permits {
  const folder = path.join(dataDir, 'linked');
  const nameOf = (id: LinkedId): string => `${LinkedIdSchema.parse(id).slice('own:'.length)}.json`;
  const names = (): string[] => (fs.existsSync(folder) ? fs.readdirSync(folder) : []);
  return {
    read(id) {
      try {
        const permit = PermitSchema.parse(JSON.parse(fs.readFileSync(path.join(folder, nameOf(id)), 'utf8')));
        return isWhole(permit) ? permit : null;
      } catch {
        return null;
      }
    },
    write(id, permit) {
      if (!isWhole(permit)) throw new Error('Address and place of this AI do not go together.');
      writePrivately(path.join(folder, nameOf(id)), `${JSON.stringify(PermitSchema.parse(permit), null, 2)}\n`);
    },
    remove(id) {
      const file = nameOf(id);
      // Also what a crash left behind while the file was written.
      for (const name of names().filter((one) => one.startsWith(file))) fs.rmSync(path.join(folder, name), { force: true });
    },
    ids: () => names().map((name) => LinkedIdSchema.safeParse(`own:${name.replace(/\.json$/, '')}`).data).filter((id) => id !== undefined),
  };
}

/**
 * A key as the owner pasted it. Undefined: the field was left empty. Throws a `ServiceError` with a sentence for the
 * owner. `place` is where the address leads: programs at home take keys such as `none`.
 */
export function readKey(typed: string, place: Place): string | undefined {
  const key = typed.replace(/\s+/g, ' ').trim().replace(/^Bearer /i, '').replaceAll(' ', '');
  if (key === '') return undefined;
  if (key.startsWith('sk-sp-')) refuse('This key belongs to a plan that does not allow other programs. Use an ordinary key.');
  if (!KEY.test(key) || (place === 'company' && key.length < SHORTEST_KEY_OF_A_COMPANY)) {
    refuse('This does not look like a key. Copy it again, as a whole.');
  }
  return key;
}

/** What programs take where a key has to stand, such as `lm-studio` or `not-needed`. Ordinary texts have it in them. */
const WORDS = /^(?=.{1,20}$)[A-Z]?(?:[a-z]+|[A-Z]+)(?:[-_.][A-Z]?(?:[a-z]+|[A-Z]+))*$/;
/** `12345678` and `00000000`. */
const isCounted = (key: string): boolean => '01234567890123456789'.includes(key) || /^(.)\1*$/.test(key);

/** Finds the key in an answer or a name. Null: there is none, or it is one that keeps nothing secret. */
export const finderFor = ({ key }: Pick<Permit, 'key'>): KeyFinder | null =>
  key && !WORDS.test(key) && !isCounted(key) ? finderOf([key]) : null;
/** Takes the key out of what its server says about an error, in every form in which it may come back. Also a word. */
export const scrubKey = ({ key }: Pick<Permit, 'key'>, text: string): string => (key ? takeOut([key], text) : text);
/** For names: they are kept in the database and shown on the phone. */
export const holdsKey = (permit: Pick<Permit, 'key'>, text: string): boolean => (finderFor(permit)?.takeOut(text) ?? text) !== text;
