// `karsa serve --full-diffs`, which the desktop app passes: a permission question carries the whole
// change, so it can be read before it is allowed. Without the flag the limits stay as they were.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { serveCommand } from "../../src/cli/frontends/web/web";
import { toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

let sb: Sandbox;
let web: Web | undefined;

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await web?.server.close();
  web = undefined;
  await sb.cleanup();
});

const LINES = 5500;
/** Line `LINES / 2` is in the middle, where a cut diff leaves lines out. */
const MIDDLE = `line ${LINES / 2} of ${LINES}`;
const LONG = `long-${"x".repeat(9000)}-end`;
const content = [...Array.from({ length: LINES }, (_, i) => `line ${i + 1} of ${LINES}`), LONG].join("\n");
const writes = (text: string): Turn => toolCallTurn([{ id: "w1", name: "write", args: { path: "big.txt", content: text } }]);

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${web!.base}${path}`, {
    method,
    headers: webHeaders(web!.server.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return res.json();
}

/** The whole `permission` frame of a session's stream, once it has arrived. */
async function question(stream: Response): Promise<any> {
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const frame = /event: permission\ndata: (.*)\n\n/.exec(text);
    if (frame) {
      void reader.cancel().catch(() => {});
      return JSON.parse(frame[1]!);
    }
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  throw new Error("no question arrived");
}

/**
 * The question the turn asks. A reader that fell behind is dropped by the server, and gets the open
 * question again when it subscribes anew, as the app does.
 */
async function askedQuestion(text: string, options: StartWebOptions = {}): Promise<any> {
  web = await startWeb(sb, [writes(text)], options);
  const { sessionId } = await call("POST", "/api/sessions", { cwd: sb.cwd });
  const subscribe = () => fetch(`${web!.base}/api/sessions/${sessionId}/events`, { headers: webHeaders(web!.server.token) });
  const stream = await subscribe();
  await call("POST", `/api/sessions/${sessionId}/prompt`, { text: "go", wait: false });
  try {
    return await question(stream);
  } catch {
    return await question(await subscribe());
  }
}

const asked = async (text: string, options: StartWebOptions = {}): Promise<string> => (await askedQuestion(text, options)).detail;

describe("the diff of a permission question", () => {
  test("is cut at 200 lines and 2,000 characters a line without the flag", async () => {
    const detail = await asked(content);
    expect(detail.split("\n").length).toBeLessThan(220);
    expect(detail).not.toContain(MIDDLE);
    expect(detail).toContain("diff cut to fit");
    expect(detail).toContain("characters not shown");
  });

  test("is whole with fullDiffs: every line, and long lines uncut", async () => {
    const detail = await asked(content, { fullDiffs: true });
    expect(detail).toContain(`+${MIDDLE}\n`);
    expect(detail).toContain(`+line ${LINES} of ${LINES}\n`);
    expect(detail).toContain(`+${LONG}`);
    expect(detail).not.toContain("diff cut to fit");
    expect(detail).not.toContain("characters not shown");
  });

  test("says nothing of a cut when it is all there", async () => {
    expect((await askedQuestion(content, { fullDiffs: true })).detailCut).toBeUndefined();
  });

  test("a configured smaller diff_preview_lines does not cut what the app shows", async () => {
    await writeTestConfig(sb, { extra: "[permissions]\ndiff_preview_lines = 20\n" });
    const detail = await asked(content, { fullDiffs: true });
    expect(detail).toContain(`+${MIDDLE}\n`);
  });

  test("diff_preview = false still shows no diff", async () => {
    await writeTestConfig(sb, { extra: "[permissions]\ndiff_preview = false\n" });
    const detail = await asked(content, { fullDiffs: true });
    expect(detail ?? "").not.toContain(MIDDLE);
  });

  test("a change too big to send at once is cut, and says so at both ends", async () => {
    const huge = Array.from({ length: 6000 }, (_, i) => `${i} ${"y".repeat(400)}`).join("\n");
    const { detail, detailCut } = await askedQuestion(huge, { fullDiffs: true });
    expect(detailCut).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(1_200_300);
    expect(detail).toMatch(/^… [0-9]+ more characters not shown at the end: the change is too large to send\n/);
    expect(detail).toMatch(/\n… [0-9]+ more characters not shown: the change is too large to send$/);
  });
});

describe("karsa serve --full-diffs", () => {
  test("is a flag of serve", async () => {
    const h = makeHarness(sb, { turns: [writes(content)] });
    let done: Promise<number> | undefined;
    let url = "";
    const out = h.deps.stdout;
    h.deps.stdout = { write: (chunk: string) => ((url ||= /http:\/\/\S+/.exec(chunk)?.[0] ?? ""), out.write(chunk)) };
    done = serveCommand(["--port", "0", "--token", "t-full", "--full-diffs"], h.deps);
    try {
      await waitFor(() => url !== "", "the address");
      const base = url.replace(/\/\?.*$|\/$/, "");
      const post = async (path: string, body: unknown) =>
        (await fetch(`${base}${path}`, { method: "POST", headers: webHeaders("t-full"), body: JSON.stringify(body) })).json() as Promise<any>;
      const { sessionId } = await post("/api/sessions", { cwd: sb.cwd });
      const stream = await fetch(`${base}/api/sessions/${sessionId}/events`, { headers: webHeaders("t-full") });
      await post(`/api/sessions/${sessionId}/prompt`, { text: "go", wait: false });
      expect((await question(stream)).detail).toContain(`+${MIDDLE}\n`);
    } finally {
      h.interrupt();
      await done;
    }
  });
});
