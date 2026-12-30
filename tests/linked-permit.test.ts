import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { permitsOf, readKey, scrubKey, type Permits } from '../src/server/linked/permit.js';
import type { Permit } from '../src/server/linked/types.js';
import type { LinkedId } from '../src/shared/types.js';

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
    for (const form of forms) {
      const text = scrubKey(COMPANY, `Wrong key ${form}, try again`);
      expect(text, form).toMatch(/^Wrong key \[REDACTED\]=*, try again$/);
    }
    expect(scrubKey({ ...HOME, key: 'none' }, 'There is none.')).toBe('There is none.');
    expect(scrubKey(HOME, 'As it was.')).toBe('As it was.');
  });
});
