import { useId, useState } from 'react';
import { isWorkdays, type TimeRule } from '../../../shared/schedules.js';
import { ordinal, WEEKDAYS } from '../../lib/schedule-words.js';
import { SegmentedChoice } from '../Choices.js';

type Often = 'day' | 'workdays' | 'other';
type Other = 'week' | 'month' | 'once';

const OFTEN: ReadonlyArray<{ value: Often; label: string }> = [
  { value: 'day', label: 'Every day' },
  { value: 'workdays', label: 'Weekdays' },
  { value: 'other', label: 'Other' },
];
const OTHER: ReadonlyArray<{ value: Other; label: string }> = [
  { value: 'week', label: 'Some days' },
  { value: 'month', label: 'Once a month' },
  { value: 'once', label: 'Once' },
];

const WORKDAYS = [1, 2, 3, 4, 5];
/** Every month has these. */
const DAYS_OF_MONTH = Array.from({ length: 28 }, (_, i) => i + 1);

/** The date of tomorrow on this device, as `2027-01-05`. */
function tomorrow(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

interface WhenFieldsProps {
  rule: TimeRule;
  onChange: (rule: TimeRule) => void;
}

/** On which days a task comes, and at what time. */
export function WhenFields({ rule, onChange }: WhenFieldsProps) {
  const id = useId();
  const { at } = rule;
  // Monday to Friday, day by day, is still what the owner chose under "Other".
  const [often, setOften] = useState<Often>(rule.every === 'day' ? 'day' : isWorkdays(rule) ? 'workdays' : 'other');

  const chooseOther = (other: Other) => {
    if (other === rule.every) return;
    if (other === 'week') onChange({ every: 'week', days: [], at });
    else if (other === 'month') onChange({ every: 'month', day: 1, at });
    else onChange({ every: 'once', date: tomorrow(), at });
  };
  const chooseOften = (next: Often) => {
    setOften(next);
    if (next === 'day') onChange({ every: 'day', at });
    else if (next === 'workdays') onChange({ every: 'week', days: WORKDAYS, at });
    else onChange({ every: 'week', days: [], at });
  };

  return (
    <div className="field-group">
      <span className="field-label">When</span>
      <SegmentedChoice label="When" options={OFTEN} value={often} onChange={chooseOften} />
      {often === 'other' && (
        <SegmentedChoice
          label="How often"
          options={OTHER}
          value={rule.every === 'day' ? 'week' : rule.every}
          onChange={chooseOther}
        />
      )}
      {often === 'other' && rule.every === 'week' && (
        <div className="day-row" role="group" aria-label="Days">
          {WEEKDAYS.map((name, i) => {
            const day = i + 1;
            const isOn = rule.days.includes(day);
            return (
              <button
                key={name}
                type="button"
                className={isOn ? 'pill-btn active' : 'pill-btn'}
                aria-pressed={isOn}
                aria-label={name}
                onClick={() => onChange({ ...rule, days: isOn ? rule.days.filter((one) => one !== day) : [...rule.days, day] })}
              >
                {name.charAt(0)}
              </button>
            );
          })}
        </div>
      )}
      <div className="when-row">
        {rule.every === 'month' && (
          <div className="field-group">
            <label htmlFor={`${id}-day`} className="field-label">
              Day
            </label>
            <select
              id={`${id}-day`}
              className="field-input"
              value={rule.day}
              onChange={(e) => onChange({ ...rule, day: e.target.value === 'last' ? 'last' : Number(e.target.value) })}
            >
              {DAYS_OF_MONTH.map((day) => (
                <option key={day} value={day}>
                  {ordinal(day)}
                </option>
              ))}
              <option value="last">Last day</option>
            </select>
          </div>
        )}
        {rule.every === 'once' && (
          <div className="field-group">
            <label htmlFor={`${id}-date`} className="field-label">
              Day
            </label>
            <input
              id={`${id}-date`}
              type="date"
              className="field-input"
              value={rule.date}
              onChange={(e) => e.target.value && onChange({ ...rule, date: e.target.value })}
            />
          </div>
        )}
        <div className="field-group">
          <label htmlFor={`${id}-at`} className="field-label">
            At
          </label>
          <input
            id={`${id}-at`}
            type="time"
            className="field-input"
            value={at}
            onChange={(e) => e.target.value && onChange({ ...rule, at: e.target.value })}
          />
        </div>
      </div>
    </div>
  );
}
