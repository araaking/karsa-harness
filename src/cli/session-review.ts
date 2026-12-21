// The review kit of a session: everything a background review agent is built from. A review may
// run on its own model/provider ([review] model/provider/...); without an override it shares the
// main client, its model and its prompt cache.

import { skillsBackupsDir, skillsDir, type Config, type FallbackPolicy } from "../config";
import type { Tool } from "../core";
import { costOf, type LlmClient, type PriceOverrides } from "../llm";
import type { CliDeps } from "./deps";
import type { ReviewKit } from "./review";
import { buildVariantLlmConfig } from "./session-llm";

export interface ReviewLlmInputs {
  config: Config;
  deps: Pick<CliDeps, "env">;
  mainLlm: LlmClient;
  primaryLlm?: LlmClient | undefined;
  wrapFallbacks?: ((client: LlmClient, policy?: FallbackPolicy) => LlmClient) | undefined;
  model: string;
  contextWindow: number | undefined;
  apiKey: string;
  buildClient: (llm: Config["llm"], apiKey: string) => LlmClient;
  windowOf: (model: string) => number | undefined;
  onWarning: (message: string) => void;
}

export interface ReviewLlm {
  llm: LlmClient;
  model: string;
  contextWindow: number | undefined;
}

/** The client/model/window reviews run on. Never presents the main provider's key to a different endpoint. */
export function resolveReviewLlm(inputs: ReviewLlmInputs): ReviewLlm {
  const { config, deps, onWarning } = inputs;
  const reviewCfg = config.review;
  const same: ReviewLlm = { llm: inputs.mainLlm, model: inputs.model, contextWindow: inputs.contextWindow };
  const hasOverride =
    reviewCfg.model !== undefined ||
    reviewCfg.provider !== undefined ||
    reviewCfg.baseUrl !== undefined ||
    reviewCfg.apiKeyEnv !== undefined ||
    reviewCfg.contextWindow !== undefined;
  if (!hasOverride) {
    return reviewCfg.fallback === "none" ? { ...same, llm: inputs.primaryLlm ?? inputs.mainLlm } : same;
  }
  const sameEndpoint =
    (reviewCfg.provider === undefined || reviewCfg.provider === config.llm.provider) &&
    (reviewCfg.baseUrl === undefined || reviewCfg.baseUrl === config.llm.baseUrl);
  let reviewKey = inputs.apiKey;
  let endpointDiffers = !sameEndpoint;
  if (reviewCfg.apiKeyEnv !== undefined && reviewCfg.apiKeyEnv !== config.llm.apiKeyEnv) {
    const v = reviewCfg.apiKeyEnv === "" ? "" : deps.env[reviewCfg.apiKeyEnv];
    if (v !== undefined && v !== "") {
      reviewKey = v;
      endpointDiffers = false;
    } else if (reviewCfg.apiKeyEnv !== "" && endpointDiffers) {
      // Reviews fall back to the main client/model wholesale instead (chat itself is unaffected).
      onWarning(
        `The environment variable ${reviewCfg.apiKeyEnv} (review.api_key_env) is not set; reviews use the main model instead of a separate one.`,
      );
      return same;
    } else if (reviewCfg.apiKeyEnv !== "") {
      onWarning(
        `The environment variable ${reviewCfg.apiKeyEnv} (review.api_key_env) is not set; reviews use the main provider's key.`,
      );
    }
  }
  const llmConfig = buildVariantLlmConfig(config.llm, {
    ...(reviewCfg.provider !== undefined ? { provider: reviewCfg.provider } : {}),
    ...(reviewCfg.model !== undefined ? { model: reviewCfg.model } : {}),
    ...(reviewCfg.baseUrl !== undefined ? { baseUrl: reviewCfg.baseUrl } : {}),
    ...(reviewCfg.apiKeyEnv !== undefined ? { apiKeyEnv: reviewCfg.apiKeyEnv } : {}),
    ...(reviewCfg.contextWindow !== undefined ? { contextWindow: reviewCfg.contextWindow } : {}),
  });
  const model = reviewCfg.model ?? inputs.model;
  const raw = inputs.buildClient(llmConfig, reviewKey);
  const llm = sameEndpoint && inputs.wrapFallbacks ? inputs.wrapFallbacks(raw, reviewCfg.fallback) : raw;
  return {
    llm,
    model,
    contextWindow: reviewCfg.contextWindow ?? (reviewCfg.model !== undefined ? inputs.windowOf(model) : inputs.contextWindow),
  };
}

export interface ReviewKitInputs {
  config: Config;
  home: string;
  cwd: string;
  dir: string;
  sessionId: string;
  system: string;
  review: ReviewLlm;
  readTool: Tool;
  skillTools: Tool[];
  memoryTools: Tool[];
  platform?: string | undefined;
  priceOverrides: PriceOverrides;
  now: () => number;
  onWarning: (message: string) => void;
}

export function buildReviewKit(inputs: ReviewKitInputs): ReviewKit {
  const { review } = inputs;
  return {
    llm: review.llm,
    model: review.model,
    system: inputs.system,
    cwd: inputs.cwd,
    dir: inputs.dir,
    sessionId: inputs.sessionId,
    skillsDir: skillsDir(inputs.home),
    skillsBackupsDir: skillsBackupsDir(inputs.home),
    readTool: inputs.readTool,
    skillTools: inputs.skillTools,
    memoryTools: inputs.memoryTools,
    rules: inputs.config.permissions.rules,
    ...(inputs.platform ? { platform: inputs.platform as NodeJS.Platform } : {}),
    maxIterations: inputs.config.review.maxIterations,
    ...(review.contextWindow !== undefined ? { contextWindow: review.contextWindow } : {}),
    costOf: (m, usage) => costOf(m, usage, inputs.priceOverrides),
    now: inputs.now,
    onWarning: inputs.onWarning,
  };
}
