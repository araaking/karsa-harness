// The one reconnect helper of the MCP connections (F1-19), without a server.

import { describe, expect, test } from "bun:test";
import { createLink, isConnectionLost, NotRepeatedError } from "../../src/shared/reconnect";

const lost = () => Object.assign(new Error("Connection closed"), { code: "CONNECTION_CLOSED" });

function connections() {
  const made: { id: number; dead: boolean; closed: boolean }[] = [];
  const make = () => {
    const c = {
      id: made.length + 1,
      dead: false,
      closed: false,
      lost: () => c.dead,
      close: async () => {
        c.closed = true;
      },
    };
    made.push(c);
    return c;
  };
  return { made, make };
}

describe("createLink", () => {
  test("only transport codes count as a lost connection, never a message", () => {
    expect(isConnectionLost(lost())).toBe(true);
    expect(isConnectionLost(new Error("connection closed"))).toBe(false);
    expect(isConnectionLost(Object.assign(new Error("connection closed"), { code: -32603 }))).toBe(false);
  });

  test("calls that lose the same connection share one restart", async () => {
    const { made, make } = connections();
    const link = createLink(make(), async () => make(), { label: "x" });
    const first = link.current;
    const call = (id: number) =>
      link.call(
        async (c) => {
          if (c === first) {
            first.dead = true;
            throw lost();
          }
          return `${id}:${c.id}`;
        },
        { retry: true },
      );
    expect(await Promise.all([call(1), call(2), call(3)])).toEqual(["1:2", "2:2", "3:2"]);
    expect(made).toHaveLength(2);
    expect(first.closed).toBe(true);
    await link.close();
    expect(made[1]!.closed).toBe(true);
  });

  test("the second restart waits, and an abort or close ends the wait", async () => {
    const { made, make } = connections();
    const link = createLink(make(), async () => make(), { label: "x", backoffMs: 60_000 });
    const die = async (c: { dead: boolean }) => {
      c.dead = true;
      throw lost();
    };
    await expect(link.call(die)).rejects.toBeInstanceOf(NotRepeatedError);
    const stop = new AbortController();
    const waiting = link.call(die, { signal: stop.signal });
    setTimeout(() => stop.abort(new Error("user stopped")), 10);
    await expect(waiting).rejects.toThrow("user stopped");
    // Closing ends the wait too, and starts nothing.
    await link.close();
    expect(made).toHaveLength(2);
    expect(made.every((c) => c.closed)).toBe(true);
    await expect(link.call(async () => 1)).rejects.toThrow("x is closed.");
  });
});
