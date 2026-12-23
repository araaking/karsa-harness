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

/** Where a user-chosen memory server may start. Without it: the project folder. */
export interface ServerFolders {
  /** Whether the user trusts the project folder; when not, such a server starts in `neutralDir`. */
  trusted: boolean;
  /** A folder that holds nothing of the project; created by whoever starts a server there. */
  neutralDir: string;
}

export interface SetupOptions {
  /** Accept defaults without asking. */
  yes: boolean;
  cwd: string;
  /** Provider-specific flags (for example a business name). */
  options: Record<string, string | boolean>;
  /** The environment memory child processes are built from. Default: the process env. */
  env?: Record<string, string | undefined>;
  folders?: ServerFolders;
}

export interface MemoryProvider {
  name: string;
  setup(io: SetupIO, opts: SetupOptions): Promise<void>;
  /** `at`: the folder `doctor` is run in. Default: the process cwd. */
  doctor(at?: { cwd: string; folders?: ServerFolders }): Promise<Check[]>;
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
  /** Optional non-destructive memory upkeep pass (F2-12). */
  maintain?(): Promise<string>;
  /** Optional read-only listing of pending memory proposals for user review (F2-12). */
  proposals?(): Promise<string>;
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
  folders?: ServerFolders;
}
