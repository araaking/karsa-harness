// The providers `karsa setup` and the app's setup screen offer, and when two addresses are one endpoint.

import type { LlmProviderName } from "../../config";

/**
 * Provider presets for interactive setup: picking one fills in the provider, base URL and
 * the conventional API-key variable name, so nothing has to be typed. The endpoint and
 * variable pairs mirror the provider registry in hermes-agent (`hermes_cli/auth.py`).
 */
export interface ProviderPreset {
  name: string;
  provider: LlmProviderName;
  baseUrl?: string;
  apiKeyEnv: string;
  hint: string;
  /** For a provider that lists its models to anyone: an address that refuses a wrong key. */
  keyCheckUrl?: string;
}

export const PRESETS: readonly ProviderPreset[] = [
  { name: "anthropic", provider: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", hint: "Anthropic (Claude)" },
  { name: "openrouter", provider: "openai-compat", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", hint: "OpenRouter, incl. Hermes models", keyCheckUrl: "https://openrouter.ai/api/v1/key" },
  { name: "openai", provider: "openai-compat", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", hint: "OpenAI API" },
  { name: "deepseek", provider: "openai-compat", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", hint: "DeepSeek" },
  { name: "ollama", provider: "openai-compat", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "", hint: "Ollama on this machine (no key)" },
  { name: "lmstudio", provider: "openai-compat", baseUrl: "http://127.0.0.1:1234/v1", apiKeyEnv: "", hint: "LM Studio on this machine (no key)" },
  { name: "vercel", provider: "openai-compat", baseUrl: "https://ai-gateway.vercel.sh/v1", apiKeyEnv: "AI_GATEWAY_API_KEY", hint: "Vercel AI Gateway (incl. Token Pass)", keyCheckUrl: "https://ai-gateway.vercel.sh/v1/credits" },
];

export function matchPreset(provider: LlmProviderName | undefined, baseUrl: string | undefined): ProviderPreset | undefined {
  if (provider === undefined) return undefined;
  return PRESETS.find((p) => p.provider === provider && (p.baseUrl === undefined || p.baseUrl === baseUrl));
}

export const ANTHROPIC_URL = "https://api.anthropic.com";

/** Two spellings of one endpoint compare equal; no base URL means the provider's own API. */
export function endpoint(provider: LlmProviderName, baseUrl: string | undefined): string {
  const url = baseUrl ?? (provider === "anthropic" ? ANTHROPIC_URL : "");
  if (!URL.canParse(url)) return url;
  const { protocol, host, pathname, search } = new URL(url);
  return `${protocol}//${host}${pathname.replace(/\/+$/, "")}${search}`;
}
