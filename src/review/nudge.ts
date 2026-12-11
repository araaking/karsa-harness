// Nudge counters: when is a background review due? Pure; no clock, no IO.

import type { StopReason } from "../core";

export type ReviewKind = "memory" | "skill" | "combined" | "curate";

export interface NudgeOptions {
  /** User prompts between memory reviews; 0 turns memory review off. */
  memoryInterval: number;
  /** Tool-calling model calls between skill reviews; 0 turns skill review off. */
  skillInterval: number;
  /** The memory session exposes tools to save with. */
  memoryPossible: boolean;
  /** Skills are enabled. */
  skillPossible: boolean;
}

export interface PromptSummary {
  stopReason: StopReason;
  /** Model calls of the prompt that asked for tools. */
  toolIterations: number;
}

/**
 * The memory counter goes up by one per user prompt; the skill counter by the number of model calls
 * that asked for tools (the same meaning as `_turns_since_memory` / `_iters_since_skill` in hermes).
 * Only a prompt that ended with `end_turn` counts. A kind that cannot run (no memory tools, skills
 * off, interval 0) is never due.
 */
export class Nudges {
  private memory = 0;
  private skill = 0;

  constructor(private readonly opts: NudgeOptions) {}

  get memoryOn(): boolean {
    return this.opts.memoryPossible && this.opts.memoryInterval > 0;
  }

  get skillOn(): boolean {
    return this.opts.skillPossible && this.opts.skillInterval > 0;
  }

  /** False when no kind can ever run: the reviewer has nothing to do. */
  get available(): boolean {
    return this.memoryOn || this.skillOn;
  }

  get counts(): { memory: number; skill: number } {
    return { memory: this.memory, skill: this.skill };
  }

  promptEnded(p: PromptSummary): void {
    if (p.stopReason !== "end_turn") return;
    this.memory += 1;
    this.skill += Math.max(0, p.toolIterations);
  }

  due(): { memory: boolean; skill: boolean } {
    return {
      memory: this.memoryOn && this.memory >= this.opts.memoryInterval,
      skill: this.skillOn && this.skill >= this.opts.skillInterval,
    };
  }

  /** The review to run now: both kinds due give `combined`; nothing due gives `undefined`. */
  dueKind(): ReviewKind | undefined {
    const d = this.due();
    if (d.memory && d.skill) return "combined";
    if (d.memory) return "memory";
    if (d.skill) return "skill";
    return undefined;
  }

  /** The kind of a review that is not tied to a counter (the one at exit): every kind that is on. */
  anyKind(): ReviewKind | undefined {
    if (this.memoryOn && this.skillOn) return "combined";
    if (this.memoryOn) return "memory";
    if (this.skillOn) return "skill";
    return undefined;
  }

  /** A review of this kind has started: its counters start over. (`curate` counts as skill.) */
  consume(kind: ReviewKind): void {
    if (kind !== "skill" && kind !== "curate") this.memory = 0;
    if (kind !== "memory") this.skill = 0;
  }

  /** A review of this kind was cancelled before it finished: it is due again. */
  rearm(kind: ReviewKind): void {
    if (kind !== "skill" && kind !== "curate" && this.memoryOn) this.memory = Math.max(this.memory, this.opts.memoryInterval);
    if (kind !== "memory" && this.skillOn) this.skill = Math.max(this.skill, this.opts.skillInterval);
  }

  /** The main agent itself just saved to memory or to a skill, so that counter starts over. */
  noteSaved(which: "memory" | "skill"): void {
    if (which === "memory") this.memory = 0;
    else this.skill = 0;
  }
}
