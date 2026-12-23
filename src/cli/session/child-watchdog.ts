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
  let inAsk = false;
  let fired = false;

  const check = () => {
    if (fired || inAsk) return;
    const t = now();
    if (hardMs > 0 && t - startedAt >= hardMs) {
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

  const timer = setInterval(check, opts.tickMs ?? 5_000);
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    noteProgress(kind) {
      lastActivityAt = now();
      if (kind === "tool_start") inTool = true;
      else if (kind === "tool_end") inTool = false;
      else if (kind === "ask_start") inAsk = true;
      else if (kind === "ask_end") inAsk = false;
    },
    dispose() {
      fired = true;
      clearInterval(timer);
    },
  };
}
