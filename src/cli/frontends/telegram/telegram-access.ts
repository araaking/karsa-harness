// Who may talk to the bot. A chat that may not gets told why at most once an hour.

const REFUSAL_EVERY_MS = 60 * 60_000;
const MAX_REMEMBERED = 1000;

export interface Sender {
  chatId: number;
  chatType: string;
  userId: number | undefined;
}

export interface Access {
  allowed: boolean;
  /** What to tell a refused sender, when it is time to tell them again. */
  reply?: string;
}

export function createAccessControl(opts: {
  allowedChatIds: readonly number[];
  allowedUserIds: readonly number[];
  extraAllowedChatIds?: () => readonly number[];
  now: () => number;
}): (sender: Sender, isText: boolean) => Access {
  const told = new Map<string, number>();

  function refusal(sender: Sender): string | undefined {
    const paired = opts.extraAllowedChatIds?.() ?? [];
    if (!opts.allowedChatIds.includes(sender.chatId) && !paired.includes(sender.chatId)) {
      return `Not authorized. Your chat id is ${sender.chatId}. Add it to [telegram] allowed_chat_ids in ~/.karsa/config.toml to use this bot.`;
    }
    // In a group every member shares the chat id, so the sender must be listed too.
    const isGroup = sender.chatType === "group" || sender.chatType === "supergroup";
    if (isGroup && (sender.userId === undefined || !opts.allowedUserIds.includes(sender.userId))) {
      return `Group chats also require the sender in [telegram] allowed_user_ids (your user id is ${sender.userId ?? "?"}). Ask the bot owner to add it.`;
    }
    return undefined;
  }

  return (sender, isText) => {
    const reply = refusal(sender);
    if (reply === undefined) return { allowed: true };
    if (!isText) return { allowed: false };
    const key = `${sender.chatId}:${sender.userId ?? ""}`;
    const now = opts.now();
    const last = told.get(key);
    if (last !== undefined && now - last < REFUSAL_EVERY_MS) return { allowed: false };
    told.delete(key);
    told.set(key, now);
    if (told.size > MAX_REMEMBERED) told.delete(told.keys().next().value!);
    return { allowed: false, reply };
  };
}
