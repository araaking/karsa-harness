// Shared setup of the ACP-engine tests: a temp project, a temp Karsa home, and a stand-in for the agent's
// launcher that runs the fake ACP agent (test/support/fake-acp-agent.ts). The launcher also leaves a child
// running and writes a line that is not protocol, like `npx` does. It is named `npx` and first on PATH,
// and `npm_config_offline` is set, so no test can download or start a real agent.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FakeAcpScript } from "../support/fake-acp-agent";
import { makeHarness, makeSandbox, writeTestConfig, type ConfigOptions, type FakeMemory, type Harness, type Sandbox } from "./helpers";

export const FAKE_ACP = resolve(import.meta.dir, "..", "support", "fake-acp-agent.ts");

export const PRESET_ARGS = ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"];

export interface AcpFixture {
  sb: Sandbox;
  bin: string;
  /** The launcher, for `[engine.acp] command`. */
  launcher: string;
  env: Record<string, string>;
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
  mkdirSync(bin, { recursive: true });
  const at = (name: string): string => join(sb.root, name);
  const launcher = join(bin, "npx");
  writeFileSync(
    launcher,
    [
      "#!/bin/sh",
      `echo "$*" >> "${at("argv")}"`,
      `echo "$$" >> "${at("pids")}"`,
      `/usr/bin/env > "${at("env")}"`,
      "sleep 60 >/dev/null 2>&1 &",
      `echo "$!" >> "${at("children")}"`,
      'echo "npm warn exec The following package was not found and will be installed"',
      `exec "${process.execPath}" --no-env-file "${FAKE_ACP}" "${at("script.json")}"`,
      "",
    ].join("\n"),
  );
  chmodSync(launcher, 0o755);
  const script = (value: FakeAcpScript): void => writeFileSync(at("script.json"), JSON.stringify({ record: at("received"), ...value }));
  script(o.script ?? {});
  const extra = o.extra ?? `[engine]\nkind = "acp"\n[engine.acp]\ncommand = "${launcher}"\n${o.acp ?? ""}`;
  await writeTestConfig(sb, { ...o, extra });
  const env = { PATH: `${bin}:/usr/bin:/bin`, npm_config_offline: "true" };
  return {
    sb,
    bin,
    launcher,
    env,
    harness(extraEnv = {}, memory) {
      return makeHarness(sb, { ...(memory ? { memory } : {}), env: { ...env, ...extraEnv } });
    },
    script,
    received: () => lines(at("received")).map((l) => JSON.parse(l)),
    argv: () => lines(at("argv")),
    pids: () => lines(at("pids")).map(Number),
    children: () => lines(at("children")).map(Number),
    childEnv: () =>
      Object.fromEntries(
        lines(at("env")).flatMap((l) => {
          const eq = l.indexOf("=");
          return eq > 0 ? [[l.slice(0, eq), l.slice(eq + 1)]] : [];
        }),
      ),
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
