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
  /**
   * The static system prompt of the session. Optional and added after `version: 1` shipped, so
   * older logs do not have it and older readers ignore it.
   */
  system?: string;
  /** For a branch: the session this one was branched from (its log prefix was copied). */
  parentId?: string;
  /** For a branch: the last copied entry `seq` in the parent session. */
  branchFromSeq?: number;
}

export interface EntryDataMap {
  "user/message": { text: string; contextBlocks?: string[]; parts?: Content[] };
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
  /** Written by the wiring layer (`Agent.logMemoryCapture`), never by core itself. */
  "memory/capture": unknown;
  /** One background review run (written by the wiring layer through `Agent.logReview`). */
  "review/run": ReviewRunData;
  /**
   * A context compaction: everything replayed before this entry was replaced by `summary`,
   * keeping the newest `keepRecent` messages (see `applyCompaction` in compaction.ts).
   */
  "compaction/run": { summary: string; keepRecent: number; droppedMessages: number };
}

/** Outcome of one background review run. */
export interface ReviewRunData {
  kind: "memory" | "skill" | "combined" | "curate";
  reason: StopReason;
  /** Names of every tool the review called, in order. */
  toolCalls: string[];
  /** Labels of the successful calls that saved something. */
  saved: string[];
  /** Where the review's own log is. */
  logPath: string;
  costUsd?: number;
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
 * A resumed log continues after `resume.lastSeq` and, when `resume.headerWritten` is true, does
 * not write a second header.
 */
export class SessionLog {
  private seq: number;
  private headerWritten: boolean;

  constructor(
    private readonly opts: {
      sink?: SessionSink;
      header: Omit<SessionHeader, "type" | "version" | "createdAt">;
      now: () => number;
      onError: (err: unknown) => void;
      resume?: { lastSeq: number; headerWritten: boolean };
    },
  ) {
    this.seq = opts.resume?.lastSeq ?? 0;
    this.headerWritten = opts.resume?.headerWritten ?? false;
  }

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
