// The review kit of a session: everything a background review agent is built from. A review may
// run on its own model/provider ([review] model/provider/...); without an override it shares the
// main client, its model and its prompt cache.

import { skillsBackupsDir, skillsDir, type Config, type FallbackPolicy } from "../../config";
import type { Tool } from "../../core";
import { costOf, type LlmClient, type PriceOverrides } from "../../llm";
import type { CliDeps } from "../deps";
import type { ReviewKit } from "./review";
import { buildVariantLlmConfig } from "./session-llm";
import type { ProviderSwitch } from "./session-providers";
import type { SpendMeter } from "../store/spend";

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
  /** A review reads the session's history, which may hold another provider's blocks. */
  bind?: ((client: LlmClient, llm: Config["llm"]) => LlmClient) | undefined;
  windowOf: (model: string) => number | undefined;
  onWarning: (message: string) => void;
}

export interface ReviewLlm {
  llm: LlmClient;
  model: string;
  contextWindow: number | undefined;
}

/** `[review]` names its own model or provider: a `/model` switch of the session does not move it. */
function hasReviewOverride(review: Config["review"]): boolean {
  return [review.model, review.provider, review.baseUrl, review.apiKeyEnv, review.contextWindow].some((v) => v !== undefined);
}

/**
 * Keeps a review without a model of its own where the session is: on the primary provider it runs as
 * it started, elsewhere on the session's provider and model. Call after every switch.
 */
export function createReviewFollow(i: {
  kit: ReviewKit;
  config: Config;
  providers: ProviderSwitch;
  model: () => string;
  /** The model reviews use while the session is on the primary provider. */
  primaryModel: string;
  windowOf: (model: string) => number | undefined;
}): () => void {
  return () => {
    if (hasReviewOverride(i.config.review)) return;
    const { chain, client } = i.providers.active();
    const model = i.providers.current().primary ? i.primaryModel : i.model();
    i.kit.llm = i.config.review.fallback === "none" ? client : chain;
    i.kit.model = model;
    const window = i.windowOf(model);
    if (window === undefined) delete i.kit.contextWindow;
    else i.kit.contextWindow = window;
  };
}

/** The client/model/window reviews run on. Never presents the main provider's key to a different endpoint. */
export function resolveReviewLlm(inputs: ReviewLlmInputs): ReviewLlm {
  const { config, deps, onWarning } = inputs;
  const reviewCfg = config.review;
  const same: ReviewLlm = { llm: inputs.mainLlm, model: inputs.model, contextWindow: inputs.contextWindow };
  if (!hasReviewOverride(reviewCfg)) {
    return reviewCfg.fallback === "none" ? { ...same, llm: inputs.primaryLlm ?? inputs.mainLlm } : same;
  }
  const sameEndpoint =
    (reviewCfg.provider === undefined || reviewCfg.provider === config.llm.provider) &&
    (reviewCfg.baseUrl === undefined || reviewCfg.baseUrl === config.llm.baseUrl);
  // The main key goes only to the main provider's own endpoint, or where the user names it.
  let reviewKey = sameEndpoint ? inputs.apiKey : "";
  const keyEnv = reviewCfg.apiKeyEnv;
  if (keyEnv === "") {
    reviewKey = "";
  } else if (keyEnv !== undefined && keyEnv === config.llm.apiKeyEnv) {
    reviewKey = inputs.apiKey;
  } else if (keyEnv !== undefined) {
    const v = deps.env[keyEnv];
    if (v !== undefined && v !== "") {
      reviewKey = v;
    } else if (!sameEndpoint) {
      // Reviews fall back to the main client/model wholesale instead (chat itself is unaffected).
      onWarning(`The environment variable ${keyEnv} (review.api_key_env) is not set; reviews use the main model instead of a separate one.`);
      return same;
    } else {
      onWarning(`The environment variable ${keyEnv} (review.api_key_env) is not set; reviews use the main provider's key.`);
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
  const built = inputs.buildClient(llmConfig, reviewKey);
  const raw = inputs.bind?.(built, llmConfig) ?? built;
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
  spend: SpendMeter;
}

export function buildReviewKit(inputs: ReviewKitInputs): ReviewKit {
  const { review } = inputs;
  let claimed = 0;
  return {
    claimIndex: (wanted) => (claimed = Math.max(claimed + 1, wanted)),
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
    spend: inputs.spend,
  };
}
