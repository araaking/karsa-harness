import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { parseImageLine } from "../../src/cli/chat";
import { replaySession, type SessionEntry } from "../../src/core";
import { makeAgent } from "../support/agent-helpers";
import { textReply } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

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
