import { link, mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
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
  "compaction/run": {
    summary: string;
    keepRecent: number;
    droppedMessages: number;
    via?: "llm" | "deterministic";
    /** Set when oversized tool results in the kept tail were cut to this many chars (replay repeats the cut). */
    tailTrimChars?: number;
    usage?: Usage;
    cost?: number;
  };
  /**
   * The provider rejected an image: every image block in the history up to here was replaced by
   * `IMAGE_REMOVED_TEXT` (replay applies the same replacement), so the session does not keep failing.
   */
  "history/strip-images": { reason: string; removed: number };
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === "EPERM";
  }
}

/**
 * A session log holds prompts, tool output and file contents: only the owner reads it. Modes apply
 * to what is CREATED (POSIX; Node ignores them on Windows); an existing log keeps its mode.
 */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

let lockTmpCounter = 0;

/**
 * Single-writer guard: `<path>.lock` holds the owner's pid. Uses temp-file + hardlink so the pid
 * is present atomically from creation (with an `open("wx")` fallback if hardlinks are unsupported).
 * A live other-process owner refuses; a dead (or our own) lock is broken and replaced.
 */
async function acquireWriterLock(path: string): Promise<void> {
  const lockPath = `${path}.lock`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmpPath = `${lockPath}.${process.pid}.${++lockTmpCounter}.tmp`;
    let linked = false;
    try {
      await writeFile(tmpPath, `${process.pid}\n`, { encoding: "utf8", mode: FILE_MODE });
      try {
        await link(tmpPath, lockPath);
        linked = true;
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        if (code === "EEXIST") {
          // Handle below as existing lock.
        } else if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "EACCES") {
          const fh = await open(lockPath, "wx", FILE_MODE);
          try {
            await fh.writeFile(`${process.pid}\n`, "utf8");
          } finally {
            await fh.close();
          }
          linked = true;
        } else {
          throw e;
        }
      }
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
    if (linked) return;

    let raw = "";
    try {
      raw = await readFile(lockPath, "utf8");
    } catch {
      continue; // lock vanished between link and read; retry
    }
    let pid = Number.parseInt(raw.trim(), 10) || undefined;
    if (pid === undefined) {
      // If another process just created the lock via fallback open("wx") before writing its pid,
      // wait briefly before assuming it is corrupt/abandoned.
      const st = await stat(lockPath).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs < 1000) {
        await new Promise<void>((r) => setTimeout(r, 30));
        raw = await readFile(lockPath, "utf8").catch(() => "");
        pid = Number.parseInt(raw.trim(), 10) || undefined;
      }
    }
    if (pid !== undefined && pid !== process.pid && pidAlive(pid)) {
      throw new Error(
        `the session log ${path} is already open by process ${pid}; refusing a second writer`,
      );
    }
    await unlink(lockPath).catch(() => {});
  }
  throw new Error(`could not take the writer lock for ${path}`);
}

/**
 * Repairs a torn tail left by a crash mid-write: a last line that does not parse as JSON is
 * truncated away; a complete last line that merely lacks its newline is kept (the caller writes
 * the newline before the next entry). Returns whether a separating newline is due.
 */
async function repairTornTail(path: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(path, "r+");
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === "ENOENT") return false;
    throw e;
  }
  try {
    const { size } = await fh.stat();
    if (size === 0) return false;
    const tailBytes = Math.min(size, 1024 * 1024);
    const buf = Buffer.alloc(tailBytes);
    await fh.read(buf, 0, tailBytes, size - tailBytes);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl === buf.length - 1) return false; // ends with a newline: clean
    if (lastNl === -1 && size > tailBytes) return true; // one huge line: leave it, just separate
    const tailBuf = buf.subarray(lastNl + 1);
    const tail = tailBuf.toString("utf8");
    if (tail.trim() === "") return false;
    try {
      JSON.parse(tail);
      return true; // complete entry, missing only its newline
    } catch {
      // Truncate exact raw byte count, never UTF-8 re-encoded byteLength (U+FFFD inflates bytes).
      await fh.truncate(size - tailBuf.length);
      return false;
    }
  } finally {
    await fh.close();
  }
}

const fileQueues = new Map<string, Promise<void>>();

/**
 * Appends one JSON object per line, fsynced per entry, serialized within the process (even across
 * multiple sinks targeting the same path), guarded against a second writer process, and repaired
 * (torn tail truncated) on first open. The path is always supplied by the caller.
 */
export function createFileSink(path: string): SessionSink {
  const queueKey = resolve(path);
  let ready = false;
  let needsNewline = false;
  const ensureReady = async (): Promise<void> => {
    if (ready) return;
    await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
    await acquireWriterLock(path);
    needsNewline = await repairTornTail(path);
    ready = true;
  };
  return {
    append(entry) {
      const line = JSON.stringify(entry) + "\n";
      const prev = fileQueues.get(queueKey) ?? Promise.resolve();
      const task = prev.then(async () => {
        await ensureReady();
        const fh = await open(path, "a", FILE_MODE);
        try {
          if (needsNewline) {
            await fh.write("\n");
            needsNewline = false;
          }
          await fh.write(line);
          await fh.sync();
        } finally {
          await fh.close();
        }
      });
      // Keep the chain alive for later appends even when this one failed, and prune when idle.
      const next = task.catch(() => {});
      fileQueues.set(queueKey, next);
      void next.finally(() => {
        if (fileQueues.get(queueKey) === next) fileQueues.delete(queueKey);
      });
      return task;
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
