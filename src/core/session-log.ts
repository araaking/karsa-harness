import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Content, Message, Usage } from "../llm/types";
import type { StopReason } from "./types";

/** First line of every session log. `createdAt` and every envelope `time` come from the injected clock (ms). */
export interface SessionHeader {
  type: "session";
  version: 1;
  id: string;
  createdAt: number;
  cwd: string;
  model: string;
}

export interface EntryDataMap {
  "user/message": { text: string; contextBlocks?: string[] };
  "assistant/message": { message: Message; usage: Usage; cost?: number };
  "tool/call": { toolCallId: string; name: string; args: unknown };
  "permission/decision": {
    toolCallId: string;
    name: string;
    decision: "allow" | "deny";
    source: "rule" | "user" | "unattended" | "default";
    reason?: string;
  };
  "tool/result": { toolCallId: string; isError: boolean; content: Content[]; outputPath?: string };
  "turn/end": { reason: StopReason; detail?: string };
  /** Reserved; nothing in core writes it. */
  "memory/capture": unknown;
}

export type EntryType = keyof EntryDataMap;

export type Envelope<K extends EntryType> = { type: K; seq: number; time: number; data: EntryDataMap[K] };

export type SessionEntry = SessionHeader | { [K in EntryType]: Envelope<K> }[EntryType];

export interface SessionSink {
  append(entry: SessionEntry): Promise<void>;
}

export interface MemorySink extends SessionSink {
  readonly entries: SessionEntry[];
}

/** Keeps entries in an array. For tests. */
export function createMemorySink(): MemorySink {
  const entries: SessionEntry[] = [];
  return {
    entries,
    async append(entry) {
      entries.push(entry);
    },
  };
}

/** Appends one JSON object per line. The path is always supplied by the caller. */
export function createFileSink(path: string): SessionSink {
  let ready: Promise<unknown> | undefined;
  return {
    async append(entry) {
      ready ??= mkdir(dirname(path), { recursive: true });
      await ready;
      await appendFile(path, JSON.stringify(entry) + "\n", "utf8");
    },
  };
}

/**
 * Writes the header once, then envelopes with a strictly increasing `seq` starting at 1.
 * A sink failure is reported through `onError` and never throws.
 */
export class SessionLog {
  private seq = 0;
  private headerWritten = false;

  constructor(
    private readonly opts: {
      sink?: SessionSink;
      header: Omit<SessionHeader, "type" | "version" | "createdAt">;
      now: () => number;
      onError: (err: unknown) => void;
    },
  ) {}

  async writeHeader(): Promise<void> {
    if (this.headerWritten) return;
    this.headerWritten = true;
    await this.write({
      type: "session",
      version: 1,
      createdAt: this.opts.now(),
      ...this.opts.header,
    });
  }

  async append<K extends EntryType>(type: K, data: EntryDataMap[K]): Promise<void> {
    const entry = { type, seq: ++this.seq, time: this.opts.now(), data } as SessionEntry;
    await this.write(entry);
  }

  private async write(entry: SessionEntry): Promise<void> {
    if (!this.opts.sink) return;
    try {
      await this.opts.sink.append(entry);
    } catch (err) {
      this.opts.onError(err);
    }
  }
}
