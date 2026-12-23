// What the front ends and the session host use of a session's agent. `Agent` (Karsa's own loop) is one
// implementation; a session whose work an external engine does has its own.

import type { Content, Message, Usage } from "../llm/types";
import type { AgentListener } from "./events";
import type { PromptResult } from "./types";

export interface AgentLike {
  /** Runs one prompt to its end. Refused while another one runs. */
  prompt(text: string): Promise<PromptResult>;
  /** Like `prompt`, from rich content parts (text and images). */
  promptContent(parts: Content[]): Promise<PromptResult>;
  /** Aborts what is running. No-op when idle. */
  abort(): void;
  readonly running: boolean;
  /** Listeners are awaited in order. */
  subscribe(listener: AgentListener): () => void;
  /** Copy of the message history. */
  readonly messages: readonly Message[];
  readonly model: string;
  /** Model calls one prompt may take. */
  readonly maxTurns: number;
  /** Text to add to the running (or the next) prompt. */
  steer(text: string): void;
  /** Takes back a steering text not used yet (`/rewind redo`). */
  unsteer(text: string): void;
  /** Runs after the current prompt, or right away when idle. */
  followUp(text: string): Promise<PromptResult>;
  clearFollowUps(): number;
  /** Cumulative cost in USD, or `undefined` when unknown. */
  readonly cost: number | undefined;
  /** Cost of the calls that could be priced. */
  readonly knownCost: number;
  readonly unpricedCalls: number;
  readonly lastCallUsage: Usage | undefined;
  readonly usage: Usage;
  readonly contextWindow: number | undefined;
  /** Highest `seq` of the session log. */
  readonly logSeq: number;
  /** Records a workspace checkpoint linked to a log position. */
  recordCheckpoint(ref: string, atSeq?: number): Promise<number>;
}
