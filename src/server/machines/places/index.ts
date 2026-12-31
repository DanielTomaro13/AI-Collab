import type { MachinePlace } from '../../../shared/machines.js';
import type { AppConfig } from '../../config.js';
import { pretendPlace } from './pretend.js';
import type { Place } from './types.js';

/** The place of a set-up. Null: this version of the app does not have it. */
export function placeFor(kind: MachinePlace, home: string, config: AppConfig): Place | null {
  switch (kind) {
    case 'pretend':
      return pretendPlace({ dir: home, config });
    case 'vm':
      return null;
  }
}
