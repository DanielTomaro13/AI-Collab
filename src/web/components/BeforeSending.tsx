import type { ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { Obstacle } from '../lib/linked.js';

interface BeforeSendingProps {
  stop: Obstacle | null;
  /** The Mac asks before it spends money that the screen did not speak of. */
  question: { words: string; where: string | null; yes: string } | null;
  onChoose: (agent: ProviderId) => void;
  onYes: () => void;
  onNo: () => void;
}

/** What has to be decided about linked AIs before a message can go out. */
export function BeforeSending({ stop, question, onChoose, onYes, onNo }: BeforeSendingProps) {
  if (question) {
    return (
      <div className="attachment-warning ask-instead" role="alert">
        <span>
          {question.words} {question.where}
        </span>
        <div className="turn-followups">
          <button type="button" className="btn-primary" onClick={onYes}>
            {question.yes}
          </button>
          <button type="button" className="btn-secondary" onClick={onNo}>
            Do not ask
          </button>
        </div>
      </div>
    );
  }
  if (!stop) return null;
  return (
    <div className="attachment-warning ask-instead" role="status">
      <span>{stop.words}</span>
      {stop.choose && stop.choose.length > 0 && (
        <div className="turn-followups">
          {stop.choose.map((id) => (
            <button key={id} type="button" className="pill-btn" onClick={() => onChoose(id)}>
              Choose {agentName(id)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
