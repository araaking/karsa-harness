// Everything the CLI needs from the outside world, so `runCli` can be driven without a terminal.

import { homedir } from "node:os";
import type { LlmConfig, LlmProviderName } from "../config";
import type { LlmClient } from "../llm";
import type { MemoryProvider } from "../memory";

/** One model-listing request from `karsa setup`. */
export interface ListModelsQuery {
  provider: LlmProviderName;
  baseUrl?: string;
  apiKey: string;
}

/** Anything we can write text to. `isTTY` decides whether colour is used. */
export interface OutStream {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

export interface InStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
}

export type Env = Readonly<Record<string, string | undefined>>;

export interface CliDeps {
  stdin: InStream;
  stdout: OutStream;
  stderr: OutStream;
  env: Env;
  cwd: string;
  /** Clock in ms. */
  now: () => number;
  /** Home folder used when `KARSA_HOME` is not set. Default `os.homedir()`. */
  homedir?: string;
  platform?: string;
  /** Version of the runtime, shown by `doctor`. Default `Bun.version`. */
  runtimeVersion?: string;
  /** Session ids; default a random 8-character id. */
  newSessionId?: () => string;
  /** Test seam: build the LLM client. Default builds the real adapter for the configured provider. */
  createLlmClient?: (llm: LlmConfig, apiKey: string) => LlmClient;
  /** Test seam: build the memory provider. Default is the registry in `src/memory`. */
  createMemoryProvider?: (name: string, settings: Record<string, unknown>) => MemoryProvider;
  /** Test seam: list the models a provider offers during setup. Default queries the provider's models endpoint. */
  listModels?: (query: ListModelsQuery) => Promise<string[]>;
  /** Subscribe to Ctrl+C style interrupts (SIGINT). Returns an unsubscribe function. */
  interrupts?: (handler: () => void) => () => void;
  /**
   * Fetches the models.dev catalog body. Only `realDeps` sets this; test harnesses leave it
   * unset so sessions stay offline and use cache/built-in tables only.
   */
  fetchModelsDev?: () => Promise<string>;
}

/** The deps `main.ts` uses: the real terminal and process. */
export function realDeps(): CliDeps {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    now: Date.now,
    homedir: homedir(),
    platform: process.platform,
    runtimeVersion: typeof Bun !== "undefined" ? Bun.version : undefined,
    interrupts(handler) {
      process.on("SIGINT", handler);
      return () => {
        process.off("SIGINT", handler);
      };
    },
    async fetchModelsDev() {
      const MAX_BYTES = 16 * 1024 * 1024;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        const res = await fetch("https://models.dev/api.json", {
          headers: { accept: "application/json" },
          signal: controller.signal,
          redirect: "follow",
        });
        if (!res.ok) throw new Error(`models.dev answered ${res.status}`);
        if (res.url !== "") {
          const finalUrl = new URL(res.url);
          if (finalUrl.protocol !== "https:" && finalUrl.protocol !== "http:") {
            throw new Error(`models.dev redirected to unexpected protocol: ${finalUrl.protocol}`);
          }
        }
        const declared = Number(res.headers.get("content-length") ?? "");
        if (Number.isFinite(declared) && declared > MAX_BYTES) {
          throw new Error(`models.dev response too large (${declared} bytes)`);
        }
        const body = res.body;
        if (!body) return await res.text();
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let total = 0;
        let out = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(`models.dev response exceeded ${MAX_BYTES} bytes`);
          }
          out += decoder.decode(value, { stream: true });
        }
        return out + decoder.decode();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** An error whose message is meant for the user; printed as `error: <message>`, exit code 1. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
