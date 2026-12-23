// One chat session as the commands and the input loop see it.

import type { ChatUi } from "./chat-ui";
import type { SessionHost } from "../../session/session-host";
import type { LoadedConfig } from "../../session/session";
import type { StoredSession } from "../../store/session-store";

export interface ChatScope {
  ui: ChatUi;
  loaded: LoadedConfig;
  host: SessionHost;
  /** Folder the session runs in. */
  cwd: string;
  /** Set by `/new` and `/resume`; the loop then leaves and the next session starts. */
  switchTo: StoredSession | "new" | undefined;
  /** The slash command now running: Ctrl+C aborts it instead of leaving the chat. */
  command: AbortController | undefined;
}
