// An MCP server that does not leave when its stdin closes (to test the forced kill). Test helper only.
// It answers initialize / tools/list / tools/call("who") and otherwise stays alive for a minute.

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let i = buffer.indexOf("\n");
  while (i >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    i = buffer.indexOf("\n");
    if (line === "") continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stubborn", version: "0" } },
      });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "who", inputSchema: { type: "object", properties: {} } }] } });
    } else if (msg.method === "tools/call") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ pid: process.pid }) }] } });
    }
  }
});
process.stdin.on("end", () => {
  // deliberately stay alive
});
process.on("SIGTERM", () => {
  // ignored on purpose; only a forced kill ends this process
});
setTimeout(() => process.exit(0), 60_000);

export {};
