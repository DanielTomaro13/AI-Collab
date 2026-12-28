import { useEffect, useState } from 'react';

const RESET_MS = 4000;

interface ConfirmButtonProps {
  className: string;
  label: string;
  /** Shown after the first tap. */
  confirmLabel: string;
  onConfirm: () => void;
}

/** For actions that are hard to undo: the first tap asks, the second one acts. */
export function ConfirmButton({ className, label, confirmLabel, onConfirm }: ConfirmButtonProps) {
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), RESET_MS);
    return () => clearTimeout(timer);
  }, [asking]);

  return (
    <button
      type="button"
      className={className}
      aria-live="polite"
      onBlur={() => setAsking(false)}
      onClick={() => {
        setAsking(!asking);
        if (asking) onConfirm();
      }}
    >
      {asking ? confirmLabel : label}
    </button>
  );
}
