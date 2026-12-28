// Shared setup of the external-engine tests: a temp project, a temp Karsa home, and `claude` on PATH as
// the fake (test/support/fake-claude.ts). PATH holds only the fake's folder and the system tools, so the
// real `claude` can never be started from a test.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost, type SessionHost, type SessionHostOptions } from "../../src/cli/session/session-host";
import type { AskPermission, PermissionRequest } from "../../src/core";
import { makeHarness, makeSandbox, writeTestConfig, type ConfigOptions, type FakeMemory, type Harness, type Sandbox } from "./helpers";

export const FAKE_CLAUDE = resolve(import.meta.dir, "..", "support", "fake-claude.ts");

export const ENGINE_TOML = '[engine]\nkind = "claude-cli"\n';

export interface FakeLogEntry {
  kind: string;
  argv?: string[];
  env?: Record<string, string>;
  pid?: number;
  message?: any;
  result?: any;
  tool?: string;
  tools?: any[];
  input?: any;
  config?: any;
  mode?: number;
}

export interface EngineFixture {
  sb: Sandbox;
  bin: string;
  logPath: string;
  statePath: string;
  scriptPath: string;
  harness(extraEnv?: Record<string, string | undefined>, memory?: FakeMemory): Harness;
  script(turns: unknown[][]): void;
  log(): FakeLogEntry[];
  invocations(): FakeLogEntry[];
  /** The `-p` runs (not `auth status` / `--version`). */
  runs(): FakeLogEntry[];
  cleanup(): Promise<void>;
}

export async function engineFixture(config: ConfigOptions = {}): Promise<EngineFixture> {
  const sb = await makeSandbox();
  const bin = join(sb.root, "bin");
  mkdirSync(bin, { recursive: true });
  const wrapper = join(bin, "claude");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${FAKE_CLAUDE}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const logPath = join(sb.root, "fake-claude.log");
  const statePath = join(sb.root, "fake-claude.json");
  const scriptPath = join(sb.root, "fake-script.json");
  await writeTestConfig(sb, { ...config, extra: `${config.extra ?? ENGINE_TOML}` });
  const log = (): FakeLogEntry[] =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as FakeLogEntry)
      : [];
  return {
    sb,
    bin,
    logPath,
    statePath,
    scriptPath,
    harness(extraEnv = {}, memory) {
      return makeHarness(sb, {
        ...(memory ? { memory } : {}),
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          FAKE_CLAUDE_LOG: logPath,
          FAKE_CLAUDE_STATE: statePath,
          FAKE_CLAUDE_SCRIPT: scriptPath,
          ...extraEnv,
        },
      });
    },
    script(turns) {
      writeFileSync(scriptPath, JSON.stringify(turns));
    },
    log,
    invocations: () => log().filter((e) => e.kind === "invoke"),
    runs: () => log().filter((e) => e.kind === "invoke" && e.argv![0] === "-p"),
    cleanup: () => sb.cleanup(),
  };
}

export interface OpenHost {
  host: SessionHost;
  warnings: string[];
  asked: PermissionRequest[];
}

/** A session host the way a front end builds one; `answer` picks the option id of each question. */
export async function openHost(
  harness: Harness,
  options: {
    session?: Partial<SessionHostOptions["session"]>;
    answer?: (req: PermissionRequest) => string | undefined;
    ask?: AskPermission;
    unattended?: boolean;
    checkpoints?: boolean;
  } = {},
): Promise<OpenHost> {
  const warnings: string[] = [];
  const asked: PermissionRequest[] = [];
  const ask: AskPermission =
    options.ask ??
    (async (req) => {
      asked.push(req);
      const optionId = options.answer ? options.answer(req) : "allow_once";
      return optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId };
    });
  const loaded = await loadCliConfig(harness.deps);
  const host = await createSessionHost({
    deps: harness.deps,
    loaded,
    session: { mode: options.unattended ? "unattended" : "interactive", allow: [], allowAll: false, ...options.session },
    transport: {
      ...(options.unattended ? {} : { ask }),
      notice: (m) => void warnings.push(m),
      warn: (m) => void warnings.push(m),
    },
    features: { checkpoints: options.checkpoints === true, review: true, steering: true },
  });
  return { host, warnings, asked };
}

export function sessionLogText(host: SessionHost): string {
  return readFileSync(join(host.session.dir, "session.jsonl"), "utf8");
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A zombie still answers signal 0: it has ended all the same.
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
    }
    if (process.platform !== "win32") {
      const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
      return state !== "" && !state.startsWith("Z");
    }
    return true;
  } catch {
    return false;
  }
}
