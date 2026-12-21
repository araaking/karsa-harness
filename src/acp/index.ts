// ACP (Agent Client Protocol v1) adapter: JSON-RPC 2.0 over newline-delimited text, the mapping of
// agent events to `session/update`, permission requests, and the agent's methods. Imports only core.
// Streams and the real sessions are injected by cli.

export { promptToParts, promptToText } from "./content";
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
export { createAcpServer } from "./server";
export {
  DEFAULT_PAGE_SIZE,
  MODE_IDS,
  PROTOCOL_VERSION,
  type AcpModel,
  type AcpServer,
  type AcpServerOptions,
  type ClientFs,
  type ClientTerminal,
  type ConfigOptionDef,
  type HostSession,
  type OpenParams,
  type PlanEntryUpdate,
  type SessionAgent,
  type SessionHost,
  type SessionSummary,
  type TerminalExitStatus,
} from "./types";
export { callLocations, callTitle, describeCall, MCP_TOOL_PREFIX, toolKind, type ToolKind } from "./tool-meta";
export {
  TurnTranslator,
  UNFINISHED_CALL_TEXT,
  type PlanEntry,
  type SendUpdate,
  type SessionUpdate,
  type ToolCallSnapshot,
  type TranslatorOptions,
} from "./updates";
