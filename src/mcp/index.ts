// Generic MCP client (stdio, streamable HTTP, SSE) for servers handed to us by a client
// (ACP `mcpServers`). Imports core only.

export {
  connectMcpServers,
  CALL_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
  START_TIMEOUT_MS,
  type ConnectOptions,
  type McpRemoteServer,
  type McpServerInput,
  type McpStdioServer,
  type McpTools,
} from "./client";
export { mcpToolName, MCP_NAME_PREFIX, MAX_TOOL_NAME, sanitizePart } from "./names";
export { mapCallResult } from "./result";
