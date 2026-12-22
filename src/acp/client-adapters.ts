// The client's file system and terminal as the session uses them: requests WE send to the client.

import type { Slot } from "./entry";
import type { Connection } from "./jsonrpc";
import type { ClientFs, ClientTerminal, TerminalExitStatus } from "./types";

/** The connection, and what the client said it supports in `initialize`. */
export interface ClientLink {
  conn: Connection;
  capabilities(): Record<string, unknown> | undefined;
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Update kinds an agent may send only when the client advertised them under `session`. */
export interface ClientFeatures {
  compaction: boolean;
  notices: boolean;
}

export function clientFeatures(caps: unknown): ClientFeatures {
  const session = asRecord(asRecord(caps)?.session);
  // `{}` advertises support; absent or null does not.
  return { compaction: asRecord(session?.compaction) !== undefined, notices: asRecord(session?.notices) !== undefined };
}

/** Builds the client-fs delegate when the client advertised it in `initialize`. */
export function clientFsFor({ conn, capabilities }: ClientLink, slot: Slot): ClientFs | null {
  const fs = asRecord(capabilities()?.fs);
  const canRead = fs?.readTextFile === true;
  const canWrite = fs?.writeTextFile === true;
  if (!canRead && !canWrite) return null;
  const obj = (v: unknown, method: string): Record<string, unknown> => {
    const r = asRecord(v);
    if (r === undefined) throw new Error(`${method} returned an unexpected result from the client.`);
    return r;
  };
  return {
    canRead,
    canWrite,
    async readTextFile(path, signal) {
      const r = obj(
        await conn.request("fs/read_text_file", { sessionId: slot.id ?? "", path }, signal !== undefined ? { signal } : undefined),
        "fs/read_text_file",
      );
      if (typeof r.content !== "string") throw new Error("fs/read_text_file returned no content.");
      return r.content;
    },
    async writeTextFile(path, content, signal) {
      await conn.request(
        "fs/write_text_file",
        { sessionId: slot.id ?? "", path, content },
        signal !== undefined ? { signal } : undefined,
      );
    },
  };
}

/** Builds the client-terminal delegate when the client advertised it in `initialize`. */
export function clientTerminalFor({ conn, capabilities }: ClientLink, slot: Slot): ClientTerminal | null {
  if (capabilities()?.terminal !== true) return null;
  const obj = (v: unknown, method: string): Record<string, unknown> => {
    const r = asRecord(v);
    if (r === undefined) throw new Error(`${method} returned an unexpected result from the client.`);
    return r;
  };
  const exitOf = (r: Record<string, unknown>): TerminalExitStatus | null => {
    const e = asRecord(r.exitStatus);
    if (e === undefined) return null;
    return {
      ...(typeof e.exitCode === "number" || e.exitCode === null ? { exitCode: e.exitCode as number | null } : {}),
      ...(typeof e.signal === "string" || e.signal === null ? { signal: e.signal as string | null } : {}),
    };
  };
  const req = (method: string, params: unknown, signal?: AbortSignal): Promise<unknown> =>
    conn.request(method, params, signal !== undefined ? { signal } : undefined);
  return {
    async create(command, args, cwd, signal) {
      const r = obj(
        await req("terminal/create", { sessionId: slot.id ?? "", command, args, cwd }, signal),
        "terminal/create",
      );
      if (typeof r.terminalId !== "string") throw new Error("terminal/create returned no terminalId.");
      return r.terminalId;
    },
    async output(terminalId, signal) {
      const r = obj(await req("terminal/output", { sessionId: slot.id ?? "", terminalId }, signal), "terminal/output");
      return {
        output: typeof r.output === "string" ? r.output : "",
        exitStatus: exitOf(r),
        truncated: r.truncated === true,
      };
    },
    async waitForExit(terminalId, signal) {
      const r = obj(
        await req("terminal/wait_for_exit", { sessionId: slot.id ?? "", terminalId }, signal),
        "terminal/wait_for_exit",
      );
      return exitOf(r);
    },
    async kill(terminalId, signal) {
      await req("terminal/kill", { sessionId: slot.id ?? "", terminalId }, signal);
    },
    async release(terminalId, signal) {
      await req("terminal/release", { sessionId: slot.id ?? "", terminalId }, signal);
    },
  };
}
