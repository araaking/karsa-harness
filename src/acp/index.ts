// ACP (Agent Client Protocol v1) adapter: JSON-RPC 2.0 over newline-delimited text. As an agent: the
// mapping of agent events to `session/update`, permission requests, and the agent's methods. As a
// client (client*.ts): driving an external agent. Imports only core. Streams and the real sessions
// are injected by cli.

export {
  AcpAuthRequiredError,
  createAcpClient,
  type AcpClient,
  type AcpClientOptions,
  type AcpOpenedSession,
  type AcpOpenParams,
} from "./client";
export {
  createPermissionResponder,
  type AcpAskContext,
  type AcpPermissionHooks,
  type AcpPermissionResponse,
  type PermissionResponder,
} from "./client-permission";
export { AcpUpdateTranslator, type AcpUpdateHandlers } from "./client-updates";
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
  type RequestOptions,
} from "./jsonrpc";
export { asParams, parseMcpServers, type McpServerSpec } from "./params";
export { createAsk, parsePermissionResponse, permissionParams } from "./permission";
export { conversationToUpdates } from "./replay";
export { createAcpServer } from "./server";
export {
  DEFAULT_PAGE_SIZE,
  MODE_IDS,
  PROTOCOL_VERSION,
  type AcpAgentCapabilities,
  type AcpAgentInfo,
  type AcpAuthStatus,
  type AcpConfigOption,
  type AcpContextUsage,
  type AcpDiff,
  type AcpPermissionDecision,
  type AcpToolCall,
  type AcpModel,
  type AvailableCommand,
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
