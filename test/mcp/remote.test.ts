// Remote MCP transports (streamable HTTP and SSE) against hand-written fake servers over
// real loopback HTTP. No external server package is installed, so both fakes speak just
// enough JSON-RPC for initialize / notifications / tools/list / tools/call.

import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { connectMcpServers } from "../../src/mcp";

const TOOLS = [
  {
    name: "echo",
    description: "Echo back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
];

interface RpcMsg {
  id?: unknown;
  method?: string;
  params?: Record<string, any>;
}

function handleRpc(msg: RpcMsg): unknown {
  switch (msg.method) {
    case "initialize":
      return {
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-remote", version: "0" },
      };
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      return { content: [{ type: "text", text: `echo: ${String(args.text ?? "")}` }], isError: false };
    }
    case "ping":
      return {};
    default:
      return undefined;
  }
}

async function readJson(req: import("node:http").IncomingMessage): Promise<RpcMsg> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcMsg;
}

let servers: Server[] = [];
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(() => r()));
  }
  servers = [];
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (typeof addr !== "object" || addr === null) throw new Error("no port");
  return `http://127.0.0.1:${addr.port}`;
}

describe("streamable HTTP MCP server", () => {
  test("connect, list and call over POST JSON-RPC, with headers", async () => {
    const seenHeaders: string[] = [];
    const server = createServer(async (req, res) => {
      seenHeaders.push(String(req.headers["x-test"] ?? ""));
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const msg = await readJson(req);
      if (msg.method === undefined || msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const result = handleRpc(msg);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: result ?? {} }));
    });
    const url = await listen(server);

    const warnings: string[] = [];
    const mcp = await connectMcpServers(
      [{ name: "remote", url: `${url}/mcp`, headers: { "x-test": "yes" }, transport: "http" }],
      { cwd: process.cwd(), env: {}, onWarning: (m) => warnings.push(m) },
    );
    try {
      expect(warnings).toEqual([]);
      expect(mcp.tools.map((t) => t.name)).toEqual(["mcp__remote__echo"]);
      const res = await mcp.tools[0]!.execute("c1", { text: "hb" });
      expect(JSON.stringify(res.content)).toContain("echo: hb");
      expect(seenHeaders).toContain("yes");
    } finally {
      await mcp.stop();
    }
  });
});

describe("SSE MCP server", () => {
  test("connect via the endpoint event, call over POST + stream", async () => {
    let stream: import("node:http").ServerResponse | undefined;
    const server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("event: endpoint\ndata: /messages\n\n");
        stream = res;
        return;
      }
      if (req.method === "POST" && req.url === "/messages") {
        const msg = await readJson(req);
        res.writeHead(202);
        res.end();
        if (msg.id !== undefined && stream !== undefined) {
          const result = handleRpc(msg);
          stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: result ?? {} })}\n\n`);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const url = await listen(server);

    const warnings: string[] = [];
    const mcp = await connectMcpServers(
      [{ name: "remote", url: `${url}/sse`, headers: {}, transport: "sse" }],
      { cwd: process.cwd(), env: {}, onWarning: (m) => warnings.push(m) },
    );
    try {
      expect(warnings).toEqual([]);
      expect(mcp.tools.map((t) => t.name)).toEqual(["mcp__remote__echo"]);
      const res = await mcp.tools[0]!.execute("c1", { text: "over sse" });
      expect(JSON.stringify(res.content)).toContain("echo: over sse");
    } finally {
      await mcp.stop();
      stream?.end();
    }
  });
});
