// The Telegram Bot API over fetch: requests, the long poll, and sending long replies.

import { errorMessage } from "../../deps";
import { splitTelegramText } from "./telegram-text";

export interface TelegramApiLike {
  request(method: string, payload: unknown, signal?: AbortSignal): Promise<unknown>;
  downloadFile?(filePath: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer>;
}

/** Client-side cap on one request: a hung connection must not hold up that chat's queue. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** The same for one long-poll, with headroom over the up to 30 s the server waits. */
export const GET_UPDATES_TIMEOUT_MS = 45_000;

/** The real Bot API over fetch. */
export function createTelegramApi(
  token: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): TelegramApiLike {
  return {
    async request(method, payload, signal) {
      const limitMs = method === "getUpdates" ? GET_UPDATES_TIMEOUT_MS : timeoutMs;
      const limit = AbortSignal.timeout(limitMs);
      const bounded = signal !== undefined ? AbortSignal.any([signal, limit]) : limit;
      let res: Response;
      let body: Record<string, unknown> | undefined;
      try {
        res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: bounded,
        });
        body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
        bounded.throwIfAborted(); // a body cut off by an abort is not an empty success
      } catch (e) {
        // A new error on purpose: fetch errors can carry the URL, and the URL holds the bot token.
        const reason = limit.aborted
          ? `no answer within ${limitMs / 1000} s`
          : errorMessage(e).replaceAll(`bot${token}`, "bot<token>");
        throw new Error(`Telegram ${method} failed: ${reason}`);
      }
      if (!res.ok || body?.ok === false) {
        const err = new Error(
          `Telegram ${method} failed: ${String(body?.description ?? `HTTP ${res.status}`)}`,
        ) as Error & { retryAfterMs?: number };
        const params = body?.parameters as Record<string, unknown> | undefined;
        const retryAfter = params?.retry_after;
        if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
          err.retryAfterMs = retryAfter * 1000;
        }
        throw err;
      }
      return body?.result;
    },
    async downloadFile(filePath, maxBytes, signal) {
      const safeRel = filePath.replace(/^\/+/, "");
      const limit = AbortSignal.timeout(timeoutMs);
      const bounded = signal !== undefined ? AbortSignal.any([signal, limit]) : limit;
      let res: Response;
      try {
        res = await fetchFn(`https://api.telegram.org/file/bot${token}/${safeRel}`, { signal: bounded });
      } catch (e) {
        const reason = limit.aborted ? `no answer within ${timeoutMs / 1000} s` : errorMessage(e).replaceAll(`bot${token}`, "bot<token>");
        throw new Error(`Telegram file download failed: ${reason}`);
      }
      if (!res.ok) throw new Error(`Telegram file download failed: HTTP ${res.status}`);
      const len = Number(res.headers.get("content-length") ?? "0");
      if (len > maxBytes) throw new Error(`Telegram file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error(`Telegram file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      return buf;
    },
  };
}

/** The wait Telegram asked for in a 429, capped so one reply cannot park the bot for hours. */
export function retryDelayMs(error: unknown): number | undefined {
  const ms = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(ms, 300_000) : undefined;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Sends `text` as one or more messages. A 429 is waited out once per chunk; a chunk that still fails
 * does not stop the next ones, and the first failure is thrown at the end.
 */
export async function sendTelegramText(
  api: TelegramApiLike,
  chatId: number,
  text: string,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  let failure: unknown;
  for (const chunk of splitTelegramText(text)) {
    if (chunk.trim() === "") continue; // Telegram refuses an empty message
    const send = () => api.request("sendMessage", { chat_id: chatId, text: chunk });
    try {
      await send().catch(async (e) => {
        const delay = retryDelayMs(e);
        if (delay === undefined) throw e;
        await wait(delay);
        return send();
      });
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure !== undefined) throw failure;
}

/** One `getUpdates` long-poll that is abandoned after `timeoutMs` even if the connection hangs silently. */
export function pollUpdates(
  api: TelegramApiLike,
  offset: number,
  signal: AbortSignal,
  timeoutMs: number = GET_UPDATES_TIMEOUT_MS,
): Promise<unknown> {
  return api.request("getUpdates", { offset, timeout: 30 }, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
}
