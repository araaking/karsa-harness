import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runCli } from "../../src/cli";
import { configPath, loadConfig } from "../../src/config";
import { envFilePath, loadEnvFile, mergeHomeEnv, parseEnvFile, saveEnvVar } from "../../src/cli/store/env-file";
import { createPrompter } from "../../src/cli/ui/io";
import { PromptCancelledError } from "../../src/cli/ui/prompt-ui";
import type { InStream, OutStream } from "../../src/cli/deps";
import { makeHarness, makeSandbox, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

function makeTty() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    rawCalls: boolean[];
    setRawMode(mode: boolean): void;
  };
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.rawCalls = [];
  stdin.setRawMode = (mode: boolean) => {
    stdin.isRaw = mode;
    stdin.rawCalls.push(mode);
  };
  let out = "";
  const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
  stdout.isTTY = true;
  stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  return { stdin: stdin as unknown as InStream & typeof stdin, stdout: stdout as unknown as OutStream, text: () => out };
}

describe("env-file helpers", () => {
  test("parseEnvFile handles comments, export, quotes and skips invalid or blocked names", () => {
    const parsed = parseEnvFile(`
      # comment
      AI_GATEWAY_API_KEY="vck_abc\\"123"
      export OPENAI_API_KEY='sk-single'
      PLAIN=hello
      INVALID-NAME=x
      __proto__=bad
      PATH=/evil
      KARSA_HOME=/evil
      KARSA_TRUST_PROJECT=1
      NODE_OPTIONS=--require=/evil
    `);
    expect(parsed).toEqual({
      AI_GATEWAY_API_KEY: 'vck_abc"123',
      OPENAI_API_KEY: "sk-single",
      PLAIN: "hello",
    });
  });

  test("saveEnvVar writes 0600, updates in place, preserves other keys, and rejects bad values", async () => {
    await saveEnvVar(sb.home, "FIRST_KEY", "one");
    const path = await saveEnvVar(sb.home, "SECOND_KEY", "two");
    expect(path).toBe(envFilePath(sb.home));
    await saveEnvVar(sb.home, "FIRST_KEY", "updated");
    expect(await loadEnvFile(path)).toEqual({ FIRST_KEY: "updated", SECOND_KEY: "two" });
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    await expect(saveEnvVar(sb.home, "PATH", "/evil")).rejects.toThrow(/protected/);
    await expect(saveEnvVar(sb.home, "BAD_VAL", "a\nb")).rejects.toThrow(/single line/);
  });

  test("saveEnvVar leaves no later duplicate that would win over the new value", async () => {
    await Bun.write(envFilePath(sb.home), 'DUP_KEY=old1\nOTHER=1\nexport DUP_KEY=old2\n');
    const path = await saveEnvVar(sb.home, "DUP_KEY", "new");
    expect(await Bun.file(path).text()).toBe('DUP_KEY="new"\nOTHER=1\n');
  });

  test("mergeHomeEnv lets non-empty shell env win and fills empty/unset vars from .env", async () => {
    await saveEnvVar(sb.home, "A_KEY", "from-file");
    await saveEnvVar(sb.home, "B_KEY", "from-file-b");
    await saveEnvVar(sb.home, "C_KEY", "from-file-c");
    const merged = await mergeHomeEnv(sb.home, { A_KEY: "from-shell", B_KEY: "" });
    expect(merged.A_KEY).toBe("from-shell");
    expect(merged.B_KEY).toBe("from-file-b");
    expect(merged.C_KEY).toBe("from-file-c");
  });
});

describe("masked secret prompt", () => {
  test("echoes bullets, never echoes secret text, handles backspace, and restores raw mode", async () => {
    const tty = makeTty();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const pending = prompter.secret("Paste API key:");
    tty.stdin.write("vck_secrX\x7fet123");
    await new Promise((r) => setTimeout(r, 10));
    expect(tty.text()).not.toContain("vck_secret123");
    expect(tty.text()).toContain("•");
    tty.stdin.write("\r");
    expect(await pending).toBe("vck_secret123");
    prompter.close();
    expect(tty.text()).not.toContain("vck_secret123");
    expect(tty.text()).toContain("✓ Paste API key: (entered)");
    expect(tty.stdin.rawCalls).toEqual([true, false]);
  });

  test("Ctrl+C cancels cleanly", async () => {
    const tty = makeTty();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const pending = prompter.secret("Paste API key:");
    tty.stdin.write("abc\x03");
    await expect(pending).rejects.toBeInstanceOf(PromptCancelledError);
    prompter.close();
    expect(tty.text()).not.toContain("abc");
    expect(tty.stdin.rawCalls).toEqual([true, false]);
  });
});

describe("runCli and interactive setup integration with <KARSA_HOME>/.env", () => {
  test("karsa doctor sees an API key saved in <KARSA_HOME>/.env", async () => {
    await Bun.write(
      configPath(sb.home),
      `[llm]\nprovider = "openai-compat"\nmodel = "zai/glm-5.3"\nbase_url = "https://ai-gateway.vercel.sh/v1"\napi_key_env = "AI_GATEWAY_API_KEY"\n[memory]\nprovider = "none"\n`,
    );
    await saveEnvVar(sb.home, "AI_GATEWAY_API_KEY", "vck_stored_key");
    const h = makeHarness(sb, { env: { AI_GATEWAY_API_KEY: undefined } });
    await runCli(["doctor"], h.deps);
    expect(h.out.text()).toContain("[pass] api key: AI_GATEWAY_API_KEY is set");
    expect(h.out.text()).not.toContain("vck_stored_key");
  });

  test("interactive setup pastes key (masked), lists live models with it, writes config.toml without key and .env with key", async () => {
    const secret = "vck_live_secret_999";
    const tty = makeTty();
    const seenKeys: string[] = [];
    const h = makeHarness(sb, {
      env: { AI_GATEWAY_API_KEY: undefined },
      listModels: async (q) => {
        seenKeys.push(q.apiKey);
        return ["zai/glm-5.3", "moonshotai/kimi-k3"];
      },
    });
    const deps = { ...h.deps, stdin: tty.stdin, stdout: tty.stdout };
    const done = runCli(["setup"], deps);
    const waitFor = async (substr: string) => {
      const start = Date.now();
      while (!tty.text().includes(substr)) {
        if (Date.now() - start > 2000) throw new Error(`Timed out waiting for "${substr}" in:\n${tty.text()}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    await waitFor("Memory provider?");
    tty.stdin.write("3"); // none
    await waitFor("Provider preset?");
    tty.stdin.write("7"); // vercel
    await waitFor("Paste AI_GATEWAY_API_KEY");
    tty.stdin.write(`${secret}\r`);
    await waitFor("Model?");
    tty.stdin.write("1"); // zai/glm-5.3

    expect(await done).toBe(0);
    expect(seenKeys).toEqual([secret]);
    expect(tty.text()).not.toContain(secret);
    expect(tty.text()).toContain(`API key saved to ${envFilePath(sb.home)}`);

    const rawCfg = await Bun.file(join(sb.home, "config.toml")).text();
    expect(rawCfg).not.toContain(secret);
    expect((await loadConfig(configPath(sb.home), { defaultMemoryProvider: "none" })).llm).toEqual({
      provider: "openai-compat",
      model: "zai/glm-5.3",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      apiKeyEnv: "AI_GATEWAY_API_KEY",
    });
    expect(await loadEnvFile(envFilePath(sb.home))).toEqual({ AI_GATEWAY_API_KEY: secret });
  });
});
