import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { runCli } from "../../src/cli";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createWebServer, type WebServer } from "../../src/cli/frontends/web/web";
import { isLoopbackHost } from "../../src/cli/frontends/web/web-guard";
import { openPageScript, textOf } from "./web-page-dom";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
let server: WebServer;
let base = "";

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  const h = makeHarness(sb, { turns: [] });
  server = createWebServer({ deps: h.deps, loaded: await loadCliConfig(h.deps), port: 0 });
  base = `http://127.0.0.1:${(await server.listen()).port}`;
});
afterEach(async () => {
  await server.close();
  await sb.cleanup();
});

function raw(method: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${base}/api/sessions`,
      { method, headers: { "x-karsa-token": server.token, ...headers } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(method === "GET" ? undefined : "{}");
  });
}
const JSON_TYPE = { "content-type": "application/json" };

describe("F1: who may talk to the web UI", () => {
  test("loopback means exactly localhost, ::1 or a dotted 127/8 address", () => {
    for (const ok of ["localhost", "LOCALHOST", "::1", "[::1]", "127.0.0.1", "127.255.0.9"]) expect(isLoopbackHost(ok)).toBe(true);
    for (const no of ["127.attacker.example", "127.0.0.1.example", "127.0.0", "127.0.0.999", "0.0.0.0", "localhost.example"]) {
      expect(isLoopbackHost(no)).toBe(false);
    }
  });

  test("a rebinding Host and a foreign Origin are 403", async () => {
    const port = new URL(base).port;
    expect(await raw("GET", { host: `127.attacker.example:${port}` })).toBe(403);
    expect(await raw("GET", { host: `127.0.0.2:${port}` })).toBe(200);
    expect(await raw("POST", { ...JSON_TYPE, origin: "http://127.evil.example" })).toBe(403);
    expect(await raw("POST", { ...JSON_TYPE, origin: "http://127.0.0.1:1" })).toBe(403);
    expect(await raw("POST", { ...JSON_TYPE, origin: "null" })).toBe(403);
    expect(await raw("POST", { ...JSON_TYPE, origin: base.replace("http:", "ftp:") })).toBe(403);
    // A TLS proxy in front of the server forwards the browser's https origin.
    expect(await raw("POST", { ...JSON_TYPE, origin: base.replace("http:", "https:") })).toBe(200);
    expect(await raw("POST", { ...JSON_TYPE, "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await raw("POST", { ...JSON_TYPE, origin: base, "sec-fetch-site": "same-origin" })).toBe(200);
  });

  test("a state-changing request needs content-type application/json", async () => {
    expect(await raw("POST", { "content-type": "text/plain" })).toBe(415);
    expect(await raw("POST", {})).toBe(415);
    expect(await raw("POST", { "content-type": "application/json; charset=utf-8" })).toBe(200);
  });

  test("with no configured token a random one guards the API, and the headers are set", async () => {
    expect(server.token.length).toBeGreaterThanOrEqual(32);
    expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
    const page = await fetch(`${base}/?token=${server.token}`);
    const html = await page.text();
    const csp = page.headers.get("content-security-policy")!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    for (const part of ["default-src 'none'", `style-src 'nonce-${nonce}'`, "connect-src 'self'", "frame-ancestors 'none'"]) {
      expect(csp).toContain(part);
    }
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("cache-control")).toBe("no-store");
  });

  test("the page takes the token out of the address bar and sends it as a header", async () => {
    const html = await (await fetch(`${base}/?token=${server.token}`)).text();
    const page = openPageScript(html, { search: "?token=tok" });
    expect(page.replaced).toEqual(["/"]);
    await waitFor(() => page.calls.length > 0, "the session list");
    expect(page.calls[0]!.headers["x-karsa-token"]).toBe("tok");
  });

  test("a reload without the token in the address bar still works in the same tab", async () => {
    const html = await (await fetch(`${base}/`)).text();
    expect(html).not.toContain(server.token);
    const storage = new Map<string, string>();
    openPageScript(html, { search: "?token=tok", storage });
    const reloaded = openPageScript(html, { search: "", storage });
    await waitFor(() => reloaded.calls.length > 0, "the session list");
    expect(reloaded.calls[0]!.headers["x-karsa-token"]).toBe("tok");
  });
});

describe("karsa serve prints the way in", () => {
  async function serve(args: string[], env: Record<string, string | undefined>): Promise<string> {
    const h = makeHarness(sb, { env });
    const done = runCli(["serve", "--port", "0", ...args], h.deps);
    await waitFor(() => h.out.text().includes("Karsa web UI"), "the URL");
    h.interrupt();
    await done;
    return h.out.text() + h.err.text();
  }

  test("a generated token is in the printed URL once; a configured one is never printed", async () => {
    const generated = await serve([], { KARSA_WEB_TOKEN: undefined });
    expect(generated.match(/\?token=[\w-]{32}/g)).toHaveLength(1);
    const configured = await serve([], { KARSA_WEB_TOKEN: "owner-secret" });
    expect(configured).not.toContain("owner-secret");
    expect(configured).not.toContain("token=");
  });
});

describe("F3 / F15: the page", () => {
  async function connected(prompt?: () => unknown) {
    const html = await (await fetch(`${base}/?token=${server.token}`)).text();
    const page = openPageScript(html, prompt ? { prompt } : {});
    page.el("mode").value = "";
    await page.el("newbtn").onclick!();
    return { page, source: page.sources[0]!, perm: page.el("perm") };
  }

  test("several permissions and questions are listed; detail is shown; answering removes one", async () => {
    const { page, source, perm } = await connected();
    const options = [{ id: "allow_once", name: "Allow once" }];
    source.emit("permission", { id: "p1", summary: "run a", detail: "echo one\n<b>two</b>", options });
    source.emit("permission", { id: "p2", summary: "run b", options });
    source.emit("ask_user", { id: "q1", question: "Which one?", options: [{ id: "x", label: "Ex" }] });
    source.emit("permission", { id: "p2", summary: "run b", options }); // re-sent on reconnect
    expect(perm.children).toHaveLength(3);
    const first = perm.children.find((c) => textOf(c).includes("run a"))!;
    expect(first.children.find((c) => c.tag === "pre")!.textContent).toBe("echo one\n<b>two</b>");

    const ask = perm.children.find((c) => textOf(c).includes("Which one?"))!;
    expect(ask.children.filter((c) => c.tag === "input")).toHaveLength(1); // free text allowed by default
    await ask.children.find((c) => c.textContent === "Ex")!.onclick!();
    expect(page.calls.at(-1)).toMatchObject({ path: "/api/sessions/live-id-123/ask_user", body: { id: "q1", optionId: "x" } });
    await waitFor(() => perm.children.length === 2, "the question card gone");

    source.emit("resolved", { id: "p1" });
    source.emit("resolved", { id: "p2" });
    expect(perm.children).toHaveLength(0);
    expect(perm.style.display).toBe("none");
  });

  test("a free-text answer is posted", async () => {
    const { page, source, perm } = await connected();
    source.emit("ask_user", { id: "q2", question: "Name?" });
    const input = perm.children[0]!.children.find((c) => c.tag === "input")!;
    input.value = "karsa";
    await input.onkeydown!({ key: "Enter" });
    expect(page.calls.at(-1)).toMatchObject({ body: { id: "q2", text: "karsa" } });
  });

  test("a command shows its output, a steer shows queued, never 'stopped: undefined'", async () => {
    const replies: unknown[] = [{ handled: true, output: "Plan mode enabled" }, { mode: "steer" }];
    const { page } = await connected(() => replies.shift());
    await page.submit("/plan on");
    await page.submit("and also this");
    expect(page.log()).toContain("Plan mode enabled");
    expect(page.log()).toContain("queued");
    expect(page.log()).not.toContain("undefined");
  });
});
