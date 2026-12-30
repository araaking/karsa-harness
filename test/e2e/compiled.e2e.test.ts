// End-to-end: the executable of scripts/build-engine.sh, run where no source tree is beside it. The
// desktop app ships this one file, so whatever it needs at run time has to be inside it.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveShell } from "../../src/tools/shell";
import { expectKilled } from "../support/platform";
import { toolResultText } from "./fake-openai";
import { REPO_ROOT, runKarsa, type KarsaRunOptions } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, makeFixture, type Fixture } from "./support";

const TIMEOUT = 120_000;
let fx: Fixture | undefined;
let executable = "";

beforeAll(async () => {
  fx = makeFixture([]);
  fx.writeConfig("none");
  executable = join(fx.root, process.platform === "win32" ? "karsa.exe" : "karsa");
  // Git Bash on Windows; forward slashes so the script's `dirname` reads the paths there too.
  const shell = process.platform === "win32" ? resolveShell() : "/bin/sh";
  const posix = (path: string) => path.replaceAll("\\", "/");
  // Run from the temp folder with a relative output, as the script must work from anywhere.
  const script = posix(join(REPO_ROOT, "scripts", "build-engine.sh"));
  const build = Bun.spawn([shell, script, posix(executable.slice(fx.root.length + 1))], {
    cwd: fx.root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited]);
  if (code !== 0) throw new Error(`scripts/build-engine.sh failed (${code}):\n${out}${err}`);
}, TIMEOUT);

afterAll(async () => {
  await fx?.cleanup();
});

function runCompiled(args: string[], over: Partial<Pick<KarsaRunOptions, "cwd" | "env">> = {}) {
  return runKarsa(args, { executable, karsaHome: fx!.home, cwd: fx!.proj, memory: "none", env: { [KEY_NAME]: KEY_VALUE }, ...over });
}

/** A fresh folder somebody else filled: what a cloned repository could hold. */
function plantedFolder(name: string, files: Record<string, string>): string {
  const dir = join(fx!.root, name);
  mkdirSync(dir);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

/** Lets a scripted model call `grep` through the executable on a file holding "foobar"; returns the tool result. */
async function grepThroughCompiled(pattern: string): Promise<string | undefined> {
  const grep = makeFixture([{ toolCalls: [{ id: "call_grep_1", name: "grep", args: { pattern, regex: true } }] }, { text: "done" }]);
  try {
    grep.writeConfig("none");
    writeFileSync(join(grep.proj, "target.txt"), "foobar\n");
    const r = await runKarsa(["run", "-p", "cari"], {
      executable,
      karsaHome: grep.home,
      cwd: grep.proj,
      memory: "none",
      env: { [KEY_NAME]: KEY_VALUE },
    });
    expect(r.code, r.stderr).toBe(0);
    return toolResultText(grep.fake.requests[1]!.body, "call_grep_1");
  } finally {
    await grep.cleanup();
  }
}

test(
  "the executable carries the native kernels",
  async () => {
    const { stdout, stderr } = await runCompiled(["doctor"]);
    expect(stdout, stderr).toContain("native kernels: search=wasm compute=wasm permissions=wasm");
  },
  TIMEOUT,
);

test(
  "no launcher warning from the executable",
  async () => {
    const { stderr } = await runCompiled(["--version"]);
    expect(stderr).toBe("");
  },
  TIMEOUT,
);

test(
  "the same start from source, without the launcher's flags, still warns",
  async () => {
    const { stderr } = await runKarsa(["doctor"], { karsaHome: fx!.home, cwd: fx!.proj, memory: "none", env: { [KEY_NAME]: KEY_VALUE } });
    expect(stderr).toContain("warning: karsa was started without --no-env-file and --config");
  },
  TIMEOUT,
);

test(
  "a .env in the working folder is not loaded",
  async () => {
    const cwd = plantedFolder("planted-env", { ".env": `KARSA_HOME=/nonexistent\n${KEY_NAME}=planted\n` });
    expect((await runCompiled(["--version"], { cwd })).code).toBe(0);
    // The harness sets KARSA_HOME, and a set variable beats `.env`; the key, left unset here, is what tells.
    const { stdout } = await runCompiled(["doctor"], { cwd, env: {} });
    expect(stdout).not.toContain("/nonexistent");
    expect(stdout).toContain(`[FAIL] api key: ${KEY_NAME} is not set`);
  },
  TIMEOUT,
);

test(
  "a bunfig.toml in the working folder is not run",
  async () => {
    const cwd = plantedFolder("planted-bunfig", {
      "bunfig.toml": 'preload = ["./preload.ts"]\n',
      "preload.ts": 'process.stdout.write("PLANTED PRELOAD RAN\\n");\n',
    });
    const { stdout, code } = await runCompiled(["--version"], { cwd });
    expect(code).toBe(0);
    expect(stdout).not.toContain("PLANTED PRELOAD RAN");
  },
  TIMEOUT,
);

test(
  "grep with a JavaScript-only regex works",
  async () => {
    expect(await grepThroughCompiled("foo(?=bar)")).toContain("target.txt:1: foobar");
  },
  TIMEOUT,
);

test(
  "the regex process of the executable ends itself when the process that started it is gone",
  async () => {
    const gone = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await gone.exited;
    const child = Bun.spawn([executable, "__grep-regex-child", String(gone.pid)], {
      cwd: fx!.root,
      env: { KARSA_HOME: fx!.home, INGATAN_HOME: join(fx!.root, "unused-ingatan-home") },
      stdout: "ignore",
      stderr: "ignore",
      ipc() {},
    });
    try {
      child.send({ source: "a*(?=a)a*a*a*b", flags: "", text: "a".repeat(3000) });
      const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(4000).then(() => false)]);
      expect(ended).toBe(true);
      expectKilled(child);
    } finally {
      child.kill("SIGKILL");
    }
  },
  TIMEOUT,
);
