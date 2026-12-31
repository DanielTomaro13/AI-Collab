import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import type { MemoryLine } from '../../../shared/memory.js';
import type { ProviderHealth } from '../../../shared/types.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { originOf } from '../../lib/memory.js';
import type { KeptOpen } from '../../lib/use-kept-open.js';
import { ChevronIcon } from '../Icons.js';
import { LineEditor, type LineWords } from './LineEditor.js';

/** Opens the conversation, and in it the message, that something comes from. */
export type OpenThread = (threadId: string, messageId?: string) => void;

/**
 * Where somebody was who does not see the page: back at the line whose editor closed, wherever it stands now, and
 * otherwise still in the list. `count`: when it changes, something may be gone that had the focus.
 */
export function useReadingPlace(count: number): { placeRef: RefObject<HTMLDivElement | null>; onClosed: (id: string) => void } {
  const placeRef = useRef<HTMLDivElement | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  useEffect(() => {
    const place = placeRef.current;
    const row = closed && place?.querySelector<HTMLElement>(`[data-line="${closed}"] button`);
    if (row) row.focus();
    else if (document.activeElement === document.body) place?.focus({ preventScroll: true });
    setClosed(null);
  }, [closed, count]);
  return { placeRef, onClosed: setClosed };
}

interface LineListProps {
  lines: MemoryLine[];
  kept: KeptOpen<MemoryLine>;
  providers: ProviderHealth[];
  onOpenThread: OpenThread;
  /** The editor of this line is closed again, and the line may be gone. */
  onClosed: (id: string) => void;
}

/** Lines that are remembered. A tap on one opens its editor in its place. */
export function LineList({ lines, kept, providers, onOpenThread, onClosed }: LineListProps) {
  return (
    <ul className="memory-lines">
      {lines.map((line) => (
        <li key={line.id} data-line={line.id} className={kept.isOpen(line.id) ? 'memory-line is-open' : 'memory-line'}>
          {kept.isOpen(line.id) ? (
            <OpenLine
              line={line}
              providers={providers}
              onClose={() => {
                kept.close(line.id);
                onClosed(line.id);
              }}
            />
          ) : (
            <ClosedLine line={line} onOpen={() => kept.open(line)} onOpenThread={onOpenThread} />
          )}
        </li>
      ))}
    </ul>
  );
}

function ClosedLine({ line, onOpen, onOpenThread }: { line: MemoryLine; onOpen: () => void; onOpenThread: OpenThread }) {
  const { online } = useContext(MemoryHere);
  const { words, title } = originOf(line);
  return (
    <>
      <button type="button" className="memory-line-words" disabled={!online} onClick={onOpen}>
        <span dir="auto">{line.text}</span>
        <ChevronIcon size={16} className="memory-line-go" />
        <span className="sr-only">. Change it</span>
      </button>
      <p className="memory-line-from">
        {words}
        {title && (
          <>
            {' '}
            <button
              type="button"
              className="memory-line-thread"
              onClick={() => onOpenThread(line.threadId!, line.messageId ?? undefined)}
            >
              “<bdi>{title}</bdi>”
            </button>
          </>
        )}
      </p>
    </>
  );
}

function OpenLine({ line, providers, onClose }: { line: MemoryLine; providers: ProviderHealth[]; onClose: () => void }) {
  const { view, save, remove } = useContext(MemoryHere);
  /** The version that is being changed. It moves on once the owner has heard that there is a newer one. */
  const basedOn = useRef<number | null>(line.updatedAt);
  const now = view.lines.find(({ id }) => id === line.id);

  const keep = async ({ text, agent }: LineWords): Promise<string | null> => {
    if (text !== line.text || agent !== line.agent) {
      const saved = await save(line.id, { text, agent, basedOn: basedOn.current });
      if (!saved.ok) {
        basedOn.current = saved.basedOn;
        return saved.message;
      }
    }
    onClose();
    return null;
  };
  return (
    <>
      {now && now.updatedAt !== line.updatedAt && now.text !== line.text && (
        <p className="memory-line-newer" role="status">
          It says now, from another device: “{now.text}”
        </p>
      )}
      <LineEditor
        label="Change this line"
        text={line.text}
        agent={line.agent}
        providers={providers}
        onSave={keep}
        onCancel={onClose}
        onDelete={async () => {
          await remove(now ?? line);
          onClose();
        }}
      />
    </>
  );
}
