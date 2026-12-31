import { useEffect, useRef, useState } from 'react';
import type { Act } from '../../lib/use-workspaces.js';

/** One thing at a time. What went wrong is said, and the button can be tapped again. */
export function useAct(act: Act, onToast: (message: string) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const isHere = useRef(true);
  useEffect(() => {
    isHere.current = true;
    return () => {
      isHere.current = false;
    };
  }, []);
  /** Resolves to whether it worked. */
  const run = async (name: string, what: Parameters<Act>[0], done?: string): Promise<boolean> => {
    setBusy(name);
    const problem = await act(what);
    if (isHere.current) setBusy(null);
    const words = problem ?? done;
    if (words) onToast(words);
    return problem === null;
  };
  return { busy, run };
}
