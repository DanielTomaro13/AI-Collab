import type { ScheduleView } from '../../shared/schedules.js';
import { pushSupported, turnOnPush } from './push.js';
import { sayFirst } from './schedule-words.js';
import type { Toast } from './use-library-entries.js';

/** This device could tell of results, and nobody has said yes or no yet. */
export const mayAskForPush = (): boolean => pushSupported() && Notification.permission === 'default';

export const allowPush = (onToast: Toast): Promise<void> =>
  turnOnPush()
    .then((problem) => onToast(problem ?? 'Notifications are on'))
    .catch(() => onToast('Could not turn them on. Try again in Settings.'));

/** Says when the first one comes to an owner who switched a task on with one tap, and offers to tell of it. */
export function sayItIsOn(view: ScheduleView, onToast: Toast): void {
  if (!mayAskForPush()) {
    onToast(sayFirst(view));
    return;
  }
  onToast(`${sayFirst(view)} Shall this device tell you?`, {
    actionLabel: 'Allow notifications',
    onAction: () => void allowPush(onToast),
    durationMs: 10_000,
  });
}
