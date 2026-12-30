import type { ProviderId } from '../../../shared/types.js';
import type { ConnectionsState } from '../../lib/use-connections.js';

interface ConnectionSwitchesProps {
  connections: ConnectionsState;
  /** The agents that may answer the next message. */
  agents: ProviderId[];
  onOpenPane: () => void;
  onToast: (msg: string) => void;
}

/** In "What agents can use here", below the folder. Nothing while nothing is connected. */
export function ConnectionSwitches(_props: ConnectionSwitchesProps) {
  return null;
}
