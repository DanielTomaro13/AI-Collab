import { useId, type KeyboardEvent, type ReactNode } from 'react';

const STEPS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/** Where the arrow keys, Home and End lead from here, or nothing for every other key. */
function nextIndex(key: string, at: number, count: number): number | null {
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const step = STEPS[key];
  return step ? (at + step + count) % count : null;
}

interface TabStripProps<T extends string> {
  label: string;
  tabs: ReadonlyArray<{ value: T; label: ReactNode }>;
  value: T;
  onChange: (value: T) => void;
  /** `agents` is a row of pills that scrolls, for names next to each other. */
  look?: 'segmented' | 'agents';
  className?: string;
}

/** Tabs that are one stop for the Tab key and moved through with the arrow keys. */
export function TabStrip<T extends string>({
  label,
  tabs,
  value,
  onChange,
  look = 'segmented',
  className = '',
}: TabStripProps<T>) {
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = nextIndex(e.key, tabs.findIndex((t) => t.value === value), tabs.length);
    if (next === null) return;
    e.preventDefault();
    onChange(tabs[next]!.value);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const tabClass = look === 'agents' ? 'agent-tab-btn' : 'segmented-btn';
  return (
    <div
      className={`${look === 'agents' ? 'agent-tabs' : 'segmented-control'} ${className}`.trim()}
      role="tablist"
      aria-label={label}
      onKeyDown={handleKeyDown}
    >
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={tab.value === value}
          tabIndex={tab.value === value ? 0 : -1}
          className={tab.value === value ? `${tabClass} active` : tabClass}
          onClick={() => onChange(tab.value)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

interface SegmentedChoiceProps<T extends string> {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}

/** One choice out of a few, moved with the arrow keys like any other radio group. */
export function SegmentedChoice<T extends string>({
  label,
  options,
  value,
  onChange,
}: SegmentedChoiceProps<T>) {
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = nextIndex(e.key, options.findIndex((o) => o.value === value), options.length);
    if (next === null) return;
    e.preventDefault();
    onChange(options[next]!.value);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  };

  return (
    <div
      className="segmented-control"
      role="radiogroup"
      aria-label={label}
      onKeyDown={handleKeyDown}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          className={option.value === value ? 'segmented-btn active' : 'segmented-btn'}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

interface SwitchRowProps {
  title: string;
  /** Said by screen readers before the title when the title alone is not clear, such as `Claude`. */
  context?: string;
  hint?: ReactNode;
  icon?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

/** The whole row is the switch, so it is easy to hit with a thumb. */
export function SwitchRow({
  title,
  context,
  hint,
  icon,
  checked,
  disabled,
  onChange,
}: SwitchRowProps) {
  const hintId = useId();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={context ? `${context}: ${title}` : title}
      aria-describedby={hint ? hintId : undefined}
      className="switch-row"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      {icon}
      <span className="switch-row-text">
        <span className="option-card-title">{title}</span>
        {hint && (
          <span id={hintId} className="option-card-desc">
            {hint}
          </span>
        )}
      </span>
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </button>
  );
}
