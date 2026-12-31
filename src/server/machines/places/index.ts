import type { MachinePlace } from '../../../shared/machines.js';
import { networkEnvOf } from '../../adapters/cli-env.js';
import type { AppConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import { pretendPlace } from './pretend.js';
import type { Place } from './types.js';
import { vmPlace } from './vm.js';

/** The place of a set-up. */
export function placeFor(kind: MachinePlace, home: string, config: AppConfig, logger: Logger): Place {
  switch (kind) {
    case 'pretend':
      return pretendPlace({ dir: home, config });
    case 'vm':
      return vmPlace({
        machinesDir: home, appDataDir: config.dataDir, repoDir: process.cwd(), network: networkEnvOf(config.cliEnv.claude), logger,
      });
  }
}
