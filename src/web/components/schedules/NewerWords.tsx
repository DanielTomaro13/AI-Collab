import { useState } from 'react';
import type { ScheduledTask } from '../../../shared/schedules.js';
import { MarkdownView } from '../MarkdownView.js';

interface NewerWordsProps {
  /** The words as the ready-made one has them now. */
  newer: Pick<ScheduledTask, 'text' | 'steps'>;
  /** They stand in the sheet and are not saved yet. */
  taken: boolean;
  onTake: () => void;
}

/** A task keeps the words it was made with. When the ready-made one has others, the owner can take them. */
export function NewerWords({ newer: { text, steps }, taken, onTake }: NewerWordsProps) {
  const [looking, setLooking] = useState(false);
  const words = steps?.map((step) => `**${step.title}**\n\n${step.text}`).join('\n\n') ?? text;
  return (
    <div className="library-notice">
      <p role="status">{taken ? 'The newer words are in. Save to keep them.' : 'There is a newer version of the words.'}</p>
      {looking && !taken && (
        <div className="about-sample">
          <MarkdownView content={words} />
        </div>
      )}
      {!taken && (
        <button type="button" className="btn-secondary" onClick={looking ? onTake : () => setLooking(true)}>
          {looking ? 'Use these words' : 'Look at it'}
        </button>
      )}
    </div>
  );
}
