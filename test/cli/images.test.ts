import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "../../src/cli";
import { parseImageLine } from "../../src/cli/frontends/chat/chat";
import { readClipboardImageAsync, runClipboardHelper } from "../../src/cli/ui/clipboard";
import { createReadTool } from "../../src/tools/read";
import { replaySession, type SessionEntry } from "../../src/core";
import { makeAgent } from "../support/agent-helpers";
import { textReply } from "../support/fake-llm";
import { configToml, makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

describe("adapter wire forms for images", () => {
  test("openai-compat sends a data URL part; text-only users keep the string form", async () => {
    const { toWireMessages } = await import("../../src/llm/openai-compat");
    const withImage = toWireMessages("sys", [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", data: "QUJD", mediaType: "image/png" },
        ],
      },
    ]);
    expect(withImage[1]!.content).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
    ]);
    const textOnly = toWireMessages("sys", [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
    expect(textOnly[1]!.content).toBe("hi");
  });

  test("anthropic sends a base64 image source block", async () => {
    const { toWireMessages } = await import("../../src/llm/anthropic");
    const wire = toWireMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", data: "QUJD", mediaType: "image/png" },
        ],
      },
    ]);
    expect(wire[0]!.content).toEqual([
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ]);
  });
});

describe("Agent.promptContent", () => {
  test("the image reaches the model request and replay reproduces it from the log", async () => {
    const h = makeAgent([textReply("a chart")]);
    await h.agent.promptContent([
      { type: "image", data: "QUJD", mediaType: "image/png" },
      { type: "text", text: "describe please" },
    ]);
    const sent = h.llm.requests[0]!.messages[0]!;
    expect(sent.content).toContainEqual({ type: "image", data: "QUJD", mediaType: "image/png" });
    const text = h.sink.entries.map((e: SessionEntry) => JSON.stringify(e)).join("\n") + "\n";
    const parsed = replaySession(text);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
  });
});

describe("parseImageLine", () => {
  test("image: prefix with and without caption, quoted paths, bare paths", () => {
    expect(parseImageLine("image:shot.png")).toEqual({ path: "shot.png" });
    expect(parseImageLine('image:"my shot.png" what changed?')).toEqual({ path: "my shot.png", caption: "what changed?" });
    expect(parseImageLine("C:\\pics\\a.jpg")).toEqual({ path: "C:\\pics\\a.jpg" });
    expect(parseImageLine("just a png.")).toBeUndefined();
    expect(parseImageLine("image:notes.txt")).toBeUndefined();
    expect(parseImageLine("hello there")).toBeUndefined();
  });

  test("pasted/dragged paths with captions, quotes, escaped spaces, and file:// URLs", () => {
    expect(parseImageLine("/var/folders/tmp/shot.png ini apa?")).toEqual({
      path: "/var/folders/tmp/shot.png",
      caption: "ini apa?",
    });
    expect(parseImageLine("'/Users/a/Screen Shot.png' cek ini")).toEqual({
      path: "/Users/a/Screen Shot.png",
      caption: "cek ini",
    });
    expect(parseImageLine("/Users/a/Screen\\ Shot.png lihat")).toEqual({
      path: "/Users/a/Screen Shot.png",
      caption: "lihat",
    });
    expect(parseImageLine(`${pathToFileURL("/tmp/demo.webp").href} caption`)).toEqual({
      path: resolve("/tmp/demo.webp"),
      caption: "caption",
    });
    expect(parseImageLine("shot.png is broken")).toBeUndefined();
  });
});

describe("read tool views images and clipboard helper", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  test("read returns an image content block for valid png/jpeg and refuses oversized/non-image binary", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const path = join(sb.cwd, "ui.png");
    await Bun.write(path, png);
    const tool = createReadTool({ cwd: sb.cwd, maxImageBytes: 1024 });
    const res = await tool.execute("r1", { path: "ui.png" }, new AbortController().signal);
    expect(res.isError).toBeUndefined();
    expect(res.content).toContainEqual({ type: "image", data: png.toString("base64"), mediaType: "image/png" });

    const tinyTool = createReadTool({ cwd: sb.cwd, maxImageBytes: 4 });
    const tooBig = await tinyTool.execute("r2", { path: "ui.png" }, new AbortController().signal);
    expect(tooBig.isError).toBe(true);

    await Bun.write(join(sb.cwd, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const bin = await tool.execute("r3", { path: "blob.bin" }, new AbortController().signal);
    expect(bin.isError).toBe(true);
  });

  test("pasted existing absolute path with caption attaches the image in chat", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const abs = join(sb.root, "pasted.png");
    await Bun.write(abs, png);
    const h = makeHarness(sb, {
      turns: [textReply("saw pasted")],
      stdin: scriptedStdin([`${abs} apa ini?`, "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const sent = h.llm.requests[0]!.messages[0]!;
    expect(sent.content).toContainEqual({ type: "image", data: png.toString("base64"), mediaType: "image/png" });
    expect(sent.content).toContainEqual({ type: "text", text: "apa ini?" });
  });

  test("readClipboardImageAsync extracts PNG bytes on linux and reports cleanly when empty", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const outDir = join(sb.root, "clip");
    const ok = await readClipboardImageAsync(outDir, {
      platform: "linux",
      now: () => 12345,
      exec: async () => ({ status: 0, stdout: png, stderr: "" }),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.mediaType).toBe("image/png");

    const empty = await readClipboardImageAsync(outDir, {
      platform: "linux",
      now: () => 12346,
      exec: async () => ({ status: 1, stdout: Buffer.alloc(0), stderr: "" }),
    });
    expect(empty.ok).toBe(false);
  });

  test("readClipboardImageAsync gives the same result without blocking and never rejects", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const outDir = join(sb.root, "clip-async");
    const ok = await readClipboardImageAsync(outDir, { platform: "linux", exec: async () => ({ status: 0, stdout: png, stderr: "" }) });
    expect(ok.ok).toBe(true);

    const throwing = await readClipboardImageAsync(outDir, {
      platform: "linux",
      exec: async () => {
        throw new Error("boom");
      },
    });
    expect(throwing).toEqual({ ok: false, error: "Could not read the clipboard: boom" });

    await Bun.write(join(sb.root, "a-file"), "x");
    const unwritable = join(sb.root, "a-file", "sub");
    const result = await readClipboardImageAsync(unwritable, { platform: "linux" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Could not read the clipboard");
  });

  test("a clipboard helper that is missing or hangs is a failure, not a hang", async () => {
    expect((await runClipboardHelper("karsa-no-such-helper", [])).status).toBe(1);
    const hung = await runClipboardHelper(process.execPath, ["-e", "setInterval(() => {}, 1000)"], 200);
    expect(hung.status).toBe(1);
    expect(hung.stderr).toBe("timed out");
  });
});

describe("chat image input", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  test("image:<path> sends the file as an image part with the caption", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await Bun.write(join(sb.cwd, "shot.png"), png);
    const h = makeHarness(sb, {
      turns: [textReply("a tiny png")],
      stdin: scriptedStdin(["image:shot.png what is this?", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("a tiny png");
    const sent = h.llm.requests[0]!.messages[0]!;
    expect(sent.content).toContainEqual({ type: "image", data: png.toString("base64"), mediaType: "image/png" });
    expect(sent.content).toContainEqual({ type: "text", text: "what is this?" });
  });

  test("a missing image file is reported and the chat continues", async () => {
    const h = makeHarness(sb, { turns: [textReply("ok")], stdin: scriptedStdin(["image:nope.png", "hi", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Could not send the image nope.png");
    expect(h.llm.calls).toBe(1);
  });
});

describe("chat image validation (BUG-32)", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];

  test("a 6 MB png is refused for the anthropic provider before the agent is called", async () => {
    await Bun.write(join(sb.home, "config.toml"), configToml().replace('provider = "openai-compat"', 'provider = "anthropic"'));
    await Bun.write(join(sb.cwd, "big.png"), Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(6 * 1024 * 1024)]));
    const h = makeHarness(sb, { turns: [textReply("never")], stdin: scriptedStdin(["image:big.png", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Could not send the image big.png");
    expect(h.out.text()).toMatch(/limited to 5 MB|limit is 5\.0 MB/);
    expect(h.llm.calls).toBe(0);
  });

  test("the same 6 MB png is fine for a non-anthropic provider", async () => {
    await writeTestConfig(sb);
    await Bun.write(join(sb.cwd, "big.png"), Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(6 * 1024 * 1024)]));
    const h = makeHarness(sb, { turns: [textReply("seen")], stdin: scriptedStdin(["image:big.png", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(1);
  });

  test("a .png that is really a JPEG is sent with the right media type", async () => {
    await writeTestConfig(sb);
    const jpeg = Buffer.from(JPEG_HEAD);
    await Bun.write(join(sb.cwd, "photo.png"), jpeg);
    const h = makeHarness(sb, { turns: [textReply("ok")], stdin: scriptedStdin(["image:photo.png", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const sent = h.llm.requests[0]!.messages[0]!;
    expect(sent.content).toContainEqual({ type: "image", data: jpeg.toString("base64"), mediaType: "image/jpeg" });
  });

  test("a .png that is not an image (HTML, HEIC, SVG) is refused and nothing enters the history", async () => {
    await writeTestConfig(sb);
    await Bun.write(join(sb.cwd, "fake.png"), "<html><body>login page</body></html>");
    const h = makeHarness(sb, { turns: [textReply("ok")], stdin: scriptedStdin(["image:fake.png", "hello", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Could not send the image fake.png");
    expect(h.llm.calls).toBe(1); // only "hello" reached the model
    expect(JSON.stringify(h.llm.requests[0]!.messages)).not.toContain("image");
  });
});

describe("image size limit for the configured provider chain", () => {
  test("anthropic as primary or as any fallback means 5 MB; otherwise 20 MB", async () => {
    const { imageByteLimitForConfig } = await import("../../src/cli/session/llm");
    const llm = (provider: string, fallbacks: { provider: string }[] = []) =>
      ({ llm: { provider, model: "m", apiKeyEnv: "K", fallbacks } }) as unknown as Parameters<typeof imageByteLimitForConfig>[0];
    expect(imageByteLimitForConfig(llm("anthropic"))).toBe(5 * 1024 * 1024);
    expect(imageByteLimitForConfig(llm("openai-compat"))).toBe(20 * 1024 * 1024);
    expect(imageByteLimitForConfig(llm("openai-compat", [{ provider: "anthropic" }]))).toBe(5 * 1024 * 1024);
  });
});

describe("image tokens anywhere in the line (BUG-64)", () => {
  let sb: Sandbox;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const image = { type: "image", data: PNG.toString("base64"), mediaType: "image/png" };
  const text = (t: string) => ({ type: "text", text: t });
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
    for (const name of ["a.png", "b.png", "my shot.png"]) await Bun.write(join(sb.cwd, name), PNG);
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  /** What one chat line sends to the model (after the context blocks), and what the chat printed. */
  async function send(line: string, parts: number) {
    const h = makeHarness(sb, { turns: [textReply("ok")], stdin: scriptedStdin([line, "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const content = h.llm.requests[0]!.messages[0]!.content as { type: string }[];
    return { content: content.slice(-parts), images: content.filter((c) => c.type === "image").length, out: h.out.text() };
  }

  test("an image after typed text is sent as an image, with the text", async () => {
    const got = await send(`apa yang salah image:${join(sb.cwd, "a.png")}`, 2);
    expect(got.content).toEqual([text("apa yang salah"), image] as never);
    expect(got.images).toBe(1);
  });

  test("two pasted images give two image blocks", async () => {
    const got = await send("image:a.png image:b.png ", 3);
    expect(got.content).toEqual([image, image, text("What is in these images?")] as never);
    expect(got.images).toBe(2);
  });

  test("text and images keep their order, quoted paths and punctuation included", async () => {
    const got = await send('before image:a.png between image:"my shot.png" after image:b.png?', 7);
    expect(got.content).toEqual([text("before"), image, text("between"), image, text("after"), image, text("?")] as never);
  });

  test("a dragged path followed by a pasted image sends both", async () => {
    const got = await send(`${join(sb.cwd, "a.png")} compare image:b.png`, 3);
    expect(got.content).toEqual([image, text("compare"), image] as never);
  });

  test("a space after a leading image: still works, and the rest of the line is kept as typed", async () => {
    const got = await send("image: a.png is this image: fine", 2);
    expect(got.content).toEqual([image, text("is this image: fine")] as never);
  });

  test("a later token that names no file stays text, and the chat says so", async () => {
    const got = await send("why does image:nope.png break", 1);
    expect(got.content).toEqual([text("why does image:nope.png break")] as never);
    expect(got.images).toBe(0);
    expect(got.out).toContain("No image file at nope.png");
  });
});

describe("what an image: token may attach", () => {
  let sb: Sandbox;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // Avoid "*private*": on macOS temp folders live under /private/var/... and would deny every file.
  const DENY = '[[permissions.rules]]\naction = "read"\nresource = "*forbidden*"\neffect = "deny"\n';
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb, { extra: DENY });
    for (const name of ["a.png", "b.png", "secrets.png", "forbidden.png", ".git/x.png"]) await Bun.write(join(sb.cwd, name), PNG);
    await Bun.write(join(sb.cwd, "image.png"), "API_KEY=not an image at all");
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  /** One chat line; `shown` is what was on screen when the model was called. */
  async function chat(line: string, env: Record<string, string> = {}) {
    let shown = "";
    const h = makeHarness(sb, {
      env,
      turns: [
        async function* () {
          shown = h.out.text();
          yield* textReply("model-reply");
        },
      ],
      stdin: scriptedStdin([line, "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    return { out: h.out.text(), calls: h.llm.calls, shown, sent: JSON.stringify(h.llm.requests[0]?.messages ?? []) };
  }

  async function refused(line: string, why: string, env: Record<string, string> = {}): Promise<void> {
    const got = await chat(line, env);
    expect(got.calls).toBe(0);
    expect(got.out).toContain("Could not send the image");
    expect(got.out).toContain(why);
    expect(got.out).not.toContain("Attaching image");
  }

  test("a file that is not an image is not attached, whatever its name", async () => {
    await refused("look at image:image.png", "unsupported or corrupt image data");
    await refused("image:a.png image:image.png", "unsupported or corrupt"); // nor is the rest sent without it
  });

  test("a secret-looking file is never attached, however it is named in the line", async () => {
    for (const line of ["see image:secrets.png", "image:secrets.png", "secrets.png", `${join(sb.cwd, "secrets.png")} look`]) {
      await refused(line, "secret");
    }
  });

  test("nor is one in .git, or one a read rule denies", async () => {
    await refused("see image:.git/x.png", "protected");
    await refused("see image:forbidden.png", "denied");
  });

  test.skipIf(process.platform === "win32")("nor is one reached through a link", async () => {
    await symlink(join(sb.cwd, "secrets.png"), join(sb.cwd, "shot.png"));
    await refused("see image:shot.png", "secret");
    await mkdir(join(sb.cwd, "pics"), { recursive: true });
    await symlink(join(sb.cwd, ".git", "x.png"), join(sb.cwd, "pics", "y.png"));
    await refused("see image:pics/y.png", "protected");
  });

  test("a clipboard paste inside Karsa's data folder is attached; the rest of that folder is not", async () => {
    const home = join(sb.root, ".karsa");
    await Bun.write(join(home, "config.toml"), configToml());
    const paste = join(home, "sessions", "p", "20261209T100000_x", "outputs", "paste-1-abcd.png");
    await Bun.write(paste, PNG);
    await Bun.write(join(home, "logo.png"), PNG);
    const got = await chat(`what is image:${paste} `, { KARSA_HOME: home });
    expect(got.calls).toBe(1);
    expect(got.sent).toContain(PNG.toString("base64"));
    await refused(`what is image:${join(home, "logo.png")}`, "protected", { KARSA_HOME: home });
  });

  test("every attached file is named before the message is sent", async () => {
    const got = await chat("compare image:a.png with image:b.png");
    expect(got.calls).toBe(1);
    for (const name of ["a.png", "b.png"]) {
      // Not the `realpath` of node:fs/promises, which also writes out the short names of Windows (RUNNER~1).
      expect(got.shown).toContain(`Attaching image: ${realpathSync(join(sb.cwd, name))} (1 KB)`);
    }
    expect(got.shown).not.toContain("model-reply");
  });
});
