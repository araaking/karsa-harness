// Generic MCP client (stdio, streamable HTTP, SSE) for servers handed to us by a client
// (ACP `mcpServers`). Imports core only.

export {
  buildDeferredMcpTools,
  connectMcpServers,
  mergeMcpTools,
  CALL_TIMEOUT_MS,
  MAX_DESCRIPTION_CHARS,
  MAX_SCHEMA_BYTES,
  SHUTDOWN_GRACE_MS,
  START_TIMEOUT_MS,
  type ConnectOptions,
  type ExposeOptions,
  type McpRemoteServer,
  type McpServerInput,
  type McpServerPool,
  type McpStdioServer,
  type McpTools,
} from "./client";
export {
  createMcpResourceTools,
  listServerPrompts,
  type McpPromptArgument,
  type McpPromptRef,
  type McpResourceServer,
} from "./resources";
export { mcpToolName, MCP_NAME_PREFIX, MAX_TOOL_NAME, sanitizePart } from "./names";
// `createMcpPool` is in ./pool: only a front end with several sessions loads it.
export { mapCallResult } from "./result";
