// One open session as the server tracks it.

import type { HostSession } from "./types";
import type { TurnTranslator } from "./updates";

export interface Slot {
  id?: string;
  translator?: TurnTranslator;
}

export interface Entry {
  id: string;
  cwd: string;
  additionalDirectories?: string[];
  session: HostSession;
  translator: TurnTranslator;
  unsubscribe(): void;
  running: boolean;
  cancelled: boolean;
  closing: boolean;
  hasTitle: boolean;
  settled: Promise<void> | undefined;
}

/** Aborts the running prompt of a session (no-op when idle). The prompt then ends as `cancelled`. */
export function cancel(entry: Entry): void {
  if (!entry.running || entry.cancelled) return; // one abort per prompt is enough
  entry.cancelled = true;
  entry.session.agent.abort();
}
