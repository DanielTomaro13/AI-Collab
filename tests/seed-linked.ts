import fs from 'node:fs';
import path from 'node:path';
import { DbClient } from '../src/server/db/client.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { CLOUD, GARAGE, STUDY, addLinked } from './linked-harness.js';

/**
 * Links three made-up AIs in the trial app: one on this Mac, one on another computer, one at a company. Their answers
 * are made up as well, and nothing is sent anywhere.
 *
 *   npx tsx tests/seed-linked.ts          into data-mock/, for `npm run dev:mock`
 *   npx tsx tests/seed-linked.ts <folder> into the data folder of another trial
 *
 * It can run while the app does.
 */
const folder = path.resolve(process.argv[2] ?? 'data-mock');
if (path.basename(folder) === 'data') throw new Error('This is the folder of the real app. Name the folder of a trial.');
fs.mkdirSync(folder, { recursive: true });

const db = new DbClient(path.join(folder, 'ai-collab.db'));
try {
  const known = new LinkedStore(db).all().map((ai) => ai.id);
  for (const ai of [STUDY, GARAGE, CLOUD]) {
    if (!known.includes(ai.id!)) addLinked(db, ai);
  }
  for (const ai of new LinkedStore(db).there()) console.log(`${ai.name} (@${ai.short}), ${ai.place}`);
} finally {
  db.close();
}
