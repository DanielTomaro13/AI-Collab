import type { ScheduleNews } from '../../../shared/schedules.js';

interface NewsCardProps {
  news: ScheduleNews[];
  onOpen: (news: ScheduleNews) => void;
  onDismiss: () => void;
}

/** "Since you were here" in an empty conversation. It is only drawn when there is news. */
export function NewsCard(_props: NewsCardProps) {
  return null;
}
