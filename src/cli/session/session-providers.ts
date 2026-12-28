// The providers a session can talk to: `[llm]` and each distinct `[[llm.fallback]]` provider
// (adapter + base URL + key variable), and the switch between them. A provider that the config does
// not name cannot be picked, and each one only ever gets its own key.

import type { Config, LlmFallbackConfig } from "../../config";
import type { LlmClient } from "../../llm";
import type { CliDeps } from "../deps";
import { configuredModels } from "./model-switch";
import { buildVariantLlmConfig, fallbackLlmConfig, llmEndpoint, providerId, type LlmChain } from "./session-llm";

export interface ProviderSlot {
  id: string;
  /** "OpenRouter", "DeepSeek", "Anthropic", or the host of another base URL. */
  name: string;
  primary: boolean;
  /** `[llm]`, or its variant for the first fallback entry on this provider. */
  llm: Config["llm"];
  /** The `[[llm.fallback]]` entries on this provider. */
  fallbacks: LlmFallbackConfig[];
  /** The models config.toml names for it. */
  configured: string[];
}

const KNOWN_PROVIDERS: Readonly<Record<string, { name: string; catalog: string }>> = {
  "openrouter.ai": { name: "OpenRouter", catalog: "openrouter" },
  "api.deepseek.com": { name: "DeepSeek", catalog: "deepseek" },
  "api.anthropic.com": { name: "Anthropic", catalog: "anthropic" },
  "api.openai.com": { name: "OpenAI", catalog: "openai" },
  "ai-gateway.vercel.sh": { name: "Vercel AI Gateway", catalog: "vercel" },
  "api.groq.com": { name: "Groq", catalog: "groq" },
  "api.mistral.ai": { name: "Mistral", catalog: "mistral" },
  "api.x.ai": { name: "xAI", catalog: "xai" },
  "api.together.xyz": { name: "Together", catalog: "togetherai" },
  "generativelanguage.googleapis.com": { name: "Google", catalog: "google" },
};

/** The models.dev provider id for a known endpoint hostname, if any. */
export function catalogProviderFor(endpoint: string): string | undefined {
  if (!URL.canParse(endpoint)) return undefined;
  return KNOWN_PROVIDERS[new URL(endpoint).hostname]?.catalog;
}

function providerName(llm: Config["llm"]): string {
  const endpoint = llmEndpoint(llm);
  if (!URL.canParse(endpoint)) return llm.provider;
  const { hostname, host } = new URL(endpoint);
  return KNOWN_PROVIDERS[hostname]?.name ?? host;
}

/** The configured providers, the primary first. */
export function providerSlots(config: Config): ProviderSlot[] {
  const slot = (llm: Config["llm"], primary: boolean): ProviderSlot => ({
    id: providerId(llm),
    name: providerName(llm),
    primary,
    llm,
    fallbacks: [],
    configured: [],
  });
  const slots = [slot(config.llm, true)];
  for (const fb of config.llm.fallbacks ?? []) {
    const llm = fallbackLlmConfig(config.llm, fb);
    let on = slots.find((s) => s.id === providerId(llm));
    if (!on) slots.push((on = slot(llm, false)));
    on.fallbacks.push(fb);
  }
  const [primary, ...others] = slots as [ProviderSlot, ...ProviderSlot[]];
  for (const s of others) s.configured = [...new Set(s.fallbacks.map((f) => f.model))];
  // Another provider's fallback model is not the primary's, unless the primary names it too.
  const elsewhere = new Set(others.flatMap((s) => s.configured));
  primary.configured = configuredModels(config).filter(
    (id) => id === config.llm.model || primary.fallbacks.some((f) => f.model === id) || !elsewhere.has(id),
  );
  // Two providers on one host differ by their key variable: its name (not its value) tells them apart.
  for (const s of slots) {
    if (slots.filter((o) => providerName(o.llm) === s.name.split(" · ")[0]).length > 1 && s.llm.apiKeyEnv) {
      s.name = `${s.name} · ${s.llm.apiKeyEnv}`;
    }
  }
  return slots;
}

/** The config of a client that runs `model` on a provider other than the primary. */
export function slotLlm(config: Config, slot: ProviderSlot, model: string): Config["llm"] {
  if (slot.primary) return buildVariantLlmConfig(config.llm, { model });
  const entry = slot.fallbacks.find((f) => f.model === model) ?? slot.fallbacks[0]!;
  const { maxTokens, effort, ...shared } = fallbackLlmConfig(config.llm, entry);
  return {
    ...shared,
    model,
    ...(entry.model === model && maxTokens !== undefined ? { maxTokens } : {}),
    ...(entry.model === model && effort !== undefined ? { effort } : {}),
  };
}

/** The environment variable a provider needs and does not have. */
export function missingKey(slot: ProviderSlot, env: CliDeps["env"]): string | undefined {
  const name = slot.llm.apiKeyEnv;
  return name !== "" && !env[name] ? name : undefined;
}

export interface ProviderClients {
  /** The provider's client with the fallback chain behind it. */
  chain: LlmClient;
  client: LlmClient;
}

export interface ProviderSwitch {
  slots: readonly ProviderSlot[];
  /** What the main agent calls: whatever provider is in use now. */
  llm: LlmClient;
  /** The same without the fallback chain. */
  primary: LlmClient;
  current(): ProviderSlot;
  /** The clients of the provider in use, to hand to work that must not move with a later switch. */
  active(): ProviderClients;
  /** The provider of a model asked for by id alone: the current one, else the only one that names it. */
  slotFor(model: string): ProviderSlot;
  /** Throws why calls cannot move to provider `id` now. */
  check(id: string): ProviderSlot;
  use(id: string, model: string): void;
}

export function createProviderSwitch(i: {
  config: Config;
  env: CliDeps["env"];
  chain: LlmChain;
  /** True while a turn runs: it keeps the provider it started on. */
  running: () => boolean;
}): ProviderSwitch {
  const { config, env, chain } = i;
  const slots = providerSlots(config);
  const start = { chain: chain.llm, client: chain.primary };
  const built = new Map<string, ProviderClients>();
  let active: { slot: ProviderSlot } & ProviderClients = { slot: slots[0]!, ...start };

  const check = (id: string): ProviderSlot => {
    const slot = slots.find((s) => s.id === id);
    if (!slot) throw new Error("That provider is not configured in config.toml.");
    if (slot === active.slot) return slot;
    if (i.running()) throw new Error("Wait for the current turn to finish before switching provider.");
    const missing = slot.primary ? undefined : missingKey(slot, env);
    if (missing !== undefined) throw new Error(`the environment variable ${missing} is not set`);
    return slot;
  };

  const clientsOf = (slot: ProviderSlot, model: string): ProviderClients => {
    if (slot.primary) return start;
    const llm = slotLlm(config, slot, model);
    const kind = `${slot.id} ${llm.maxTokensParam ?? ""} ${llm.effort ?? ""}`;
    let clients = built.get(kind);
    if (!clients) {
      const client = chain.bind(chain.buildClient(llm, llm.apiKeyEnv === "" ? "" : (env[llm.apiKeyEnv] ?? "")), llm);
      // Its own chain: what made the last provider cool down says nothing about this one.
      // Omit this provider's fallback entries so a transient error does not retry the same provider twice.
      built.set(kind, (clients = { client, chain: chain.wrapFallbacks(client, undefined, slot.id) }));
    }
    return clients;
  };

  return {
    slots,
    llm: { stream: (request, signal) => active.chain.stream(request, signal) },
    primary: { stream: (request, signal) => active.client.stream(request, signal) },
    current: () => active.slot,
    active: () => ({ chain: active.chain, client: active.client }),
    slotFor(model) {
      if (active.slot.configured.includes(model)) return active.slot;
      const named = slots.filter((s) => s.configured.includes(model));
      return named.length === 1 ? named[0]! : active.slot;
    },
    check,
    use(id, model) {
      const slot = check(id);
      active = { slot, ...clientsOf(slot, model) };
    },
  };
}

/** The provider and model a resumed session goes back to, when the config still allows it. */
export function restoredModel(
  switcher: ProviderSwitch,
  config: Config,
  env: CliDeps["env"],
  last: { model: string; provider?: { id: string; name: string } } | undefined,
  onWarning: (message: string) => void,
): { model: string; providerId: string } | undefined {
  if (!last) return undefined;
  const slot = last.provider ? switcher.slots.find((s) => s.id === last.provider!.id) : switcher.slots[0]!;
  const missing = slot && !slot.primary ? missingKey(slot, env) : undefined;
  if (slot && missing === undefined) return { model: last.model, providerId: slot.id };
  const why = slot ? `whose key variable ${missing} is not set` : "which config.toml no longer configures";
  onWarning(`This session last used ${last.model} on ${last.provider?.name}, ${why}: using ${config.llm.model}.`);
  return undefined;
}
