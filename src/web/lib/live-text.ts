import type { MessageRecord, ThreadSSEEvent } from '../../shared/types.js';
import { isMessageFinalized } from './format.js';

const FLUSH_AFTER_MS = 100;

interface Growth {
  content: string;
  thinking: string;
}

/**
 * Collects the pieces of text that arrive while agents write and hands them over a few times per
 * second. Several agents together send about fifty pieces per second, and each one on its own would
 * draw the whole conversation again.
 */
export class LiveText {
  private waiting = new Map<string, Growth>();
  private seq = 0;
  private timer: number | null = null;
  private readonly apply: (grow: (messages: MessageRecord[]) => MessageRecord[], seq: number) => void;

  constructor(
    apply: (grow: (messages: MessageRecord[]) => MessageRecord[], seq: number) => void
  ) {
    this.apply = apply;
  }

  /** False for every event that is not a piece of text. */
  add(ev: ThreadSSEEvent): boolean {
    if (ev.type !== 'message.delta' && ev.type !== 'message.thinking') return false;
    const { messageId, text, delta } = ev.payload;
    const piece = typeof text === 'string' ? text : typeof delta === 'string' ? delta : '';
    if (typeof messageId === 'string' && piece) {
      const grown = this.waiting.get(messageId) ?? { content: '', thinking: '' };
      grown[ev.type === 'message.delta' ? 'content' : 'thinking'] += piece;
      this.waiting.set(messageId, grown);
    }
    this.seq = Math.max(this.seq, ev.seq);
    this.timer ??= window.setTimeout(() => this.flush(), FLUSH_AFTER_MS);
    return true;
  }

  /** Every other event may depend on the text before it, so that text has to be shown first. */
  flush(): void {
    if (this.timer === null) return;
    window.clearTimeout(this.timer);
    this.timer = null;
    const waiting = this.waiting;
    this.waiting = new Map();
    this.apply(
      (messages) =>
        messages.map((m) => {
          const grown = waiting.get(m.id);
          if (!grown || isMessageFinalized(m.status)) return m;
          return {
            ...m,
            content: m.content + grown.content,
            thinking: m.thinking + grown.thinking,
          };
        }),
      this.seq
    );
  }
}
