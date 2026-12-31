import type { TurnGateway } from '../../shared/connections.js';
import { isBuiltIn, type BuiltInId, type ProviderId } from '../../shared/types.js';
import type { RunNdjsonProcessOptions } from './process-runner.js';
import { TOOL_TURN_MAX_STDOUT_BYTES } from './tool-use.js';
import { isSince, type Version } from './versions.js';

/** How the agents' programs reach the tools of their turn. Each adapter has the settings for its own program. */

/** What the programs call the gateway. It becomes part of the names of its tools. */
export const GATEWAY_NAME = 'collab';
export const GATEWAY_KEY_ENV = 'AI_COLLAB_GATEWAY_KEY';
/** The owner may need long for a yes. The app's own limits end a turn earlier. */
export const LONGEST_CALL_SECONDS = 3_600;

export const gatewayUrl = ({ port }: Pick<TurnGateway, 'port'>): string => `http://127.0.0.1:${port}/mcp`;

/** The first version of each program that was seen to follow these settings. */
const TOOLS_SINCE: Record<BuiltInId, Version> = {
  claude: [2, 1, 120],
  codex: [0, 180, 0],
  grok: [1, 0, 116],
  antigravity: [1, 5, 30],
};

/** The same for a workspace, where one answer makes many long calls. */
const MACHINE_SINCE: Record<BuiltInId, Version> = { ...TOOLS_SINCE, claude: [2, 1, 274] };

/** An older program refuses the settings and gives no answer at all. One of unknown age is not asked to try. */
export const takesTools = (provider: ProviderId, versionLine: string | undefined): boolean =>
  isBuiltIn(provider) && isSince(versionLine, TOOLS_SINCE[provider]) === true;
export const takesMachine = (provider: ProviderId, versionLine: string | undefined): boolean =>
  isBuiltIn(provider) && isSince(versionLine, MACHINE_SINCE[provider]) === true;

/** For the owner, whose program is older: "2.1.274". */
export const machineSince = (provider: BuiltInId): string => MACHINE_SINCE[provider].join('.');

/** The gateway is on this Mac, so a company proxy must not be asked for it. `env` is what the program gets anyway. */
export function reachesThisMac(env: Readonly<Record<string, string>>): Record<string, string> {
  const withThisMac = (own: string | undefined): string => [own, '127.0.0.1,localhost'].filter(Boolean).join(',');
  return {
    NO_PROXY: withThisMac(env.NO_PROXY ?? env.no_proxy),
    no_proxy: withThisMac(env.no_proxy ?? env.NO_PROXY),
  };
}

/** Results of tools pass through the program's output, and waiting for one is not the program's own silence. */
export function runsWithTools(
  gateway: TurnGateway | undefined,
): Pick<RunNdjsonProcessOptions, 'clocks' | 'maxStdoutBytes'> {
  return gateway ? { clocks: gateway, maxStdoutBytes: TOOL_TURN_MAX_STDOUT_BYTES } : {};
}
