import { describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import type { StreamEvent } from "../../src/core";
import type { SseHub } from "../../src/cli/frontends/web/web-hub";
import { DELTA_PACE_MS, paced } from "../../src/cli/frontends/web/web-pacing";

const text = (t: string): StreamEvent => ({ type: "text_delta", text: t });
const thinking = (t: string): StreamEvent => ({ type: "thinking_delta", text: t });

function setup() {
  const out: string[] = [];
  let size = 1;
  let armed: (() => void) | undefined;
  const hub: SseHub = {
    get size() {
      return size;
    },
    get recording() {
      return size > 0;
    },
    canResume: () => false,
    add: () => (out.push("add"), () => {}),
    send: (event) => void out.push(event),
    sendDelta: (d) => void out.push("text" in d ? `${d.type === "text_delta" ? "" : "?"}${d.text}` : d.type),
    ping: () => void out.push("ping"),
    closeAll: () => void out.push("close"),
  };
  const web = paced(hub, {
    after(ms, fn) {
      expect(ms).toBe(DELTA_PACE_MS);
      expect(armed).toBeUndefined(); // never two timers
      armed = fn;
      return () => void (armed = undefined);
    },
    every: () => () => {},
  });
  return {
    out,
    web,
    setSize: (n: number) => (size = n),
    armed: () => armed !== undefined,
    tick() {
      const fn = armed!;
      armed = undefined;
      fn();
    },
  };
}

describe("paced deltas", () => {
  test("the first piece goes at once, the rest of the window as one", () => {
    const t = setup();
    for (const c of "abcdef") t.web.sendDelta(text(c));
    expect(t.out).toEqual(["a"]);
    t.tick();
    expect(t.out).toEqual(["a", "bcdef"]);
    t.tick(); // nothing came: the pace ends, and the next piece is a first one again
    expect(t.armed()).toBe(false);
    t.web.sendDelta(text("g"));
    expect(t.out).toEqual(["a", "bcdef", "g"]);
  });

  test("a thousand pieces in ten windows make about ten events, with all the text", () => {
    const t = setup();
    let sent = "";
    for (let i = 0; i < 1000; i++) {
      t.web.sendDelta(text(`${i},`));
      sent += `${i},`;
      if (i % 100 === 99) t.tick();
    }
    t.web.send("agent", {});
    expect(t.out.length).toBeLessThanOrEqual(13);
    expect(t.out.slice(0, -1).join("")).toBe(sent);
  });

  test("order is kept: another event, another kind of delta, a new subscriber and the end send what is held first", () => {
    const t = setup();
    t.web.sendDelta(text("a"));
    t.web.sendDelta(text("b"));
    t.web.send("permission", {});
    t.web.sendDelta(text("c"));
    t.web.sendDelta(thinking("d"));
    t.web.sendDelta({ type: "thinking_end" } as StreamEvent);
    t.web.sendDelta(text("e"));
    t.web.add({} as ServerResponse, []);
    t.web.sendDelta(text("f"));
    t.web.closeAll();
    expect(t.out).toEqual(["a", "b", "permission", "c", "?d", "thinking_end", "e", "add", "f", "close"]);
    expect(t.armed()).toBe(false);
  });

  test("nothing is held for nobody", () => {
    const t = setup();
    t.setSize(0);
    t.web.sendDelta(text("counted"));
    expect(t.out).toEqual(["counted"]); // the hub numbers it, and keeps nothing
    expect(t.armed()).toBe(false);
    t.setSize(1);
    t.web.sendDelta(text("a"));
    expect(t.out).toEqual(["counted", "a"]);
  });
});
