// `/api/setup*`, served only with `--allow-setup`: choose a provider, test a key by listing its models,
// and save the config and the key.

import type { IncomingMessage, ServerResponse } from "node:http";
import { listSetupModels, LlmSetupError, saveLlmSetup, setupProviders } from "../../session/llm-setup";
import { json, readJson } from "./web-guard";
import type { RouteContext } from "./web-routes";

/** A string field of the request body; its value is never quoted back, it may be a key. */
function field(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new LlmSetupError(`${name} must be a string`, 400, "bad_request");
  return value;
}

async function request(req: IncomingMessage) {
  const body = await readJson(req);
  const apiKey = field(body, "apiKey");
  const baseUrl = field(body, "baseUrl");
  return {
    preset: field(body, "preset") ?? "",
    model: field(body, "model") ?? "",
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  };
}

/** `path` is what follows `/api/setup`. */
export async function setupRoute(ctx: RouteContext, path: string[], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const [sub] = path;
  if (path.length > 1 || (sub !== undefined && sub !== "providers" && sub !== "models")) return json(res, 404, { error: "not found" });
  if (req.method !== (sub === "providers" ? "GET" : "POST")) return json(res, 405, { error: "method not allowed" });
  try {
    if (sub === "providers") return json(res, 200, { providers: await setupProviders(ctx.deps) });
    if (sub === "models") return json(res, 200, { models: await listSetupModels(ctx.deps, await request(req)) });
    const { notices } = await saveLlmSetup(ctx.deps, await request(req));
    // Open sessions move to what was saved: the idle ones now, the others once they are idle.
    await ctx.state.reload();
    const problem = ctx.state.problem();
    if (problem !== undefined) return json(res, 500, { error: problem });
    json(res, 200, { ok: true, notices });
  } catch (e) {
    if (e instanceof LlmSetupError) return json(res, e.exitCode, { error: e.message, code: e.code });
    throw e;
  }
}
