// A tiny stdio MCP server for tests (newline-delimited JSON-RPC), written by hand: no server package
// is installed. Run with `bun test/mcp/fake-server.ts [--fail-start | --hang-init | --list-error | --paginate]`.
// It only reads stdin and writes stdout; it touches nothing on disk.

const args = process.argv.slice(2);
if (args.includes("--fail-start")) {
  console.error("fake-server: refusing to start");
  process.exit(3);
}

interface ToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const tools: ToolDef[] = [
  {
    name: "echo",
    description: "Echoes the text back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: true },
  },
  { name: "fail", description: "Always reports an error.", inputSchema: { type: "object", properties: {} } },
  {
    name: "weird name!",
    description: "A name with characters the model APIs refuse.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "destroy",
    description: "Destructive.",
    inputSchema: { type: "object", properties: {} },
    annotations: { destructiveHint: true },
  },
  { name: "slow", description: "Never answers in time.", inputSchema: { type: "object", properties: {} } },
  { name: "mixed", description: "Returns several kinds of content.", inputSchema: { type: "object", properties: {} } },
  { name: "empty", description: "Returns nothing.", inputSchema: { type: "object", properties: {} } },
  { name: "who", description: "Reports pid, cwd and one env variable.", inputSchema: { type: "object", properties: { env: { type: "string" } } } },
  { name: "crash", description: "Exits the process.", inputSchema: { type: "object", properties: {} } },
];

// `--oversized`: tools that break the size limits.
if (args.includes("--oversized")) {
  tools.push(
    { name: "big", description: "x".repeat(10_000), inputSchema: { type: "object", properties: {} } },
    { name: "wide", description: "Schema too large.", inputSchema: { type: "object", description: "y".repeat(40_000) } },
    { name: "bad_image", description: "Returns an SVG.", inputSchema: { type: "object", properties: {} } },
  );
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: unknown, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function text(t: string, isError = false): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

function handle(msg: any): void {
  if (msg.method === "initialize") {
    if (args.includes("--hang-init")) return;
    reply(msg.id, {
      protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-server", version: "0.0.1" },
    });
    return;
  }
  if (msg.method === "tools/list") {
    if (args.includes("--list-error")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "tools/list is broken" } });
      return;
    }
    if (args.includes("--paginate")) {
      // Pages of two tools: the cursor is the index of the first tool of the page.
      const start = msg.params?.cursor === undefined ? 0 : Number(msg.params.cursor);
      const page = tools.slice(start, start + 2);
      const next = start + 2 < tools.length ? String(start + 2) : undefined;
      reply(msg.id, { tools: page, ...(next !== undefined ? { nextCursor: next } : {}) });
      return;
    }
    reply(msg.id, { tools });
    return;
  }
  if (msg.method === "tools/call") {
    const name: string = msg.params?.name;
    const a = msg.params?.arguments ?? {};
    switch (name) {
      case "echo":
        reply(msg.id, text(`echo: ${a.text}`));
        return;
      case "fail":
        reply(msg.id, text("it failed on purpose", true));
        return;
      case "weird name!":
      case "destroy":
        reply(msg.id, text(`ran ${name}`));
        return;
      case "slow":
        return; // no answer
      case "mixed":
        reply(msg.id, {
          content: [
            { type: "text", text: "first" },
            { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
            { type: "resource_link", name: "doc", uri: "file:///doc.md" },
            { type: "resource", resource: { uri: "file:///x.txt", text: "embedded text" } },
            { type: "resource", resource: { uri: "file:///x.bin", blob: "AAAA" } },
          ],
        });
        return;
      case "big":
        reply(msg.id, text(Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join("\n")));
        return;
      case "bad_image":
        reply(msg.id, { content: [{ type: "image", data: Buffer.from("<svg/>").toString("base64"), mimeType: "image/svg+xml" }] });
        return;
      case "empty":
        reply(msg.id, { content: [] });
        return;
      case "who":
        reply(
          msg.id,
          text(JSON.stringify({ pid: process.pid, cwd: process.cwd(), value: a.env ? (process.env[a.env] ?? null) : null })),
        );
        return;
      case "crash":
        process.exit(9);
        return;
      default:
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        return;
    }
  }
  if (msg.id !== undefined && msg.method !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
  // notifications (initialized, cancelled, ...) need no answer
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let i = buffer.indexOf("\n");
  while (i >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (line !== "") {
      try {
        handle(JSON.parse(line));
      } catch (e) {
        console.error(`fake-server: bad message: ${e}`);
      }
    }
    i = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));

export {};
