import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost } from "../../src/cli/session/session-host";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { KEY_NAME, makeHarness, makeSandbox, writeTestConfig, type Harness, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

const notifyConfig = (lines: string) => writeTestConfig(sb, { extra: `[notify]\n${lines}` });

/** Appends what the command was given to `notes.txt` in the project. */
const RECORD = `command = '''printf '%s|%s|%s|%s\\n' "$KARSA_NOTIFY_EVENT" "$KARSA_NOTIFY_MESSAGE" "$KARSA_NOTIFY_CWD" "\${${KEY_NAME}-unset}" >> notes.txt'''`;

async function notes(): Promise<string[]> {
  const file = Bun.file(join(sb.cwd, "notes.txt"));
  return (await file.exists()) ? (await file.text()).trim().split("\n") : [];
}

function tty(h: Harness, stream: "out" | "err"): void {
  h[stream].isTTY = true;
}

describe.skipIf(process.platform === "win32")("[notify] command", () => {
  test("a finished run gives it the event, message and folder in the environment, without secrets", async () => {
    await notifyConfig(`min_seconds = 0\n${RECORD}`);
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(await notes()).toEqual([expect.stringMatching(/^done\|Finished after \d+ s\|/)]);
    expect((await notes())[0]).toEndWith(`|${sb.cwd}|unset`);
  });

  test("a prompt shorter than min_seconds stays quiet", async () => {
    await notifyConfig(RECORD);
    await runCli(["run", "-p", "x"], makeHarness(sb, { turns: [textReply("ok")] }).deps);
    expect(await notes()).toEqual([]);
  });

  test("a failing command is reported once and changes nothing else", async () => {
    await notifyConfig(`min_seconds = 0\ncommand = "exit 7"`);
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.err.text().split("the notify command failed: exit code 7")).toHaveLength(2);
    expect(h.out.text()).toBe("ok\n");
  });

  test("a waiting permission question notifies at once; only a front-end that asks for it does", async () => {
    await notifyConfig(RECORD);
    for (const enabled of [false, true]) {
      const h = makeHarness(sb, {
        turns: [toolCallTurn([{ id: "w", name: "write", args: { path: "o.txt", content: "x" } }]), textReply("ok")],
      });
      const host = await createSessionHost({
        deps: h.deps,
        loaded: await loadCliConfig(h.deps),
        session: { mode: "interactive", allow: [], allowAll: false },
        transport: { notice: () => {}, ask: async () => ({ outcome: "cancelled" }) },
        features: { checkpoints: false, review: false, steering: false, ...(enabled ? { notify: "terminal" as const } : {}) },
      });
      await host.prompt("x");
      await host.close();
      if (!enabled) expect(await notes()).toEqual([]);
    }
    expect(await notes()).toEqual([expect.stringMatching(/^waiting\|Permission needed: .*o\.txt/)]);
  });
});

describe("[notify] bell", () => {
  const BELL = "\x07";

  test("rings on a terminal stderr only", async () => {
    await notifyConfig("bell = true\nmin_seconds = 0");
    const plain = makeHarness(sb, { turns: [textReply("ok")] });
    await runCli(["run", "-p", "x"], plain.deps);
    expect(plain.err.text() + plain.out.text()).not.toContain(BELL);

    const onTty = makeHarness(sb, { turns: [textReply("ok")] });
    tty(onTty, "err");
    await runCli(["run", "-p", "x"], onTty.deps);
    expect(onTty.err.text()).toContain(BELL);
    expect(onTty.out.text()).not.toContain(BELL);
  });

  test("never writes into --json output, even on a terminal", async () => {
    await notifyConfig("bell = true\nmin_seconds = 0");
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    tty(h, "out");
    await runCli(["run", "-p", "x", "--json"], h.deps);
    expect(h.out.text()).not.toContain(BELL);
  });
});
