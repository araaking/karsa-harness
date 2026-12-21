// The two kinds of timer the web and Telegram front-ends need, injectable so tests drive the clock.

export interface Timers {
  /** Runs `fn` once after `ms`. Returns the cancel function. Never keeps the process alive by itself. */
  after(ms: number, fn: () => void): () => void;
  /** Runs `fn` every `ms`. Returns the cancel function. */
  every(ms: number, fn: () => void): () => void;
}

export const realTimers: Timers = {
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
  every(ms, fn) {
    const t = setInterval(fn, ms);
    t.unref?.();
    return () => clearInterval(t);
  },
};
