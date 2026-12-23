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

// `--probe NAME` (repeatable): the `brief` tool also reports whether NAME is in this process's env;
// `--probe-cwd`: it also reports the folder the process runs in;
// `--paginate`: tools/list answers two tools per page, following `nextCursor`.
const argv = process.argv.slice(2);
const probeCwd = argv.includes("--probe-cwd");
const probes = argv.flatMap((a, i) => (a === "--probe" && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
const paginate = argv.includes("--paginate");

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
    case "tools/list": {
      if (!paginate) {
        reply({ tools: TOOLS });
        break;
      }
      const start = msg.params?.cursor === undefined ? 0 : Number(msg.params.cursor);
      const next = start + 2 < TOOLS.length ? String(start + 2) : undefined;
      reply({ tools: TOOLS.slice(start, start + 2), ...(next !== undefined ? { nextCursor: next } : {}) });
      break;
    }
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const text =
        name === "brief"
          ? ["FACTS: deploy is on fridays", ...probes.map((n) => `${n}=${process.env[n] ?? "<unset>"}`), ...(probeCwd ? [`cwd=${process.cwd()}`] : [])].join("\n")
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
