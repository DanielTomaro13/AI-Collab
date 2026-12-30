import type { LibraryKind } from '../../../shared/library.js';

const KINDS: ReadonlyArray<{ kind: LibraryKind; title: string; text: string }> = [
  { kind: 'role', title: 'A role', text: 'How an agent works and writes. It stays on in a conversation.' },
  { kind: 'skill', title: 'A skill', text: 'How to make one kind of result, for one message.' },
  { kind: 'workflow', title: 'A workflow', text: 'Several steps, each done by its own agent.' },
  { kind: 'schedule', title: 'A scheduled task', text: 'A question that comes back by itself.' },
];

export function MakeYourOwn({ onMake }: { onMake: (kind: LibraryKind) => void }) {
  return (
    <div className="sheet-body">
      {KINDS.map(({ kind, title, text }) => (
        <button key={kind} type="button" className="option-card" onClick={() => onMake(kind)}>
          <span className="option-card-title">{title}</span>
          <span className="option-card-desc">{text}</span>
        </button>
      ))}
    </div>
  );
}
