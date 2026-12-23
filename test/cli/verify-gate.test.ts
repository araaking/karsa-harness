// Review findings #16 / #13 and F2-11: new diagnostics only, `[stop_gate] verify = "failed"`, formatters
// that keep `edit` usable, and rules that run in trusted folders only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseConfig } from "../../src/config";
import { createFileStateStore } from "../../src/core";
import { buildStopGate } from "../../src/cli/session/session-stop-gate";
import { buildVerifyHooks } from "../../src/cli/session/session-verify";
import { createEditBatches, createVerifyHooks, normalizeDiagnostic } from "../../src/cli/session/verify";
import { createEditTool } from "../../src/tools/edit";
import { createReadTool } from "../../src/tools/read";
import { makeTmp, textOf } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const signal = new AbortController().signal;
const editCall = (id = "1") => ({
  id,
  name: "edit",
  args: { path: "src/a.ts" },
  describe: { action: "write", resource: "src/a.ts", summary: "" },
});
const edited = { content: [{ type: "text" as const, text: "edited" }] };
const lastBlock = (r: { content: { type: string; text?: string }[] }) => r.content.at(-1)!.text ?? "";

/** A `check` rule whose output the test sets for the next run. */
function checkHooks(initial: { output: string; exitCode?: number }) {
  const next = { exitCode: 1, ...initial };
  const hooks = createVerifyHooks({
    cwd: tmp.dir,
    rules: [{ glob: "**/*.ts", command: ["tsc"], kind: "check" }],
    runArgv: async () => ({ exitCode: next.exitCode, output: next.output, timedOut: false, durationMs: 1 }),
  });
  return { hooks, next };
}

describe("old diagnostics are not reported again (#16)", () => {
  const before = [
    "src/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/a.ts:14:2 - error TS2304: Cannot find name 'x'.",
    "  14 |   x();",
    "Checked 12 files in 0.42s (at 10:11:12)",
    "Found 2 errors in 1 file.",
  ].join("\n");
  const shifted = before.replace("(10,5)", "(11,5)").replace(":14:2", ":15:2").replace("  14 |", "  15 |").replace("0.42s (at 10:11:12)", "1.7s (at 10:12:01)");

  test("shifted line numbers and new timings are not new", async () => {
    const { hooks, next } = checkHooks({ output: before });
    await hooks.beforeEdit(editCall(), signal);
    next.output = shifted;
    expect(lastBlock(await hooks.afterToolCall(editCall(), edited, signal))).toContain("0 new diagnostics");
  });

  test("a new error is reported alone; a second copy of an old one counts as new", async () => {
    const { hooks, next } = checkHooks({ output: before });
    await hooks.beforeEdit(editCall(), signal);
    next.output = `${shifted}\nsrc/a.ts(30,1): error TS1005: ';' expected.\nsrc/a.ts(40,5): error TS2322: Type 'string' is not assignable to type 'number'.`;
    const block = lastBlock(await hooks.afterToolCall(editCall(), edited, signal));
    expect(block).toContain("2 new diagnostic lines");
    expect(block).toContain("TS1005");
    expect(block).toContain("(40,5)");
    expect(block).not.toContain("TS2304");
  });

  test("normalisation keeps the message, the error code and the file", () => {
    expect(normalizeDiagnostic("src/v2/a.ts(3,1): error TS2322: bad 'x1'")).toBe(normalizeDiagnostic("src/v2/a.ts(9,4): error TS2322: bad 'x1'"));
    expect(normalizeDiagnostic("src/v2/a.ts:3: bad")).not.toBe(normalizeDiagnostic("src/v1/a.ts:3: bad"));
    expect(normalizeDiagnostic("error TS2322: x")).not.toBe(normalizeDiagnostic("error TS2304: x"));
    expect(normalizeDiagnostic("  12:5  error  no-undef")).toBe(normalizeDiagnostic("  99:1  error  no-undef"));
    expect(normalizeDiagnostic("File \"a.py\", line 3, column 9")).toBe(normalizeDiagnostic("File \"a.py\", line 7, column 2"));
    expect(normalizeDiagnostic("✗ parses (12.5 ms)")).toBe(normalizeDiagnostic("✗ parses (3 ms)"));
  });
});

describe('[stop_gate] verify = "failed"', () => {
  const gateFor = (hooks: { lastFailure: () => string | undefined }) =>
    buildStopGate({
      config: { todos: false, verify: "failed", maxNudges: 2 },
      messages: () => [],
      isPlanMode: () => false,
      verifyFailure: hooks.lastFailure,
    })!;
  const info = { nudges: 0, toolCallsSinceNudge: 1 };

  test("a failed verify command nudges with its summary; a later success does not", async () => {
    let exitCode = 2;
    const hooks = createVerifyHooks({
      command: "bun run typecheck",
      cwd: tmp.dir,
      run: async () => ({ exitCode, output: exitCode ? "src/a.ts(1,1): error TS0000: broken" : "", timedOut: false, durationMs: 1 }),
      batches: createEditBatches(),
    });
    expect(await gateFor(hooks)(info)).toBeUndefined();
    await hooks.afterToolCall(editCall(), edited, signal);
    const nudge = await gateFor(hooks)(info);
    expect(nudge).toStartWith("[stop-gate:");
    expect(nudge).toContain("bun run typecheck");
    expect(nudge).toContain("TS0000");
    // An answer that did no work is not asked to fix an old failure.
    expect(await gateFor(hooks)({ nudges: 0, toolCallsSinceNudge: 0 })).toBeUndefined();
    exitCode = 0;
    await hooks.afterToolCall(editCall("2"), edited, signal);
    expect(await gateFor(hooks)(info)).toBeUndefined();
  });

  test("a check rule fails only on new diagnostics, not on old ones", async () => {
    const { hooks, next } = checkHooks({ output: "src/a.ts(1,1): error old" });
    await hooks.beforeEdit(editCall(), signal);
    await hooks.afterToolCall(editCall(), edited, signal);
    expect(hooks.lastFailure()).toBeUndefined();
    next.output = "src/a.ts(1,1): error old\nsrc/a.ts(2,1): error new one";
    await hooks.afterToolCall(editCall("2"), edited, signal);
    expect(hooks.lastFailure()).toContain("new one");
  });

  test("the gate is off unless verify is \"failed\"", () => {
    expect(
      buildStopGate({ config: { todos: false, verify: "off", maxNudges: 2 }, messages: () => [], isPlanMode: () => false, verifyFailure: () => "x" }),
    ).toBeUndefined();
  });

  test("the config key parses", () => {
    const config = parseConfig(`[llm]\nprovider = "anthropic"\nmodel = "m"\napi_key_env = "K"\n[stop_gate]\nverify = "failed"\n`, { defaultMemoryProvider: "none" });
    expect(config.stopGate).toEqual({ todos: false, verify: "failed", maxNudges: 2 });
  });
});

describe("F2-11", () => {
  test("a formatter does not make the next edit stale", async () => {
    const file = join(tmp.dir, "a.ts");
    await writeFile(file, "const a=1;\nconst b=2;\n");
    const fileState = createFileStateStore();
    await createReadTool({ cwd: tmp.dir, fileState }).execute("r", { path: "a.ts" });
    const hooks = createVerifyHooks({
      cwd: tmp.dir,
      fileState,
      rules: [{ glob: "*.ts", command: ["fmt", "{file}"], kind: "format" }],
      runArgv: async () => {
        await writeFile(file, "const a = 1;\nconst b = 2;\n");
        return { exitCode: 0, output: "", timedOut: false, durationMs: 1 };
      },
    });
    const edit = createEditTool({ cwd: tmp.dir, fileState });
    const first = await edit.execute("e1", { path: "a.ts", oldText: "a=1", newText: "a=10" });
    expect(first.isError).toBeFalsy();
    await hooks.afterToolCall({ id: "e1", name: "edit", args: { path: "a.ts" } }, first, signal);
    const second = await edit.execute("e2", { path: "a.ts", oldText: "b = 2", newText: "b = 3" });
    expect(textOf(second)).not.toContain("changed");
    expect(second.isError).toBeFalsy();
  });

  test("verify rules and commands run in a trusted folder only", () => {
    const config = parseConfig(
      `[llm]\nprovider = "anthropic"\nmodel = "m"\napi_key_env = "K"\n[[verify.rules]]\nglob = "*.ts"\ncommand = ["tsc"]\nkind = "check"\n`,
      { defaultMemoryProvider: "none" },
    );
    const warnings: string[] = [];
    const base = {
      config,
      cwd: tmp.dir,
      deps: { env: {}, platform: "linux" },
      hiddenEnv: [],
      clientDelegatedFs: false,
      batches: createEditBatches(),
      parallel: () => false,
      onWarning: (m: string) => void warnings.push(m),
    };
    const untrusted = buildVerifyHooks({ ...base, trust: { trusted: false, root: tmp.dir, quotedRoot: tmp.dir } });
    expect(untrusted).toEqual({});
    expect(warnings[0]).toContain("not trusted");
    expect(buildVerifyHooks({ ...base, trust: { trusted: true, root: tmp.dir, quotedRoot: tmp.dir } }).afterToolCall).toBeDefined();
  });
});
