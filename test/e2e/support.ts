import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeOpenAi, type FakeOpenAi, type ScriptedResponse } from "./fake-openai";

/** The background review is off unless a test asks for it, so a test only gets the model calls it scripted. */
export const REVIEW_OFF = "\n[review]\nenabled = false\n";

export const KEY_NAME = "FAKE_KEY";
export const KEY_VALUE = "sk-fake-e2e-VALUE-never-to-be-printed-8841";

export interface Fixture {
  root: string;
  /** Temp KARSA_HOME. */
  home: string;
  /** Temp project folder (cwd of the subprocess) unless a sandbox project is used instead. */
  proj: string;
  fake: FakeOpenAi;
  /** Writes `config.toml` in `home` pointing at the fake server. `memory` omitted means the default provider. */
  writeConfig(memory: "none" | "default", llmExtra?: string, extraToml?: string): void;
  cleanup(): Promise<void>;
}

/** A temp root (`karsa-e2e-*`), a temp KARSA_HOME inside it, a project folder and a fake model server. */
export function makeFixture(script: ScriptedResponse[]): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "karsa-e2e-")));
  const home = join(root, "home");
  const proj = join(root, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(proj, { recursive: true });
  const fake = startFakeOpenAi(script);
  return {
    root,
    home,
    proj,
    fake,
    writeConfig(memory, llmExtra = "", extraToml = REVIEW_OFF) {
      const memoryPart = memory === "none" ? '\n[memory]\nprovider = "none"\n' : "";
      writeFileSync(
        join(home, "config.toml"),
        `[llm]\nprovider = "openai-compat"\nmodel = "fake-model"\nbase_url = "${fake.baseUrl}"\napi_key_env = "${KEY_NAME}"\ncontext_window = 100000\n${llmExtra}${memoryPart}${extraToml}`,
      );
    },
    async cleanup() {
      await fake.stop();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}

export interface LogLine {
  type: string;
  seq?: number;
  version?: number;
  data?: Record<string, any>;
  [k: string]: unknown;
}

/** Folders of every session under a Karsa home: `<home>/sessions/<cwd>/<stamp>_<id>`. */
export function sessionFolders(home: string): string[] {
  const root = join(home, "sessions");
  const out: string[] = [];
  for (const cwdDir of readdirSync(root)) {
    for (const s of readdirSync(join(root, cwdDir))) out.push(join(root, cwdDir, s));
  }
  return out;
}

export async function readSession(folder: string): Promise<{ lines: LogLine[]; raw: string }> {
  const raw = await Bun.file(join(folder, "session.jsonl")).text();
  return { raw, lines: raw.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as LogLine) };
}

/** Header first, then envelopes with strictly increasing `seq`. */
export function assertLogShape(lines: LogLine[]): void {
  const [header, ...rest] = lines;
  if (header?.type !== "session" || header.version !== 1) throw new Error(`bad session header: ${JSON.stringify(header)}`);
  let last = -Infinity;
  for (const l of rest) {
    if (typeof l.seq !== "number" || l.seq <= last) throw new Error(`seq is not strictly increasing at ${JSON.stringify(l).slice(0, 120)}`);
    last = l.seq;
  }
}

export const ofType = (lines: LogLine[], type: string): LogLine[] => lines.filter((l) => l.type === type);
