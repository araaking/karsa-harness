// The structured compaction summarizer: one tool-less model call that turns the compaction
// prompt into a summary. Any failure returns `undefined`, so core falls back to the deterministic summary.

import type { Config } from "../config";
import type { CompactionSummaryResult } from "../core";
import type { LlmClient, Usage } from "../llm";
import { buildVariantLlmConfig, type LlmChain } from "./session-llm";

export type CompactWith = (
  prompt: string,
  signal: AbortSignal,
) => Promise<CompactionSummaryResult | undefined>;

export const COMPACTION_SYSTEM = "You summarize conversations for context compaction. Output only the structured summary.";
export const COMPACTION_TIMEOUT_MS = 120_000;

export interface CompactionOptions {
  /** The client of the compaction role (the main chain by default; a role may bring its own). */
  llm: LlmClient;
  /** Model id, read at call time (the main model can be switched live). */
  model: () => string;
  timeoutMs?: number;
}

/** Chooses the client and model id for compaction summaries (`[compaction] model` and `fallback`). */
export function resolveCompactionLlm(inputs: {
  config: Pick<Config, "llm" | "compaction">;
  chain: Pick<LlmChain, "llm" | "primary" | "buildClient" | "wrapFallbacks">;
  apiKey: string;
  mainModel: () => string;
}): CompactionOptions {
  const cfg = inputs.config.compaction;
  if (cfg?.model !== undefined) {
    const pinned = cfg.model;
    const raw = inputs.chain.buildClient(buildVariantLlmConfig(inputs.config.llm, { model: pinned }), inputs.apiKey);
    return { llm: inputs.chain.wrapFallbacks(raw, cfg.fallback), model: () => pinned };
  }
  return {
    llm: cfg?.fallback === "none" ? inputs.chain.primary : inputs.chain.llm,
    model: inputs.mainModel,
  };
}

export function buildCompactionSummarizer(opts: CompactionOptions): CompactWith {
  return async (prompt, signal) => {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? COMPACTION_TIMEOUT_MS);
    try {
      const requestedModel = opts.model();
      let text = "";
      let usage: Usage | undefined;
      let usedModel: string | undefined;
      for await (const ev of opts.llm.stream(
        {
          model: requestedModel,
          system: COMPACTION_SYSTEM,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          tools: [],
        },
        ac.signal,
      )) {
        if (ev.type === "text_delta") text += ev.text;
        else if (ev.type === "done") {
          usage = ev.usage;
          usedModel = ev.model ?? requestedModel;
          if (text === "") text = ev.message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
        } else if (ev.type === "error") {
          return undefined;
        }
      }
      const summary = text.trim();
      return summary === ""
        ? undefined
        : {
            summary,
            ...(usage !== undefined ? { usage } : {}),
            ...(usedModel !== undefined ? { model: usedModel } : {}),
          };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
}
