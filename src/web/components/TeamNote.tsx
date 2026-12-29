interface TeamNoteProps {
  name: string;
  /** Something was changed since the team was chosen. */
  changed: boolean;
  /** The saved team is gone. The conversation keeps its own copy. */
  deleted: boolean;
  /** Who of the team cannot answer, in one sentence. */
  absent: string | null;
  onChangeBack: () => void;
}

/** Says above the prompt box what is different from the saved team, and nothing when it is not. */
export function TeamNote({ name, changed, deleted, absent, onChangeBack }: TeamNoteProps) {
  if (!changed && !absent) return null;
  return (
    <div className="team-note" role="status">
      <span>
        {changed && <>Changed for this conversation. </>}
        {changed && !deleted && <>The team “{name}” stays as you saved it. </>}
        {absent}
      </span>
      {changed && (
        <button type="button" className="btn-ghost" onClick={onChangeBack}>
          Change back
        </button>
      )}
    </div>
  );
}
