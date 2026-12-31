// MCP servers that several sessions of one process use together (`shared = true` in the config). One is
// kept for a while after its last session, so that the next one need not start it again.

export const POOL_IDLE_MS = 60_000;

export interface Poolable {
  close(): Promise<void>;
  /** It is gone for good, so a new session needs another one. */
  spent(): boolean;
}

export interface Lease<C> {
  connection: C;
  /** The session is done with it. More than one call is one. */
  release(): Promise<void>;
}

export interface McpPool<C extends Poolable = Poolable> {
  /** The connection of `key`: the one in use, or what `open` starts. A start that fails, fails for all who wait. */
  acquire(key: string, open: () => Promise<C>): Promise<Lease<C>>;
  /** Closes everything, in use or not. */
  closeAll(): Promise<void>;
  /** Hears of problems of a connection itself, which belong to no single session. */
  onWarning(message: string): void;
}

interface Entry<C> {
  opening: Promise<C>;
  /** Set once it is open. */
  connection?: C;
  users: number;
  stopIdle?: (() => void) | undefined;
}

export function createMcpPool<C extends Poolable>(options: {
  /** Runs a function once after a time; returns its cancel function. */
  after(ms: number, fn: () => void): () => void;
  onWarning(message: string): void;
  idleMs?: number;
}): McpPool<C> {
  const entries = new Map<string, Entry<C>>();
  /** Every entry that is not closed yet, also one a newer entry has taken the place of. */
  const open = new Set<Entry<C>>();
  let closed = false;

  async function close(key: string, entry: Entry<C>): Promise<void> {
    entry.stopIdle?.();
    if (entries.get(key) === entry) entries.delete(key);
    if (!open.delete(entry)) return;
    await entry.opening.then((c) => c.close()).catch(() => {});
  }

  return {
    onWarning: options.onWarning,
    async acquire(key, start) {
      if (closed) throw new Error("the MCP servers are being stopped");
      let entry = entries.get(key);
      if (entry?.connection?.spent()) {
        entries.delete(key); // those who still use it keep it, and the last of them closes it
        entry = undefined;
      }
      if (entry === undefined) {
        const created: Entry<C> = { opening: start(), users: 0 };
        created.opening.then(
          (c) => (created.connection = c),
          () => {
            open.delete(created);
            if (entries.get(key) === created) entries.delete(key);
          },
        );
        entries.set(key, created);
        open.add(created);
        entry = created;
      }
      const mine = entry;
      mine.users++;
      mine.stopIdle?.();
      mine.stopIdle = undefined;
      let done = false;
      const release = async (): Promise<void> => {
        if (done) return;
        done = true;
        if (--mine.users > 0 || !open.has(mine)) return;
        if (closed || entries.get(key) !== mine) return close(key, mine);
        mine.stopIdle = options.after(options.idleMs ?? POOL_IDLE_MS, () => void close(key, mine));
      };
      try {
        return { connection: await mine.opening, release };
      } catch (e) {
        done = true;
        mine.users--;
        throw e;
      }
    },
    async closeAll() {
      closed = true;
      await Promise.all([...open].map((entry) => close("", entry)));
      entries.clear();
    },
  };
}
