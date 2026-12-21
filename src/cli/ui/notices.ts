// One-line notices from background work (a finished review). They must never land in the middle
// of a turn being rendered: while the agent is busy they are held, and come out when the turn ends.

/** Shown while leaving a session that still has an exit review to wait for. */
export const EXIT_REVIEW_NOTICE =
  "Reviewing the session to save what is worth keeping... press Ctrl+C to skip";

export interface NoticeOptions {
  /** True while a prompt is being rendered. */
  isBusy: () => boolean;
  /** Writes one line (no trailing newline) when the chat is idle. */
  emit: (line: string) => void;
}

export interface Notices {
  /** Shows the line now when idle, otherwise holds it. */
  push(line: string): void;
  /** Shows every held line, in order. Call when a prompt ends and before the next input prompt. */
  flush(): void;
  /** Number of held lines. */
  readonly held: number;
}

export function createNotices(options: NoticeOptions): Notices {
  const held: string[] = [];
  return {
    push(line) {
      if (options.isBusy()) held.push(line);
      else options.emit(line);
    },
    flush() {
      while (held.length > 0) options.emit(held.shift()!);
    },
    get held() {
      return held.length;
    },
  };
}
