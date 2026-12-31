import { useContext, useEffect, useRef, useState } from 'react';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { generateIdempotencyKey } from '../../lib/api.js';
import { PlusIcon } from '../Icons.js';
import { LineEditor } from './LineEditor.js';

/** "Add something", and the editor for it in its place. `agent`: for whom it is, unless the owner says otherwise. */
export function AddLine({ agent, providers }: { agent: ProviderId | null; providers: ProviderHealth[] }) {
  const { online, save } = useContext(MemoryHere);
  /** Of the line that is being written. Made once, so that a second try does not remember it twice. */
  const [newId, setNewId] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !newId) buttonRef.current?.focus({ preventScroll: true });
    wasOpen.current = newId !== null;
  }, [newId]);

  if (!newId) {
    return (
      <button
        ref={buttonRef}
        type="button"
        className="btn-secondary memory-add"
        disabled={!online}
        onClick={() => setNewId(generateIdempotencyKey())}
      >
        <PlusIcon size={16} />
        Add something
      </button>
    );
  }
  return (
    <div className="memory-line is-open">
      <LineEditor
        label="Add something"
        text=""
        agent={agent}
        providers={providers}
        onSave={async (line) => {
          const saved = await save(newId, { ...line, basedOn: null });
          if (!saved.ok) return saved.message;
          setNewId(null);
          return null;
        }}
        onCancel={() => setNewId(null)}
      />
    </div>
  );
}
