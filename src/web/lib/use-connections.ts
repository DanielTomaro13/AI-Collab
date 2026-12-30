import type { ConnectionsOverview, LowerBody } from '../../shared/connections.js';

export interface ConnectionsState {
  /** With what is on in the open conversation, or in the next one. */
  overview: ConnectionsOverview | null;
  /** Whether a service, by its key in `KNOWN_SERVICES`, is on in this conversation. */
  isOn: (service: string) => boolean;
  /** Names of what is on in this conversation. */
  namesOn: string[];
  /** Ids for a conversation that does not exist yet. */
  forNewThread: string[];
  refresh: () => Promise<void>;
  /** Each resolves to a sentence for the owner when it did not work. */
  switchOn: (id: string) => Promise<string | null>;
  switchOff: (id: string) => Promise<string | null>;
  lower: (id: string, change: LowerBody) => Promise<string | null>;
}

/** The services that agents may use. Null while the app has no place for them: then no screen shows anything of it. */
export function useConnections(_opts: {
  live: boolean;
  allowed: boolean;
  /** They are on screen. */
  shown: boolean;
  /** Null for the next new conversation. */
  threadId: string | null;
}): ConnectionsState | null {
  return null;
}
