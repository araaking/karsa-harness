import { join, resolve } from "node:path";
import { errorMessage } from "../shared/errors";
import { createNoneProvider, createNoneSession } from "./none";
import type { MemoryProvider, MemorySession, StartContext } from "./types";

export type { Check, MemoryProvider, MemorySession, ServerFolders, SetupIO, SetupOptions, StartContext } from "./types";
export { createNoneProvider, createNoneSession } from "./none";

/** Stands in for a provider until it is first used, so an unused one (and the MCP SDK) is never loaded. */
function lazyProvider(name: string, load: () => Promise<MemoryProvider>): MemoryProvider {
  let loaded: Promise<MemoryProvider> | undefined;
  const real = () => (loaded ??= load());
  return {
    name,
    setup: async (io, opts) => (await real()).setup(io, opts),
    doctor: async (at) => (await real()).doctor(at),
    start: async (ctx) => (await real()).start(ctx),
  };
}

const factories: Record<string, (settings: Record<string, unknown>) => MemoryProvider> = {
  ingatan: (settings) =>
    lazyProvider("ingatan", async () => (await import("./ingatan/provider")).createIngatanProvider(settings)),
  mcp: (settings) =>
    lazyProvider("mcp", async () => (await import("./mcp-provider")).createGenericMcpMemoryProvider(settings)),
  none: () => createNoneProvider(),
};

/** Provider used when the config does not name one. */
export const defaultMemoryProviderName = "ingatan";

export const memoryProviderNames: readonly string[] = Object.keys(factories);

/** Short human-readable descriptions shown by `karsa setup`. */
export const memoryProviderDescriptions: Readonly<Record<string, string>> = {
  ingatan: "Local shared memory via Ingatan MCP",
  mcp: "Connect your own MCP memory server",
  none: "No memory (fastest way to start)",
};

/** The settings of each provider's `[memory.<name>]` table and their types; the config checks them. */
const settingTypes = {
  ingatan: {
    command: "string",
    env: "table",
    auto_recall: "boolean",
    recall_budget_tokens: "number",
    directive_capture: "boolean",
  },
  mcp: { command: "string", args: "strings", env: "table", context_tool: "string", tool_prefix: "string", cwd: "cwd" },
} as const;

/**
 * The folders on this machine that hold memory data, whichever provider is active: what the OS sandbox
 * hides from commands. The home `[memory.ingatan] env` or the environment names (read as the server reads
 * it: `~` expanded, relative to the folder it starts in), and the default one, which other tools may use.
 */
export function memoryDataDirs(at: {
  settings: Readonly<Record<string, Record<string, unknown>>>;
  env: Readonly<Record<string, string | undefined>>;
  userHome: string;
  cwd: string;
}): string[] {
  const table = at.settings.ingatan?.env as Record<string, unknown> | undefined;
  const configured = table?.INGATAN_HOME ?? at.env.INGATAN_HOME;
  const named = typeof configured === "string" ? configured.trim() : "";
  const fallback = join(at.userHome, ".ingatan");
  if (named === "") return [fallback];
  const expanded = named === "~" || named.startsWith("~/") ? join(at.userHome, named.slice(1)) : named;
  return [...new Set([resolve(at.cwd, expanded), fallback])];
}

/** What `loadConfig` and `parseConfig` need to know about memory providers. */
export const memoryConfigOptions = { defaultMemoryProvider: defaultMemoryProviderName, memoryKeys: settingTypes };

export function createMemoryProvider(name: string, settings: Record<string, unknown> = {}): MemoryProvider {
  const factory = Object.hasOwn(factories, name) ? factories[name] : undefined;
  if (!factory) {
    throw new Error(`Unknown memory provider "${name}". Valid providers: ${memoryProviderNames.join(", ")}.`);
  }
  return factory(settings);
}

/** Default time a provider gets to start before the session continues without memory. */
export const START_TIMEOUT_MS = 35_000;

/**
 * Starts a provider. A memory failure must never kill the session: when `start` throws or
 * times out, the session continues with the "none" session after `onWarning`.
 */
export async function startMemory(
  provider: MemoryProvider,
  ctx: StartContext,
  onWarning: (message: string) => void,
  timeoutMs: number = START_TIMEOUT_MS,
): Promise<MemorySession> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startPromise = (async () => provider.start({ ...ctx, onWarning: ctx.onWarning ?? onWarning }))();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`start timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([startPromise, timeout]);
  } catch (e) {
    // If start eventually succeeds after a timeout, shut that session down.
    startPromise.then((s) => s.stop().catch(() => {}), () => {});
    const reason = errorMessage(e);
    onWarning(`Memory provider "${provider.name}" could not start; continuing without memory. ${reason}`);
    return createNoneSession();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
