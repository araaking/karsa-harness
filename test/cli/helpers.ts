import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { CliDeps, OutStream } from "../../src/cli/deps";
import { sessionDir } from "../../src/config";
import type { Tool, TurnSnapshot } from "../../src/core";
import type { LlmConfig } from "../../src/config";
import { createNoneProvider, type Check, type MemoryProvider, type MemorySession, type SetupIO, type SetupOptions, type StartContext } from "../../src/memory";
import { FakeLlmClient, type Turn } from "../support/fake-llm";

/** A temp KARSA_HOME and a temp project folder. Nothing here touches the real ~/.karsa. */
export interface Sandbox {
  root: string;
  home: string;
  cwd: string;
  cleanup(): Promise<void>;
}

export async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "karsa-cli-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  // Windows deletes no folder that a process killed a moment ago still had as its own.
  return { root, home, cwd, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

export const KEY_NAME = "FAKE_API_KEY";
export const KEY_VALUE = "sk-test-VALUE-that-must-never-be-printed-0123";

export function capture(): OutStream & { text(): string } {
  let buf = "";
  return {
    write(chunk: string) {
      buf += chunk;
      return true;
    },
    text: () => buf,
  };
}

/** A stdin that yields the given lines, then ends. */
export function scriptedStdin(lines: string[]): PassThrough {
  const s = new PassThrough();
  s.end(lines.map((l) => `${l}\n`).join(""));
  return s;
}

/** A stdin that stays open until the test writes to / ends it. */
export function openStdin(): PassThrough {
  return new PassThrough();
}

export async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const REVIEW_OFF = "[review]\nenabled = false\n";

export interface ConfigOptions {
  /** Raw TOML for the [review] and [skills] tables. Default: the background review is OFF, so a test only gets model calls it scripted. */
  review?: string;
  memory?: string;
  llmExtra?: string;
  extra?: string;
  keyEnv?: string;
  contextWindow?: number | null;
}

export function configToml(o: ConfigOptions = {}): string {
  const window = o.contextWindow === null ? "" : `context_window = ${o.contextWindow ?? 100000}\n`;
  return `[llm]
provider = "openai-compat"
model = "fake-model"
base_url = "http://localhost:1/v1"
api_key_env = "${o.keyEnv ?? KEY_NAME}"
${window}${o.llmExtra ?? ""}
[memory]
provider = "${o.memory ?? "none"}"
${o.extra ?? ""}
${o.review ?? REVIEW_OFF}`;
}

export async function writeTestConfig(sb: Sandbox, o: ConfigOptions = {}): Promise<void> {
  await Bun.write(join(sb.home, "config.toml"), configToml(o));
}

export interface Harness {
  deps: CliDeps;
  /** The scripted fake LLM; its `requests` are what the model was sent. */
  llm: FakeLlmClient;
  out: ReturnType<typeof capture>;
  err: ReturnType<typeof capture>;
  /** Every LLM client built: the config it was built from and the key it got. */
  llmCalls: { llm: LlmConfig; apiKey: string }[];
  /** Fires the injected interrupt handlers (a Ctrl+C). */
  interrupt(): void;
}

export interface HarnessOptions {
  turns?: Turn[];
  memory?: FakeMemory;
  stdin?: PassThrough;
  env?: Record<string, string | undefined>;
  /** Replace the guard (tests may only create `none` or the fake provider). */
  createMemoryProvider?: CliDeps["createMemoryProvider"];
  /** Model listing for setup. Default returns no models, so tests never hit the network. */
  listModels?: CliDeps["listModels"];
  /** A provider's key check in setup. Default accepts every key, so tests never hit the network. */
  checkKey?: CliDeps["checkKey"];
}

/** Builds CliDeps over a sandbox. The memory factory only ever returns `none` or the injected fake. */
export function makeHarness(sb: Sandbox, o: HarnessOptions = {}): Harness {
  const out = capture();
  const err = capture();
  const llmCalls: Harness["llmCalls"] = [];
  const handlers = new Set<() => void>();
  let clock = Date.UTC(2026, 11, 9, 10, 0, 0);
  let n = 0;
  const llm = new FakeLlmClient(o.turns ?? []);
  const deps: CliDeps = {
    stdin: o.stdin ?? scriptedStdin([]),
    stdout: out,
    stderr: err,
    env: {
      ...process.env,
      KARSA_HOME: sb.home,
      [KEY_NAME]: KEY_VALUE,
      // Fixture projects are the test author's own folders: trusted unless a test opts out.
      KARSA_TRUST_PROJECT: "1",
      ...o.env,
    },
    cwd: sb.cwd,
    now: () => (clock += 7),
    homedir: join(sb.root, "no-real-home"),
    runtimeVersion: "1.2.3",
    newSessionId: () => `sess${String(++n).padStart(4, "0")}`,
    createLlmClient: (cfg, apiKey) => {
      llmCalls.push({ llm: cfg, apiKey });
      return llm;
    },
    createMemoryProvider:
      o.createMemoryProvider ??
      ((name) => {
        if (name === "none") return createNoneProvider();
        if (o.memory && name === o.memory.provider.name) return o.memory.provider;
        throw new Error(`test guard: refusing to create memory provider "${name}"`);
      }),
    listModels: o.listModels ?? (async () => []),
    checkKey: o.checkKey ?? (async () => 200),
    interrupts(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
  return { deps, llm, out, err, llmCalls, interrupt: () => handlers.forEach((h) => h()) };
}

/** The folder of the only session created under the sandbox home. */
export function sessionFolder(sb: Sandbox, id = "sess0001", at?: number): string {
  // The harness clock starts at 2026-12-09T10:00:00Z and ticks 7 ms per call; the folder name only
  // holds whole seconds, so any early call lands in the same second.
  return sessionDir(sb.home, sb.cwd, id, at ?? Date.UTC(2026, 11, 9, 10, 0, 0));
}

export interface FakeMemoryOptions {
  name?: string;
  failStart?: boolean;
  failSetup?: boolean;
  doctorChecks?: Check[];
  label?: string | undefined;
}

export interface FakeMemory {
  provider: MemoryProvider;
  calls: {
    setup: { opts: SetupOptions }[];
    start: StartContext[];
    turnEnds: TurnSnapshot[];
    stops: number;
    noteArgs: unknown[];
    forgetArgs: unknown[];
    doctor: number;
  };
}

export function fakeMemory(o: FakeMemoryOptions = {}): FakeMemory {
  const calls: FakeMemory["calls"] = { setup: [], start: [], turnEnds: [], stops: 0, noteArgs: [], forgetArgs: [], doctor: 0 };
  const note: Tool = {
    name: "fake_note",
    description: "Stores a note.",
    parameters: { type: "object", properties: { text: { type: "string" } } },
    describe: (p) => ({ action: "fake_note", resource: "fake_note", summary: `Note: ${JSON.stringify(p)}` }),
    async execute(_id, params) {
      calls.noteArgs.push(params);
      return { content: [{ type: "text", text: "noted" }] };
    },
  };
  const forget: Tool = {
    name: "fake_forget",
    description: "Erases a note.",
    parameters: { type: "object" },
    irreversible: true,
    describe: () => ({ action: "fake_forget", resource: "fake_forget", summary: "Forget a note" }),
    async execute(_id, params) {
      calls.forgetArgs.push(params);
      return { content: [{ type: "text", text: "forgotten" }] };
    },
  };
  const provider: MemoryProvider = {
    name: o.name ?? "fake",
    async setup(_io: SetupIO, opts: SetupOptions) {
      calls.setup.push({ opts });
      if (o.failSetup) throw new Error("setup exploded");
    },
    async doctor() {
      calls.doctor++;
      return o.doctorChecks ?? [{ name: "fake check", status: "pass", detail: "all good" }];
    },
    async start(ctx: StartContext): Promise<MemorySession> {
      calls.start.push(ctx);
      if (o.failStart) throw new Error("memory server would not start");
      return {
        label: o.label === undefined && "label" in o ? undefined : (o.label ?? "fake: demo"),
        guidance: "FAKE-MEMORY-GUIDANCE: use fake_note.",
        contextProvider: { blocks: async () => ["<fake-context>remembered fact</fake-context>"] },
        tools: [note, forget],
        async onTurnEnd(snapshot) {
          calls.turnEnds.push(snapshot);
        },
        async stop() {
          calls.stops++;
        },
      };
    },
  };
  return { provider, calls };
}
