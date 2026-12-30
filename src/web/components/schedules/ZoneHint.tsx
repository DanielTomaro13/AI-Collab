import { cityOf, sayZone, showSameTime, zoneHere } from '../../lib/schedule-words.js';

interface ZoneHintProps {
  at: string;
  zone: string;
  disabled?: boolean;
  onUseHere: () => void;
}

/** For whoever travels: the task keeps to the time of the place where it was set up. */
export function ZoneHint({ at, zone, disabled, onUseHere }: ZoneHintProps) {
  if (showSameTime(zone, zoneHere())) return null;
  return (
    <div className="zone-hint">
      <span>{sayZone(at, zone)}</span>
      <button type="button" className="btn-ghost" disabled={disabled} onClick={onUseHere}>
        Use the time here, {cityOf(zoneHere())}
      </button>
    </div>
  );
}
