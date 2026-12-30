// A running web server over a test sandbox, shared by the `karsa serve` API tests.

import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createWebServer, type CreateWebServerOptions, type WebServer } from "../../src/cli/frontends/web/web";
import type { Turn } from "../support/fake-llm";
import { makeHarness, type Harness, type HarnessOptions, type Sandbox } from "./helpers";

export type StartWebOptions = Omit<CreateWebServerOptions, "deps" | "loaded" | "host" | "port"> &
  Pick<HarnessOptions, "env" | "memory" | "listModels" | "checkKey">;

export interface Web {
  h: Harness;
  server: WebServer;
  /** `http://127.0.0.1:<port>` */
  base: string;
}

/**
 * Listens on a free loopback port; the caller closes `server`. With `allowSetup` the sandbox needs no
 * config, as with `karsa serve --allow-setup`.
 */
export async function startWeb(sb: Sandbox, turns: Turn[] = [], options: StartWebOptions = {}): Promise<Web> {
  const { env, memory, listModels, checkKey, ...serverOptions } = options;
  const h = makeHarness(sb, { turns, ...(env ? { env } : {}), ...(memory ? { memory } : {}), ...(listModels ? { listModels } : {}), ...(checkKey ? { checkKey } : {}) });
  const loaded = serverOptions.allowSetup ? {} : { loaded: await loadCliConfig(h.deps) };
  const server = createWebServer({ deps: h.deps, ...loaded, ...serverOptions, host: "127.0.0.1", port: 0 });
  const { port } = await server.listen();
  return { h, server, base: `http://127.0.0.1:${port}` };
}

export function webHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", "x-karsa-token": token };
}

/** Reads an SSE stream until `needle` appears in what arrived (or times out), then cancels it. */
export async function readUntil(res: Response, needle: string, timeoutMs = 8000): Promise<string> {
  const reader = res.body!.getReader();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!text.includes(needle) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  void reader.cancel().catch(() => {});
  return text;
}
