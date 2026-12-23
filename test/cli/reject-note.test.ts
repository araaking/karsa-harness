import { afterEach, describe, expect, test } from "bun:test";
import type { PermissionRequest } from "../../src/core";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createTerminalAsk } from "../../src/cli/ui/ask";
import { parseTelegramAnswer } from "../../src/cli/frontends/telegram/telegram-text";
import { createWebServer, type WebServer } from "../../src/cli/frontends/web/web";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { openPageScript, type FakeElement } from "./web-page-dom";

const options: PermissionRequest["options"] = [
  { id: "allow_once", name: "Allow once", kind: "allow_once" },
  { id: "reject_once", name: "Reject", kind: "reject_once" },
];
const req: PermissionRequest = { id: "r1", toolCallId: "c", tool: "bash", summary: "run x", options };
const note = { outcome: "selected", optionId: "reject_once", feedback: "use bun" } as const;
const plain = { outcome: "selected", optionId: "reject_once" } as const;

describe("a reject note from each front end (F1-02)", () => {
  test("terminal: `n <note>` carries the note, `n` alone does not", async () => {
    const answers = ["n use bun", "n"];
    const ask = createTerminalAsk({
      reader: { readLine: async () => answers.shift() } as never,
      out: { write: () => true },
    });
    const signal = new AbortController().signal;
    expect(await ask(req, signal)).toEqual(note);
    expect(await ask(req, signal)).toEqual(plain);
  });

  test("telegram: a reply `n <note>` carries the note, `n` alone does not", () => {
    expect(parseTelegramAnswer("n use bun", options)).toEqual(note);
    expect(parseTelegramAnswer("n", options)).toEqual(plain);
  });

  let sb: Sandbox | undefined;
  let server: WebServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
    await sb?.cleanup();
    sb = undefined;
  });

  test("web: the posted note reaches the model; the page has a field for it", async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "w1", name: "write", args: { path: "a.txt", content: "x" } }]), textReply("ok")],
    });
    server = createWebServer({ deps: h.deps, loaded: await loadCliConfig(h.deps), host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(await server.listen()).port}`;
    const headers = { "content-type": "application/json", "x-karsa-token": server.token };
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const { sessionId } = (await (await post("/api/sessions", { cwd: sb.cwd })).json()) as { sessionId: string };

    const events = await fetch(`${base}/api/sessions/${sessionId}/events?token=${server.token}`);
    const reader = events.body!.getReader();
    const prompt = post(`/api/sessions/${sessionId}/prompt`, { text: "go" });
    let text = "";
    while (!/event: permission\ndata: .*\n/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    const question = JSON.parse(/event: permission\ndata: (.*)\n/.exec(text)![1]!) as PermissionRequest;
    await post(`/api/sessions/${sessionId}/permission`, { id: question.id, optionId: "reject_once", feedback: "  use bun  " });
    await prompt;
    void reader.cancel().catch(() => {});
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("the user rejected this call: use bun");

    const html = await (await fetch(`${base}/?token=${server.token}`)).text();
    const page = openPageScript(html);
    await page.submit("hello").catch(() => {});
    page.el("newbtn");
    await (page.el("newbtn").onclick as () => Promise<void>)();
    await waitFor(() => page.sources.length > 0, "the event stream");
    page.sources.at(-1)!.emit("permission", question);
    const card = page.el("perm").children.at(-1)!;
    const all = (el: FakeElement): FakeElement[] => [el, ...el.children.flatMap(all)];
    const field = all(card).find((e) => e.tag === "input")!;
    field.value = "not like this";
    await (all(card).find((e) => e.textContent === "Reject")!.onclick as () => Promise<void>)();
    expect(page.calls.at(-1)).toMatchObject({ body: { id: question.id, optionId: "reject_once", feedback: "not like this" } });
  });
});
