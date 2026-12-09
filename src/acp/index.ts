// ACP (Agent Client Protocol v1) adapter: JSON-RPC 2.0 over newline-delimited text, the mapping of
// agent events to `session/update`, permission requests, and the agent's methods. Imports only core.
// Streams and the real sessions are injected by cli.

export { promptToText } from "./content";
export {
  createConnection,
  ErrorCode,
  invalidParams,
  invalidRequest,
  RpcError,
  sessionNotFound,
  type Connection,
  type ConnectionOptions,
  type RequestContext,
  type RequestId,
} from "./jsonrpc";
export { asParams, parseMcpServers, type McpServerSpec } from "./params";
export { createAsk, parsePermissionResponse, permissionParams } from "./permission";
export { conversationToUpdates } from "./replay";
export {
  createAcpServer,
  DEFAULT_PAGE_SIZE,
  PROTOCOL_VERSION,
  type AcpServer,
  type AcpServerOptions,
  type HostSession,
  type OpenParams,
  type SessionAgent,
  type SessionHost,
  type SessionSummary,
} from "./server";
export { callLocations, callTitle, describeCall, MCP_TOOL_PREFIX, toolKind, type ToolKind } from "./tool-meta";
export {
  TurnTranslator,
  UNFINISHED_CALL_TEXT,
  type SendUpdate,
  type SessionUpdate,
  type ToolCallSnapshot,
  type TranslatorOptions,
} from "./updates";
