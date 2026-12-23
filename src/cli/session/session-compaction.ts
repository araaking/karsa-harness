// The structured compaction summarizer: one tool-less model call that turns the compaction
// prompt into a summary. Any failure returns `undefined`, so core falls back to the deterministic summary.

import type { Config } from "../../config";
import { buildStructuredCompactionPrompt, type CompactionSummaryResult, type Message } from "../../core";
import type { LlmClient, Usage } from "../../llm";
import type { CliDeps } from "../deps";
import { resolveApiKey } from "./session-env";
import { buildLlmChain, buildVariantLlmConfig, type LlmChain } from "./session-llm";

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
    const requestedModel = opts.model();
    let text = "";
    let usage: Usage | undefined;
    let usedModel: string | undefined;
    const emptyWithUsage = (): CompactionSummaryResult | undefined =>
      usage !== undefined ? { summary: "", usage, model: usedModel ?? requestedModel } : undefined;
    try {
      for await (const ev of opts.llm.stream(
        {
          model: requestedModel,
          system: COMPACTION_SYSTEM,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          tools: [],
          onUsage: (u) => {
            usage = { ...u };
          },
        },
        ac.signal,
      )) {
        if (ev.type === "text_delta") text += ev.text;
        else if (ev.type === "done") {
          if (!ev.usageMissing) usage = ev.usage;
          usedModel = ev.model ?? requestedModel;
          if (text === "") text = ev.message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
        } else if (ev.type === "error") {
          return emptyWithUsage();
        }
      }
      const summary = text.trim();
      return summary === ""
        ? emptyWithUsage()
        : {
            summary,
            ...(usage !== undefined ? { usage } : {}),
            ...(usedModel !== undefined ? { model: usedModel } : {}),
          };
    } catch {
      return emptyWithUsage();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
}

/**
 * The brief `/handoff` starts the next session with: the whole conversation through the compaction
 * summarizer. `refused` says why there is none; there is no deterministic fallback here.
 */
export async function writeHandoffBrief(inputs: {
  config: Config;
  deps: Pick<CliDeps, "env" | "createLlmClient">;
  messages: readonly Message[];
  /** The session's current model. */
  model: string;
  focus: string;
  signal: AbortSignal;
  onWarning: (message: string) => void;
  /** The session's clients when `/model` moved it off the primary provider. */
  on?: { chain: LlmClient; client: LlmClient } | undefined;
}): Promise<CompactionSummaryResult | { refused: string }> {
  const { config, deps, signal, onWarning } = inputs;
  if (config.compaction?.enabled === false || config.compaction?.llmSummary === false) {
    return { refused: "the summarizer is off ([compaction] in config.toml)" };
  }
  const resolved = (): CompactionOptions => {
    // A pinned summarizer model is the configured primary's; else the model in use, where it is.
    if (inputs.on && config.compaction?.model === undefined) {
      return { llm: config.compaction?.fallback === "none" ? inputs.on.client : inputs.on.chain, model: () => inputs.model };
    }
    const apiKey = resolveApiKey(config, deps.env);
    const chain = buildLlmChain({ config, deps, apiKey, onWarning });
    return resolveCompactionLlm({ config, chain, apiKey, mainModel: () => inputs.model });
  };
  const summarize = buildCompactionSummarizer(resolved());
  const result = await summarize(buildStructuredCompactionPrompt(inputs.messages, inputs.focus || undefined), signal);
  if (signal.aborted) return { refused: "cancelled" };
  if (!result || result.summary.trim() === "") return { refused: "the summarizer failed" };
  return result;
}
