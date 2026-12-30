import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { openLink } from '../src/server/linked/link.js';
import { holdsKey, permitsOf, readKey, scrubKey, type Permits } from '../src/server/linked/permit.js';
import type { Permit } from '../src/server/linked/types.js';
import type { LinkedId } from '../src/shared/types.js';
import { CLOUD, addLinked, removeLinked } from './linked-harness.js';

const ID = 'own:study00001' as LinkedId;
const HOME: Permit = { address: 'http://127.0.0.1:11434', place: 'this-mac' };
const COMPANY: Permit = { address: 'https://api.example.com/v1', place: 'company', key: 'example-key/with+signs=="1"' };

let dir: string;
let permits: Permits;
const file = () => path.join(dir, 'linked', 'study00001.json');
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-permit-'));
  permits = permitsOf(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the file with address and key', () => {
  it('comes back as it was written, and only its owner can read it', () => {
    expect(permits.read(ID)).toBeNull();
    expect(permits.ids()).toEqual([]);
    for (const permit of [HOME, COMPANY]) {
      permits.write(ID, permit);
      expect(permits.read(ID)).toEqual(permit);
    }
    const rights = (what: string) => fs.statSync(what).mode & 0o777;
    expect([rights(path.dirname(file())), rights(file())]).toEqual([0o700, 0o600]);
    expect(fs.readdirSync(path.dirname(file()))).toEqual(['study00001.json']);
    expect(permits.ids()).toEqual([ID]);
  });

  it('goes with all that a crash left of it, and leaves the others alone', () => {
    permits.write(ID, COMPANY);
    permits.write('own:study00002' as LinkedId, HOME);
    fs.writeFileSync(`${file()}.0123456789ab`, 'half');
    permits.remove(ID);
    permits.remove(ID);
    expect(fs.readdirSync(path.dirname(file()))).toEqual(['study00002.json']);
    expect(permits.read(ID)).toBeNull();
    expect(permits.ids()).toEqual(['own:study00002']);
  });

  it('is nothing when somebody changed it into something that makes no sense', () => {
    permits.write(ID, COMPANY);
    for (const wrong of [
      '',
      '{',
      'null',
      '[]',
      JSON.stringify({ ...COMPANY, address: 'http://api.example.com/v1' }),
      JSON.stringify({ ...COMPANY, address: 'https://api.example.com/v1/' }),
      JSON.stringify({ ...COMPANY, place: 'this-mac' }),
      JSON.stringify({ ...COMPANY, place: 'home' }),
      JSON.stringify({ ...COMPANY, key: 'two\r\nlines-of-a-key' }),
      JSON.stringify({ ...COMPANY, more: 1 }),
      JSON.stringify({ address: COMPANY.address }),
    ]) {
      fs.writeFileSync(file(), wrong);
      expect(permits.read(ID), wrong).toBeNull();
    }
    fs.writeFileSync(file(), JSON.stringify(COMPANY));
    expect(permits.read(ID)).toEqual(COMPANY);
  });

  it('is not written for a wrong place or under another name', () => {
    expect(() => permits.write(ID, { ...COMPANY, place: 'this-mac' })).toThrow(/do not go together/);
    for (const id of ['claude', 'own:../../etc', 'own:study0000/', 'own:STUDY00001']) {
      expect(() => permits.write(id as LinkedId, HOME), id).toThrow();
      expect(permits.read(id as LinkedId), id).toBeNull();
      expect(() => permits.remove(id as LinkedId), id).toThrow();
    }
    expect(fs.existsSync(path.join(dir, 'linked'))).toBe(false);
  });
});

describe('a key', () => {
  it('is read as people paste it', () => {
    expect(readKey('  example-key-123\n', 'company')).toBe('example-key-123');
    expect(readKey('Bearer example-key-123', 'company')).toBe('example-key-123');
    expect(readKey('example-key-\n  123', 'company')).toBe('example-key-123');
    expect(readKey(' \n', 'company')).toBeUndefined();
    expect(readKey('none', 'this-mac')).toBe('none');
    for (const wrong of ['short', 'schlüssel-123', `key${'x'.repeat(510)}`]) {
      expect(() => readKey(wrong, 'company'), wrong).toThrow(/does not look like a key/);
    }
    expect(() => readKey('sk-sp-0123456789', 'company')).toThrow(/plan/);
  });

  it('is taken out of a text in every form, unless it is a word such as `none`', () => {
    const key = COMPANY.key!;
    const forms = [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1), Buffer.from(key).toString('base64'), key.toUpperCase()];
    forms.push([...key].join('\u200b'), [...key].map((letter) => `&#${letter.charCodeAt(0)};`).join(''));
    for (const form of forms) {
      const text = scrubKey(COMPANY, `Wrong key ${form}, try again`);
      expect(text, form).toMatch(/^Wrong key \[REDACTED\]=*, try again$/);
    }
    expect(scrubKey({ ...HOME, key: 'none' }, 'There is none.')).toBe('There is none.');
    expect(scrubKey({ ...HOME, key: 'my-kitchen' }, 'Wrong key my-kitchen.')).toBe('Wrong key [REDACTED].');
    expect(scrubKey(HOME, 'As it was.')).toBe('As it was.');
  });

  it('is found in a name, unless it is a word that programs take for one', () => {
    expect(holdsKey({ key: 'lm-studio' }, 'lm-studio-community/small:8b')).toBe(false);
    for (const name of ['LM Studio', 'lm-studio']) expect(holdsKey({ key: 'lm-studio' }, name), name).toBe(false);
    for (const key of ['kitchen-42', 'kWjQhzBtrX', 'example-key-of-the-shed']) expect(holdsKey({ key }, `my-${key}`), key).toBe(true);
  });
});

describe('the way to a linked AI', () => {
  let db: DbClient;
  beforeEach(() => {
    db = new DbClient(path.join(dir, 'test.db'));
  });
  afterEach(() => db.close());
  const open = (id: LinkedId = ID) => openLink({ db, dataDir: dir }, id);
  const change = (column: string, value: unknown) => db.run(`UPDATE linked_ais SET ${column} = ? WHERE id = ?`, value as string, ID);

  it('is open while row and file say the same, and shows each change at once', () => {
    const ai = addLinked(db);
    expect(open()).toEqual({ why: 'not_here' });
    permits.write(ID, HOME);
    expect(open()).toEqual({ ai, permit: HOME });
    change('is_on', 0);
    expect(open()).toEqual({ why: 'off' });
    change('is_on', 1);
    permits.remove(ID);
    expect(open()).toEqual({ why: 'not_here' });
    permits.write(ID, HOME);
    removeLinked(db, ID);
    expect(open()).toEqual({ why: 'gone' });
    expect(open('own:nobody0001' as LinkedId)).toEqual({ why: 'gone' });
  });

  it('is closed when one of the two was changed without the other', () => {
    addLinked(db);
    permits.write(ID, HOME);
    for (const [column, value, before] of [
      ['address', 'http://127.0.0.1:11435', HOME.address],
      ['address', 'https://api.example.com', HOME.address],
      ['address', null, HOME.address],
      ['place', 'company', HOME.place],
    ] as const) {
      change(column, value);
      expect(open(), `${column} ${value}`).toEqual({ why: 'not_here' });
      change(column, before);
      expect(open()).toHaveProperty('permit');
    }
    permits.write(ID, { ...HOME, address: 'http://127.0.0.1:11435' });
    expect(open()).toEqual({ why: 'not_here' });
  });

  it('never leads one AI to the address or the key of another', () => {
    addLinked(db);
    addLinked(db, { ...CLOUD, address: COMPANY.address });
    permits.write(ID, COMPANY);
    permits.write(CLOUD.id!, HOME);
    expect([open(), open(CLOUD.id!)]).toEqual([{ why: 'not_here' }, { why: 'not_here' }]);
  });
});
