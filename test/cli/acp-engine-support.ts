// Shared setup of the ACP-engine tests: a temp project, a temp Karsa home, and a stand-in for the agent's
// launcher that runs the fake ACP agent (test/support/fake-npx.ts). The launcher also leaves a child
// running and writes a line that is not protocol, like `npx` does. It is named `npx` and first on PATH,
// and `npm_config_offline` is set, so no test can download or start a real agent.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FakeAcpScript } from "../support/fake-acp-agent";
import { fakeProgram, onlyFakes, pathEnv } from "../support/fake-program";
import { makeHarness, makeSandbox, writeTestConfig, type ConfigOptions, type FakeMemory, type Harness, type Sandbox } from "./helpers";

export const FAKE_NPX = resolve(import.meta.dir, "..", "support", "fake-npx.ts");

export const PRESET_ARGS = ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"];

export interface AcpFixture {
  sb: Sandbox;
  bin: string;
  env: Record<string, string | undefined>;
  harness(extraEnv?: Record<string, string | undefined>, memory?: FakeMemory): Harness;
  script(script: FakeAcpScript): void;
  /** Every JSON-RPC message the agent processes received, in order. */
  received(): any[];
  /** The arguments of each start of the launcher. */
  argv(): string[];
  /** The agent processes, in the order started. */
  pids(): number[];
  /** The child each of them left running. */
  children(): number[];
  /** The environment of the last start. */
  childEnv(): Record<string, string>;
  cleanup(): Promise<void>;
}

const lines = (path: string): string[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l !== "")
    : [];

/** `acp` adds lines to `[engine.acp]`; `args` stays the preset unless given there. */
export async function acpFixture(o: ConfigOptions & { acp?: string; script?: FakeAcpScript } = {}): Promise<AcpFixture> {
  const sb = await makeSandbox();
  const bin = join(sb.root, "bin");
  const at = (name: string): string => join(sb.root, name);
  const launcher = fakeProgram(bin, "npx", FAKE_NPX, [sb.root]);
  const script = (value: FakeAcpScript): void => writeFileSync(at("script.json"), JSON.stringify({ record: at("received"), ...value }));
  script(o.script ?? {});
  const extra = o.extra ?? `[engine]\nkind = "acp"\n[engine.acp]\ncommand = ${JSON.stringify(launcher)}\n${o.acp ?? ""}`;
  await writeTestConfig(sb, { ...o, extra });
  const env = { ...pathEnv(onlyFakes(bin)), npm_config_offline: "true" };
  return {
    sb,
    bin,
    env,
    harness(extraEnv = {}, memory) {
      return makeHarness(sb, { ...(memory ? { memory } : {}), env: { ...env, ...extraEnv } });
    },
    script,
    received: () => lines(at("received")).map((l) => JSON.parse(l)),
    argv: () => lines(at("argv")),
    pids: () => lines(at("pids")).map(Number),
    children: () => lines(at("children")).map(Number),
    childEnv: () => JSON.parse(readFileSync(at("env.json"), "utf8")) as Record<string, string>,
    async cleanup() {
      // A failed test must not leave the launcher's child behind.
      for (const pid of [...lines(at("children")), ...lines(at("pids"))].map(Number)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      await sb.cleanup();
    },
  };
}
