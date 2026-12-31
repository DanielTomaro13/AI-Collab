import { useMemo, useState } from 'react';

interface Dated {
  id: string;
  createdAt: number;
}

export interface KeptOpen<T extends Dated> {
  /** Everything there is, and what is being changed the way it was when that began. */
  shown: T[];
  isOpen: (id: string) => boolean;
  open: (item: T) => void;
  close: (id: string) => void;
  closeAll: () => void;
}

/**
 * What is being changed stays where it is, whatever another device does to it meanwhile. Otherwise the words that are
 * being typed would be gone.
 */
export function useKeptOpen<T extends Dated>(items: readonly T[]): KeptOpen<T> {
  const [opened, setOpened] = useState<readonly T[]>([]);
  const acts = useMemo(
    () => ({
      open: (item: T) => setOpened((now) => [...now.filter(({ id }) => id !== item.id), item]),
      close: (id: string) => setOpened((now) => now.filter((one) => one.id !== id)),
      closeAll: () => setOpened([]),
    }),
    [],
  );
  return useMemo(() => {
    const before = new Map(opened.map((one) => [one.id, one]));
    const gone = opened.filter(({ id }) => !items.some((item) => item.id === id));
    const here = items.map((item) => before.get(item.id) ?? item);
    return {
      ...acts,
      shown: gone.length === 0 ? here : [...here, ...gone].sort((a, b) => a.createdAt - b.createdAt),
      isOpen: (id: string) => before.has(id),
    };
  }, [items, opened, acts]);
}
