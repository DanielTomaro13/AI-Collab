import type { AppConfig } from '../src/server/config.js';

const made = { transport: 'mock' } as const;
/** Every agent is a made-up one, as with `npm run dev:mock`. */
export const MADE_UP = { providers: { claude: made, antigravity: made, grok: made, codex: made } } as unknown as Pick<AppConfig, 'providers'>;
export const SIZE = { processors: 2, memoryMb: 2_048, diskGb: 20 };
