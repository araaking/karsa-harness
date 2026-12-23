// Stall watchdog for sub-agents (F2-05 / E4.8): distinguishes idle stalls from long-running tools,
// pauses while waiting on permission prompts, and optionally enforces a hard timeout.

export interface WatchdogOptions {
  stallIdleS?: number;
  stallToolS?: number;
  timeoutS?: number;
  onStall(reason: string): void;
  now?: () => number;
  tickMs?: number;
}

export interface ChildWatchdog {
  noteProgress(kind: "idle" | "tool_start" | "tool_end" | "ask_start" | "ask_end"): void;
  dispose(): void;
}

export function createChildWatchdog(opts: WatchdogOptions): ChildWatchdog {
  const now = opts.now ?? Date.now;
  const idleMs = (opts.stallIdleS ?? 450) * 1000;
  const toolMs = (opts.stallToolS ?? 1200) * 1000;
  const hardMs = (opts.timeoutS ?? 0) * 1000;
  const startedAt = now();
  let lastActivityAt = startedAt;
  let inTool = false;
  /** Open questions (they queue up), and the time they have taken: none of it counts against the child. */
  let asks = 0;
  let askingSince = 0;
  let askedMs = 0;
  let fired = false;

  const check = () => {
    if (fired || asks > 0) return;
    const t = now();
    if (hardMs > 0 && t - startedAt - askedMs >= hardMs) {
      fired = true;
      opts.onStall(`child exceeded hard timeout of ${opts.timeoutS}s`);
      return;
    }
    const threshold = inTool ? toolMs : idleMs;
    if (threshold > 0 && t - lastActivityAt >= threshold) {
      fired = true;
      opts.onStall(
        inTool
          ? `child stalled inside a tool call for ${Math.round(threshold / 1000)}s`
          : `child made no progress for ${Math.round(threshold / 1000)}s`,
      );
    }
  };

  // Often enough for the smallest threshold, never more than every 10 ms.
  const smallest = Math.min(...[idleMs, toolMs, hardMs].filter((ms) => ms > 0), 20_000);
  const timer = setInterval(check, opts.tickMs ?? Math.max(10, Math.min(5_000, smallest / 4)));
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    noteProgress(kind) {
      lastActivityAt = now();
      if (kind === "tool_start") inTool = true;
      else if (kind === "tool_end") inTool = false;
      else if (kind === "ask_start") {
        if (asks++ === 0) askingSince = lastActivityAt;
      } else if (kind === "ask_end" && asks > 0) {
        if (--asks === 0) askedMs += lastActivityAt - askingSince;
      }
    },
    dispose() {
      fired = true;
      clearInterval(timer);
    },
  };
}
