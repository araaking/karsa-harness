// Text someone else wrote (a web page, an issue, an MCP server's answer) can hold instructions for the
// model. A memory tool saves what every later session will read, so once such text is in a session,
// saving is no longer allowed without a question: one page could otherwise steer all sessions to come.

const WEB_TOOLS: ReadonlySet<string> = new Set(["web_fetch", "web_search"]);
/** Common programs that print what others wrote. Not all of them: `git log` or a file in a clone can too. */
const FETCHING_COMMAND = /(?:^|[\s;&|(`'"/])(?:curl|wget|gh|glab|lynx|w3m|xh)(?:\.exe)?\s/;

export const isMcpTool = (name: string): boolean =>
  name === "mcp_call" || name.startsWith("mcp__") || name.startsWith("mcp_resource_");

/** Does the result of this call hold text from outside the user's own machine? `command`: what bash runs. */
export function bringsOutsideText(tool: string, command?: string): boolean {
  return WEB_TOOLS.has(tool) || isMcpTool(tool) || (command !== undefined && FETCHING_COMMAND.test(command));
}

/** Shared by all gates of a session, its children's included. */
export interface OutsideText {
  /** Such text has come in. It stays so: what the model has read, it has read. */
  seen: boolean;
}
