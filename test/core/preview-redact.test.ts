import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretRedactor, type PermissionRequest } from "../../src/core";
import { createGate, createMemoryRuleStore } from "../../src/permissions";
import { createWriteTool } from "../../src/tools/write";
import { makeAgent } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const KEY = "karsa-test-key-0123456789abcdef";
let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "karsa-redact-preview-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("the diff preview goes through the session's secret redactor (F1-11)", () => {
  test("no front end sees a registered key, neither an old line nor a new one, nor bidi characters", async () => {
    await writeFile(join(dir, "cfg"), `old = ${KEY}\n`);
    const redactor = createSecretRedactor();
    redactor.register("TEST_KEY", KEY);
    const requests: PermissionRequest[] = [];
    const gate = createGate({
      cwd: dir,
      mode: "interactive",
      ask: async (req) => (requests.push(req), { outcome: "selected", optionId: "reject_once" }),
      rules: [],
      allow: [],
      allowAll: false,
      store: createMemoryRuleStore(),
      irreversibleTools: new Set(),
      defaultAllowTools: new Set(),
      knownTools: new Set(["write"]),
    });
    const h = makeAgent([toolCallTurn([{ id: "w", name: "write", args: { path: "cfg", content: `new = ${KEY} \u202E\n` } }]), textReply("ok")], {
      tools: [createWriteTool({ cwd: dir })],
      cwd: dir,
      redactor,
      hooks: { onSessionStart: async () => {}, beforeToolCall: gate, onTurnEnd: async () => {} },
    });
    await h.agent.prompt("go");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.detail).toContain("-old = [REDACTED:TEST_KEY]");
    expect(requests[0]!.detail).toContain("+new = [REDACTED:TEST_KEY] \\u{202E}");
    expect(JSON.stringify(requests[0])).not.toContain(KEY);
  });
});
