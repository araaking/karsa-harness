import type { ContextProvider, TurnSnapshot } from "../core/hooks";
import type { Tool } from "../core/types";
import type { Message } from "../core";

/** Everything a provider needs to talk to the user during setup. No direct terminal access. */
export interface SetupIO {
  info(msg: string): void;
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  input(question: string, def?: string): Promise<string>;
}

export interface Check {
  name: string;
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
}

export interface SetupOptions {
  /** Accept defaults without asking. */
  yes: boolean;
  cwd: string;
  /** Provider-specific flags (for example a business name). */
  options: Record<string, string | boolean>;
  /** The environment memory child processes are built from. Default: the process env. */
  env?: Record<string, string | undefined>;
}

export interface MemoryProvider {
  name: string;
  setup(io: SetupIO, opts: SetupOptions): Promise<void>;
  doctor(): Promise<Check[]>;
  start(ctx: StartContext): Promise<MemorySession>;
}

export interface MemorySession {
  /** Short text for a status line, for example "<provider>: <business> / <agent>". */
  label?: string;
  /** Text appended to the system prompt; empty when the provider has nothing to say. */
  guidance: string;
  contextProvider?: ContextProvider;
  tools: Tool[];
  /** Optional hook run before compaction drops older messages (time-bounded by the caller). */
  flush?(dropped: Message[], signal: AbortSignal): Promise<void>;
  onTurnEnd(snapshot: TurnSnapshot): Promise<void>;
  stop(): Promise<void>;
}

export interface StartContext {
  cwd: string;
  sessionId: string;
  /** Receives background problems (for example a capture that cannot run). */
  onWarning?: (message: string) => void;
  /** The environment memory child processes are built from. Default: the process env. */
  env?: Record<string, string | undefined>;
}
