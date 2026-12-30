import type { ScheduleNews } from '../../../shared/schedules.js';
import { schedulesApi } from '../../lib/api-schedules.js';
import { sayNews, showSameTime, zoneHere } from '../../lib/schedule-words.js';
import { useTaskActs, wordsOf } from '../../lib/use-task-acts.js';
import { CloseIcon } from '../Icons.js';
import { ZoneHint } from './ZoneHint.js';

interface NewsCardProps {
  news: ScheduleNews[];
  onOpen: (news: ScheduleNews) => void;
  onDismiss: () => void;
  onToast: (msg: string) => void;
}

/** "Since you were here" in an empty conversation. It is only drawn when there is news. */
export function NewsCard({ news, onOpen, onDismiss, onToast }: NewsCardProps) {
  const { busy, useZoneHere } = useTaskActs({ onToast });
  if (news.length === 0) return null;
  const elsewhere = news.find(({ zone }) => !showSameTime(zone, zoneHere()));

  const bringHere = async (taskId: string) => {
    try {
      const task = (await schedulesApi.overview()).tasks.find(({ id }) => id === taskId);
      if (task && (await useZoneHere(task))) onToast('It keeps to the time here now.');
    } catch (err) {
      onToast(wordsOf(err));
    }
  };

  return (
    <section className="news-card" aria-label="Since you were here">
      <div className="news-card-head">
        <h2 className="field-label">Since you were here</h2>
        <button type="button" className="icon-btn" aria-label="Put the news away" onClick={onDismiss}>
          <CloseIcon size={18} />
        </button>
      </div>
      <ul>
        {news.map((one) => {
          const word = one.state === 'ready' ? 'Read' : 'Why';
          return (
            <li key={one.taskId} className={one.state === 'ready' ? 'news-row' : 'news-row is-problem'}>
              <span>{sayNews(one)}</span>
              <button type="button" className="btn-secondary" aria-label={`${word}: ${one.title}`} onClick={() => onOpen(one)}>
                {word}
              </button>
            </li>
          );
        })}
      </ul>
      {elsewhere && (
        <ZoneHint
          at={elsewhere.at}
          zone={elsewhere.zone}
          disabled={busy}
          onUseHere={() => void bringHere(elsewhere.taskId)}
        />
      )}
    </section>
  );
}
