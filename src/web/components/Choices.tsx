import { useId, type KeyboardEvent, type ReactNode } from 'react';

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
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = options.findIndex((o) => o.value === value);
    const next = (at + step + options.length) % options.length;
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
