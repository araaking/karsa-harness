// Karsa's own MCP server for an external engine: loopback only, a secret path and a bearer token.

import { afterEach, describe, expect, test } from "bun:test";
import { request } from "node:http";
import { startBridge, type Bridge } from "../../src/cli/engine/bridge-server";
import type { Tool } from "../../src/core";

let bridge: Bridge | undefined;
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
});

const echo: Tool = {
  name: "mcp__fake__echo",
  description: "Echo.",
  parameters: { type: "object", properties: { text: { type: "string" } } },
  async execute(_id, params) {
    return { content: [{ type: "text", text: `echo ${(params as { text?: string }).text ?? ""}` }] };
  },
};

interface Reply {
  status: number;
  body: any;
}

function send(url: string, o: { method?: string; headers?: Record<string, string>; body?: string; path?: string }): Promise<Reply> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: u.hostname, port: u.port, path: o.path ?? u.pathname, method: o.method ?? "POST", headers: o.headers, setHost: false },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text === "" ? undefined : JSON.parse(text) }));
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

const rpc = (method: string, params?: unknown, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

async function start(extra: Partial<Parameters<typeof startBridge>[0]> = {}) {
  bridge = await startBridge({ tools: [echo], version: "1", ...extra });
  const host = new URL(bridge.url).host;
  const headers = { ...bridge.headers, host, "content-type": "application/json" };
  return { bridge, host, headers };
}

describe("engine bridge server", () => {
  test("initialize, tools/list and tools/call answer over JSON", async () => {
    const { bridge, headers } = await start();
    expect(new URL(bridge.url).hostname).toBe("127.0.0.1");
    const init = await send(bridge.url, { headers, body: rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} }) });
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "karsa" }, capabilities: { tools: {} } });
    expect((await send(bridge.url, { headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status).toBe(202);
    const list = await send(bridge.url, { headers, body: rpc("tools/list") });
    expect(list.body.result.tools.map((t: any) => t.name)).toEqual(["fake__echo"]);
    const call = await send(bridge.url, { headers, body: rpc("tools/call", { name: "fake__echo", arguments: { text: "hi" } }) });
    expect(call.body.result).toEqual({ content: [{ type: "text", text: "echo hi" }] });
  });

  test("a bad token, a bad host, a wrong path, GET, DELETE, an Origin or a non-JSON body are refused", async () => {
    const { bridge, host, headers } = await start({ maxBodyBytes: 200 });
    const body = rpc("tools/list");
    expect((await send(bridge.url, { headers: { ...headers, authorization: "Bearer nope" }, body })).status).toBe(401);
    expect((await send(bridge.url, { headers: { host, "content-type": "application/json" }, body })).status).toBe(401);
    expect((await send(bridge.url, { headers: { ...headers, host: "evil.example:80" }, body })).status).toBe(403);
    expect((await send(bridge.url, { headers: { ...headers, origin: "http://evil.example" }, body })).status).toBe(403);
    expect((await send(bridge.url, { headers, body, path: "/mcp/guess" })).status).toBe(404);
    expect((await send(bridge.url, { method: "GET", headers })).status).toBe(405);
    expect((await send(bridge.url, { method: "DELETE", headers })).status).toBe(405);
    expect((await send(bridge.url, { headers: { ...headers, "content-type": "text/plain" }, body })).status).toBe(415);
    expect((await send(bridge.url, { headers, body: rpc("tools/call", { name: "fake__echo", arguments: { text: "x".repeat(400) } }) })).status).toBe(413);
  });

  test("permission_prompt answers with exactly one text block and no structured content", async () => {
    const calls: unknown[] = [];
    const { bridge, headers } = await start({
      permission: async (args) => {
        calls.push(args);
        return { behavior: "deny", message: "no" };
      },
    });
    const list = await send(bridge.url, { headers, body: rpc("tools/list") });
    const prompt = list.body.result.tools.find((t: any) => t.name === "permission_prompt");
    expect(prompt.outputSchema).toBeUndefined();
    const call = await send(bridge.url, { headers, body: rpc("tools/call", { name: "permission_prompt", arguments: { tool_name: "Bash", input: {}, extra: 1 } }) });
    expect(call.body.result).toEqual({ content: [{ type: "text", text: '{"behavior":"deny","message":"no"}' }] });
    expect(calls).toEqual([{ tool_name: "Bash", input: {}, extra: 1 }]);
  });

  test("a tool that is blocked or throws answers with an error result", async () => {
    const { bridge, headers } = await start({
      blocked: () => "Emergency stop is active.",
      redact: (t) => t.replace("Emergency", "E"),
    });
    const call = await send(bridge.url, { headers, body: rpc("tools/call", { name: "fake__echo", arguments: {} }) });
    expect(call.body.result).toEqual({ content: [{ type: "text", text: "E stop is active." }], isError: true });
    const unknown = await send(bridge.url, { headers, body: rpc("tools/call", { name: "nope", arguments: {} }) });
    expect(unknown.body.error.message).toContain("nope");
  });

  test("rejects non-string/number JSON-RPC ids with 400", async () => {
    const { bridge, headers } = await start();
    const bad = await send(bridge.url, {
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: { bad: true }, method: "ping" }),
    });
    expect(bad.status).toBe(400);
  });
});
