import { pretendPlace } from '../src/server/machines/places/pretend.js';
import { MachineLine } from '../src/server/machines/line.js';
import { MADE_UP, SIZE } from './machines-made-up.js';

/** Started by `machines-helper.test.ts` as an app of its own, which is then killed. */
export interface AppTask {
  dir: string;
  groups: boolean;
  command: string;
}

const { dir, groups, command } = JSON.parse(process.argv[2]!) as AppTask;
const place = pretendPlace({ dir, config: MADE_UP, groups });
const ref = await place.make({ id: 'm1', size: SIZE });
await place.wake(ref);
const line = await MachineLine.open(place.line(ref), place.folders(ref));
await line.run('w_1', command, { waitMs: 0 });
process.stdout.write('ready\n');
