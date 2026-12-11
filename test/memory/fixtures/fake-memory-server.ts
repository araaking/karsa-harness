// A hand-written stdio MCP server for the generic memory provider tests: JSON-RPC in, JSON-RPC out.

import { createInterface } from "node:readline";

const TOOLS = [
  {
    name: "recall",
    description: "Recall a fact.",
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "remember",
    description: "Save a fact.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
  {
    name: "wipe",
    description: "Erase everything.",
    inputSchema: { type: "object", properties: {} },
    annotations: { destructiveHint: true },
  },
  {
    name: "brief",
    description: "The context block.",
    inputSchema: { type: "object", properties: {} },
  },
];

function send(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return;
  }
  if (msg.method === undefined) return; // a response to something we sent (we send none)
  const id = msg.id;
  const reply = (result: unknown) => {
    if (id !== undefined) send({ jsonrpc: "2.0", id, result });
  };
  switch (msg.method) {
    case "initialize":
      reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-memory", version: "0" },
      });
      break;
    case "tools/list":
      reply({ tools: TOOLS });
      break;
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const text =
        name === "brief"
          ? "FACTS: deploy is on fridays"
          : name === "recall"
            ? `found: ${String(args.q ?? "")}`
            : name === "remember"
              ? `saved: ${String(args.text ?? "")}`
              : name === "wipe"
                ? "wiped"
                : `unknown tool ${String(name)}`;
      reply({ content: [{ type: "text", text }], isError: false });
      break;
    }
    case "ping":
      reply({});
      break;
    default:
      if (id !== undefined) {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${msg.method}` } });
      }
  }
});
