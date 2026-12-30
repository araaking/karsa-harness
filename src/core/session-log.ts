import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { close, fsync, open as openFd, write } from "node:fs";
import { link, mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { Content, Message, Usage } from "../llm/types";
import { errnoCode } from "../shared/errors";
import { isPidAlive } from "../shared/process-tree";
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
  /** Set when an external engine does the session's work; the log then mirrors its conversation. */
  engine?: SessionEngineRef;
}

export interface SessionEngineRef {
  kind: "claude-cli" | "acp";
  /** The program that is the engine. */
  agent: string;
  /** The engine's own id of the conversation (superseded by the latest `engine/rebind`). */
  externalId: string;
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
    /** Session context attached again in front of the summary (replay repeats it). Absent in older logs. */
    context?: string[];
    usage?: Usage;
    cost?: number;
  };
  /**
   * The provider rejected an image: every image block in the history up to here was replaced by
   * `IMAGE_REMOVED_TEXT` (replay applies the same replacement), so the session does not keep failing.
   */
  "history/strip-images": { reason: string; removed: number };
  /**
   * What a model call spent when it left no message in the history: it failed, was cancelled or came
   * back empty. `estimated` means the provider did not report (all of) it, so it was counted in chars/4.
   */
  "usage/record": { reason: "failed" | "cancelled" | "empty"; usage: Usage; cost?: number; estimated?: boolean };
  /** Records a workspace checkpoint ref linked to the log sequence number (F2-03 `/rewind`). */
  "checkpoint/taken": { ref: string; atSeq: number };
  /** The external engine continues in another conversation of its own (the old one was lost). */
  "engine/rebind": { externalId: string; reason: string };
  /**
   * The user switched model (`/model`, ACP set_model): what a resumed session goes back to, on the
   * configured provider it names. Older logs have none.
   */
  "model/switch": { model: string; provider?: { id: string; name: string } };
  /** How a turn of the external engine ended. `costEstimateUsd` is this turn's share of its running total. */
  "engine/result": { subtype: string; isError: boolean; numTurns?: number; durationMs?: number; costEstimateUsd?: number };
  /** Append-only conversation rewind marker (F2-03 `/rewind`). */
  "conversation/rewind": { toSeq: number };
  /** `/rewind redo`: what the last rewind (to `toSeq`) dropped is back. */
  "conversation/redo": { toSeq: number };
}

/** Outcome of one background review run. */
export interface ReviewRunData {
  kind: "memory" | "skill" | "combined" | "curate" | "flush";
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
  /**
   * Takes the writer lock and opens the log now, so a second writer is refused before the first
   * prompt instead of losing every entry of it.
   */
  ensureWritable?(): Promise<void>;
  /** Waits for pending appends, then releases what the sink holds (file handle, writer lock). Idempotent. */
  close?(): Promise<void>;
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

/**
 * A session log holds prompts, tool output and file contents: only the owner reads it. Modes apply
 * to what is CREATED (POSIX; Node ignores them on Windows); an existing log keeps its mode.
 */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const PS_TIMEOUT_MS = 2_000;

// A bare descriptor, not a `FileHandle`: a sink that is dropped without `close()` must not turn
// into an error when the garbage collector finds it.
const openLog = promisify(openFd);
const writeLog = promisify(write);
const syncLog = promisify(fsync);
const closeLog = promisify(close);

/** The whole text: one `write` call may take only part of it. */
async function writeAll(fd: number, text: string): Promise<void> {
  const data = Buffer.from(text, "utf8");
  for (let done = 0; done < data.length; ) done += (await writeLog(fd, data, done, data.length - done, null)).bytesWritten;
}

/** Entries after which the log is flushed to disk; the rest are written and reach disk with the next one. */
const SYNC_AFTER: ReadonlySet<SessionEntry["type"]> = new Set(["user/message", "turn/end", "compaction/run"]);

export class SessionLockedError extends Error {
  constructor(
    path: string,
    readonly pid: number,
  ) {
    super(
      `the session log ${path} is already open by process ${pid}; refusing a second writer. ` +
        `Close that Karsa, or delete ${path}.lock if it is not running.`,
    );
    this.name = "SessionLockedError";
  }
}

/**
 * When process `pid` started, as an opaque word: it tells the owner of a lock from a later process
 * that got the same pid. `undefined` where the system cannot say (then the pid alone decides).
 */
export async function processStartToken(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    try {
      // `pid (comm) state …`: comm may hold spaces, so count from the last `)`; field 22 is the start time.
      const text = await readFile(`/proc/${pid}/stat`, "utf8");
      const ticks = text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
      const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "");
      return ticks ? `${boot.slice(0, 8)}:${ticks}` : undefined;
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") return undefined;
  return new Promise((done) => {
    execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { timeout: PS_TIMEOUT_MS, env: { LC_ALL: "C", TZ: "UTC" } }, (err, out) => {
      done(err || out.trim() === "" ? undefined : out.trim().replace(/\s+/g, "_"));
    });
  });
}

let ownToken: Promise<string | undefined> | undefined;
let lockTmpCounter = 0;
const STALE_CLAIM_MS = 5_000;

/** `<pid> <start>\n`; older versions wrote the pid alone, and still read the first number. */
function parseLock(raw: string): { pid: number; start?: string } | undefined {
  const [first = "", start] = raw.trim().split(/\s+/);
  const pid = Number.parseInt(first, 10);
  return pid > 0 ? { pid, ...(start ? { start } : {}) } : undefined;
}

/**
 * Single-writer guard: `<path>.lock` names the owner. Uses temp-file + hardlink so the owner is
 * present atomically from creation (with an `open("wx")` fallback if hardlinks are unsupported).
 * A live other-process owner refuses; a dead one (or our own lock) is broken and replaced.
 * Returns the text written, which is what identifies the lock as ours.
 */
async function acquireWriterLock(path: string): Promise<string> {
  const lockPath = `${path}.lock`;
  ownToken ??= processStartToken(process.pid);
  const token = await ownToken;
  const content = `${process.pid}${token ? ` ${token}` : ""}\n`;
  const giveUp = Date.now() + 2 * STALE_CLAIM_MS;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmpPath = `${lockPath}.${process.pid}.${++lockTmpCounter}.tmp`;
    let linked = false;
    try {
      await writeFile(tmpPath, content, { encoding: "utf8", mode: FILE_MODE });
      try {
        await link(tmpPath, lockPath);
        linked = true;
      } catch (e) {
        const code = errnoCode(e);
        if (code === "EEXIST") {
          // Handle below as existing lock.
        } else if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "EACCES") {
          const fh = await open(lockPath, "wx", FILE_MODE);
          try {
            await fh.writeFile(content, "utf8");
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
    if (linked) return content;

    let raw = "";
    try {
      raw = await readFile(lockPath, "utf8");
    } catch {
      continue; // lock vanished between link and read; retry
    }
    let owner = parseLock(raw);
    if (!owner) {
      // If another process just created the lock via fallback open("wx") before writing its pid,
      // wait briefly before assuming it is corrupt/abandoned.
      const st = await stat(lockPath).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs < 1000) {
        await new Promise<void>((r) => setTimeout(r, 30));
        owner = parseLock(await readFile(lockPath, "utf8").catch(() => ""));
      }
    }
    if (owner && owner.pid !== process.pid && isPidAlive(owner.pid)) {
      // A different start time means the pid was recycled: that process never held this lock.
      const now = owner.start ? await processStartToken(owner.pid) : undefined;
      if (now === undefined || now === owner.start) throw new SessionLockedError(path, owner.pid);
    }
    if (!(await breakLock(lockPath, raw))) {
      attempt--; // someone else is taking it over: look again at what they leave
      if (Date.now() > giveUp) break;
      await new Promise<void>((r) => setTimeout(r, 20));
    }
  }
  throw new Error(`could not take the writer lock for ${path}`);
}

/**
 * Removes a lock without an owner, if it still says `raw`. Two processes may have seen the same dead
 * owner: without a claim the slower one would remove the lock the faster one has just made. False when
 * another process holds the claim.
 */
async function breakLock(lockPath: string, raw: string): Promise<boolean> {
  const claim = `${lockPath}.take.${createHash("sha1").update(raw).digest("hex").slice(0, 12)}`;
  try {
    await writeFile(claim, `${process.pid}\n`, { flag: "wx", mode: FILE_MODE });
  } catch (e) {
    if (errnoCode(e) !== "EEXIST") throw e;
    // Taking over takes milliseconds: an old claim was left by a process that died doing it.
    const age = await stat(claim).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > STALE_CLAIM_MS) await unlink(claim).catch(() => {});
    return false;
  }
  try {
    if ((await readFile(lockPath, "utf8").catch(() => undefined)) === raw) await unlink(lockPath).catch(() => {});
    return true;
  } finally {
    await unlink(claim).catch(() => {});
  }
}

/**
 * Repairs a torn tail left by a crash mid-write: a last line that does not parse as JSON is
 * truncated away; a complete last line that merely lacks its newline is kept (the caller writes
 * the newline before the next entry). Returns whether a separating newline is due. Runs under the lock.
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

const fileQueues = new Map<string, Promise<unknown>>();
/** How many open sinks of this process share each path's lock. */
const lockHolders = new Map<string, number>();

/** Runs `task` after everything already queued for `key`, whether or not that succeeded. */
function queued<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (fileQueues.get(key) ?? Promise.resolve()).then(task);
  const next = run.catch(() => {});
  fileQueues.set(key, next);
  void next.finally(() => {
    if (fileQueues.get(key) === next) fileQueues.delete(key);
  });
  return run;
}

export type FileSink = Required<SessionSink>;

/**
 * Appends one JSON object per line through one open handle, flushed to disk at the entries in
 * `SYNC_AFTER` and on close, serialized within the process (even across multiple sinks targeting the
 * same path), guarded against a second writer process, and repaired (torn tail truncated) on first
 * open. `close()` releases the handle and the lock. The path is always supplied by the caller.
 */
/**
 * Durability mode for `createFileSink`:
 * - `"turn"` (default): fsync after `user/message`, `turn/end`, `compaction/run` and on close.
 * - `"entry"`: fsync after every single appended entry.
 * - `"close"`: fsync only on close.
 */
export type LogDurability = "turn" | "entry" | "close";

export function createFileSink(path: string, opts: { durability?: LogDurability } = {}): FileSink {
  const durability = opts.durability ?? "turn";
  const key = resolve(path);
  let handle: number | undefined;
  let lock = "";
  let needsNewline = false;
  let closing: Promise<void> | undefined;

  const release = async (): Promise<void> => {
    const left = (lockHolders.get(key) ?? 1) - 1;
    if (left > 0) {
      lockHolders.set(key, left);
      return;
    }
    lockHolders.delete(key);
    // Only our own lock: after a stale-lock takeover the file may name somebody else.
    if ((await readFile(`${path}.lock`, "utf8").catch(() => "")) === lock) await unlink(`${path}.lock`).catch(() => {});
  };

  const ready = async (): Promise<number> => {
    if (handle !== undefined) return handle;
    await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
    lock = await acquireWriterLock(path);
    lockHolders.set(key, (lockHolders.get(key) ?? 0) + 1);
    try {
      needsNewline = await repairTornTail(path);
      handle = await openLog(path, "a", FILE_MODE);
    } catch (e) {
      await release();
      throw e;
    }
    return handle;
  };

  const refuseClosed = (): Promise<never> => Promise.reject(new Error(`the session log ${path} is closed`));

  return {
    append(entry) {
      if (closing) return refuseClosed();
      const line = JSON.stringify(entry) + "\n";
      return queued(key, async () => {
        const fd = await ready();
        if (needsNewline) {
          await writeAll(fd, "\n");
          needsNewline = false;
        }
        await writeAll(fd, line);
        if (durability === "entry" || (durability === "turn" && SYNC_AFTER.has(entry.type))) await syncLog(fd);
      });
    },
    ensureWritable() {
      if (closing) return refuseClosed();
      return queued(key, async () => {
        await ready();
      });
    },
    close() {
      closing ??= queued(key, async () => {
        const fd = handle;
        if (fd === undefined) return;
        handle = undefined;
        try {
          await syncLog(fd);
        } finally {
          await closeLog(fd).catch(() => {});
          await release();
        }
      });
      return closing;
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
  private lockReported = false;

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

  /** True once the header is in the log (or about to be). */
  get hasHeader(): boolean {
    return this.headerWritten;
  }

  /** Highest `seq` assigned so far. */
  get lastSeq(): number {
    return this.seq;
  }

  async append<K extends EntryType>(type: K, data: EntryDataMap[K]): Promise<void> {
    const entry = { type, seq: ++this.seq, time: this.opts.now(), data } as SessionEntry;
    await this.write(entry);
  }

  /** Waits for pending writes and releases the sink. A failure is reported like a failed write. */
  async close(): Promise<void> {
    try {
      await this.opts.sink?.close?.();
    } catch (err) {
      this.opts.onError(err);
    }
  }

  private async write(entry: SessionEntry): Promise<void> {
    if (!this.opts.sink) return;
    try {
      await this.opts.sink.append(entry);
    } catch (err) {
      // A locked log fails on every entry; saying so once is enough.
      if (err instanceof SessionLockedError) {
        if (this.lockReported) return;
        this.lockReported = true;
      }
      this.opts.onError(err);
    }
  }
}
