import type { ConnectionsState } from '../../lib/use-connections.js';

interface ConnectionsPaneProps {
  connections: ConnectionsState;
  onToast: (msg: string) => void;
}

/** The tab "Connections" of the library: what is connected, what it may do, and how this device says yes. */
export function ConnectionsPane(_props: ConnectionsPaneProps) {
  return null;
}
