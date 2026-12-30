import type { SafeResponse } from '../connections/safe-fetch.js';
import { ServiceError } from '../connections/types.js';
import type { OpenLink } from './types.js';

export interface AskOptions {
  method?: 'GET' | 'POST';
  body?: string;
  /** The path counts from the top of that server and not from the address. */
  fromTop?: true;
  signal: AbortSignal;
  /** The connection stands: from now on the other side may have read the question. */
  onSent?(): void;
}

/** The only function that sends something to a linked AI. `path` begins with a slash. */
export async function askServer(_link: OpenLink, _path: string, _o: AskOptions): Promise<SafeResponse> {
  throw new ServiceError('away', 'Linked AIs cannot be asked yet.');
}
