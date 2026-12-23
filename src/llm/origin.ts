// Which provider made a block of the history. Signed thinking, opaque blocks and a tool call's extra
// fields mean something only to the server that sent them: when `/model` moves a session to another
// provider they are left out of what is sent there. The history itself keeps them, so going back
// replays them again.

import type { AssistantMessage, Content, LlmClient, Message } from "./types";

const isBound = (c: Content): c is Extract<Content, { type: "thinking" | "tool_call" | "opaque" }> =>
  c.type === "opaque" || (c.type === "thinking" && c.signature !== undefined) || (c.type === "tool_call" && c.providerData !== undefined);

function forProvider(messages: Message[], own: string, home: string): Message[] {
  const foreign = (c: Content): boolean => isBound(c) && (c.origin ?? home) !== own;
  return messages.map((m) => {
    if (m.role !== "assistant" || !m.content.some(foreign)) return m;
    const content = m.content.flatMap((c): Content[] => {
      if (!foreign(c)) return [c];
      if (c.type !== "tool_call") return [];
      const { providerData: _, ...call } = c;
      return [call];
    });
    return { ...m, content };
  });
}

function marked(message: AssistantMessage, own: string): AssistantMessage {
  if (!message.content.some(isBound)) return message;
  return { ...message, content: message.content.map((c) => (isBound(c) ? { ...c, origin: own } : c)) };
}

/**
 * `client`, which talks to provider `own`, as a session with several providers uses it: it is sent
 * only what it can read, and what it answers is marked as its own. `home` is the configured primary,
 * whose blocks older logs hold unmarked.
 */
export function bindToProvider(client: LlmClient, own: string, home: string): LlmClient {
  return {
    async *stream(request, signal) {
      for await (const ev of client.stream({ ...request, messages: forProvider(request.messages, own, home) }, signal)) {
        yield ev.type === "done" ? { ...ev, message: marked(ev.message, own) } : ev;
      }
    },
  };
}
