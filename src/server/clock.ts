/** The time and the only timers of whatever does things by itself, so that a test can set both. */
export interface Clock {
  now(): number;
  /** Calls `fn` again and again, `ms` apart, until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};
