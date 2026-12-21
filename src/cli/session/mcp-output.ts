// The size limit for MCP tool results, the same as for built-in tools. The `mcp` module may not
// import `tools`, so this is injected into `connectMcpServers`.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { writePrivateFile } from "../../shared/atomic-file";
import { truncateMiddle } from "../../tools";

/**
 * Keeps the head and tail of a long result and saves the full text in the session's outputs folder.
 * The folder is asked for at call time, because a session's folder may be known only after connecting.
 */
export function createMcpTextCap(outputsDir: () => string | undefined): (text: string) => Promise<string> {
  return async (text) => {
    const cut = truncateMiddle(text);
    if (!cut.truncated) return text;
    const dir = outputsDir();
    if (dir === undefined) return cut.text;
    const path = join(dir, `mcp-${randomBytes(4).toString("hex")}.txt`);
    try {
      await writePrivateFile(path, text);
    } catch {
      return cut.text; // no room for the full copy: the cut text still goes to the model
    }
    return truncateMiddle(text, path).text;
  };
}
