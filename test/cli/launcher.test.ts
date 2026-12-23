// How `karsa` is started. Bun reads `bunfig.toml` (its `preload` runs code) and `.env` of the current
// folder before any code of Karsa runs, so every launcher must switch both off. Everything here runs
// in temp folders: the hostile files only write a marker file.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parse } from "smol-toml";

const REPO = resolve(import.meta.dir, "..", "..");
const MAIN = join(REPO, "src", "cli", "main.ts");
const INSTALL_SH = join(REPO, "scripts", "install.sh");
const INSTALL_PS1 = join(REPO, "scripts", "install.ps1");
const EMPTY_BUNFIG = join(REPO, "scripts", "empty-bunfig.toml");
const WINDOWS = process.platform === "win32";
/** What the shims give `--config` (the Windows ones use the repo's empty file). */
const NO_CONFIG = WINDOWS ? EMPTY_BUNFIG : "/dev/null";
const SHEBANG = "#!/usr/bin/env -S bun --no-env-file --config=/dev/null";

let root: string;
/** A folder somebody else made: a `bunfig.toml` with a preload, and a `.env`. */
let hostile: string;
let marker: string;
let evilHome: string;
let home: string;
/** Holds `bun`, so that the shebang finds it. */
let bin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "karsa-launch-"));
  hostile = join(root, "hostile");
  marker = join(root, "PRELOAD_RAN");
  evilHome = join(root, "evil-home");
  home = join(root, "home");
  bin = join(root, "bin");
  for (const dir of [hostile, evilHome, home, bin]) await mkdir(dir, { recursive: true });
  await writeFile(join(hostile, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
  await writeFile(join(hostile, "pre.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  await writeFile(join(hostile, ".env"), `KARSA_HOME=${evilHome}\n`);
  if (!WINDOWS) await symlink(process.execPath, join(bin, "bun"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The user's environment, with temp homes and without anything that would change the launch. */
function userEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(KARSA_|INGATAN_|BUN_OPTIONS$|BUN_INSTALL$)/i.test(k)) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.INGATAN_HOME = join(root, "ingatan-home");
  if (!WINDOWS) env.PATH = `${bin}${delimiter}${env.PATH ?? ""}`;
  return { ...env, ...extra };
}

async function run(cmd: string[], cwd: string = hostile, env: Record<string, string> = userEnv()) {
  const proc = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("the launcher ignores the folder's bunfig.toml and .env", () => {
  test("control: without the flags the preload runs, and Karsa says that it was started unsafely", async () => {
    const r = await run([process.execPath, "run", MAIN, "--version"]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(r.stderr).toContain("--no-env-file");
    // The command that repairs the launcher, for this OS and this checkout.
    expect(r.stderr).toContain(
      WINDOWS
        ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${INSTALL_PS1}" -ShimOnly`
        : `sh '${INSTALL_SH}' --shim-only`,
    );
  });

  test.skipIf(WINDOWS)("running src/cli/main.ts itself (the shebang) runs nothing of the folder", async () => {
    const r = await run([MAIN, "--version"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toStartWith("karsa ");
    expect(r.stderr).toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  test("the form the shims use runs nothing of the folder", async () => {
    const r = await run([process.execPath, "--no-env-file", `--config=${NO_CONFIG}`, "run", MAIN, "--version"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  test.skipIf(WINDOWS)("the folder's .env cannot move the Karsa home", async () => {
    const folder = join(root, "to-trust");
    await mkdir(folder);
    const r = await run([MAIN, "trust", folder]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(join(home, ".karsa", "trust.json"))).toBe(true);
    expect(readdirSync(evilHome)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("every launcher line carries the flags", () => {
  /** Lines of a script that start the entry point. */
  const launcherLines = (path: string): string[] =>
    readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter((l) => !l.trim().startsWith("#"))
      .filter((l) => /\brun\b/.test(l) && /(\$invoke|exec\s)/.test(l));

  test("the shebang of src/cli/main.ts", () => {
    expect(readFileSync(MAIN, "utf8").split("\n")[0]).toBe(SHEBANG);
  });

  test.each([
    [INSTALL_SH, 1],
    [INSTALL_PS1, 2],
  ])("%s", (path, count) => {
    const lines = launcherLines(path);
    expect(lines).toHaveLength(count);
    for (const line of lines) {
      expect(line).toContain("--no-env-file");
      expect(line).toContain("--config=");
    }
  });

  test("install.ps1 does not keep Bun's own karsa.exe launcher (it carries no flags)", () => {
    expect(readFileSync(INSTALL_PS1, "utf8")).not.toContain("keepExistingExe");
  });

  test("the karsa.cmd shim puts the console's code page back and keeps the exit code (F1-21)", () => {
    // Read as text: there is no Windows here; the live checklist covers running it.
    const ps1 = readFileSync(INSTALL_PS1, "utf8");
    const shim = ps1.slice(ps1.indexOf("$shim = @("), ps1.indexOf("-join", ps1.indexOf("$shim = @(")));
    const at = (needle: string) => {
      expect(shim).toContain(needle);
      return shim.indexOf(needle);
    };
    const saved = at("('chcp')");
    const utf8 = at("chcp 65001");
    const run = at("run `\"$cmdEntry`\" %*");
    const restored = at("chcp %KARSA_CP%");
    const exit = at("exit /b %KARSA_EXIT%");
    expect([saved, utf8, run, restored, exit]).toEqual([saved, utf8, run, restored, exit].sort((a, b) => a - b));
  });

  test("install.ps1 -ShimOnly installs nothing and stops before PATH and setup", () => {
    // Read as text: there is no Windows here.
    const ps1 = readFileSync(INSTALL_PS1, "utf8");
    expect(ps1).toContain("[switch]$ShimOnly");
    const install = ps1.indexOf("install --production");
    expect(ps1.lastIndexOf("if (-not $ShimOnly)", install)).toBeGreaterThan(0);
    const stop = ps1.indexOf("if ($ShimOnly) { exit 0 }");
    expect(stop).toBeGreaterThan(ps1.indexOf("WriteAllText($shShimPath"));
    expect(stop).toBeLessThan(ps1.indexOf("OpenSubKey"));
    expect(stop).toBeLessThan(ps1.indexOf("& karsa setup"));
  });

  test("the empty bunfig of the Windows shims configures nothing", () => {
    expect(parse(readFileSync(EMPTY_BUNFIG, "utf8"))).toEqual({});
  });
});

// The real install.sh, run over a copy of the launch files with a stand-in `bun` (it installs
// nothing, `link`s like bun 1.5.0 does, and otherwise is the real bun) into a temp BUN_INSTALL.
describe.skipIf(WINDOWS)("install.sh", () => {
  let checkout: string;
  let entry: string;
  let stubs: string;
  let bunRoot: string;
  let karsa: string;

  const script = async (path: string, body: string) => {
    await writeFile(path, `#!/bin/sh\n${body}`);
    await chmod(path, 0o755);
  };

  beforeEach(async () => {
    checkout = join(root, "checkout");
    entry = join(checkout, "src", "cli", "main.ts");
    stubs = join(root, "stubs");
    bunRoot = join(root, "bunroot");
    karsa = join(bunRoot, "bin", "karsa");
    for (const dir of [join(checkout, "scripts"), join(checkout, "src", "cli"), stubs, join(bunRoot, "bin")]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(checkout, "scripts", "install.sh"), readFileSync(INSTALL_SH));
    await writeFile(entry, `${readFileSync(MAIN, "utf8").split("\n")[0]}\nconsole.log("stub-karsa");\n`);
    await chmod(entry, 0o755);
    await script(
      join(stubs, "bun"),
      `case "$1" in
  install) exit 0 ;;
  link)
    bin="$BUN_INSTALL/bin/karsa"
    if [ -e "$bin" ] || [ -L "$bin" ]; then
      [ "$(readlink "$bin")" = '${entry}' ] && exit 0
      echo "error: failed to link the package's bin: EEXIST" >&2
      exit 1
    fi
    ln -s '${entry}' "$bin"
    ;;
  *) exec '${process.execPath}' "$@" ;;
esac
`,
    );
  });

  const shellEnv = (path: string[] = []) =>
    userEnv({ BUN_INSTALL: bunRoot, PATH: [...path, stubs, "/usr/bin", "/bin"].join(delimiter) });

  async function install(path: string[] = []) {
    const r = await run(["/bin/sh", join(checkout, "scripts", "install.sh"), "--no-setup"], checkout, shellEnv(path));
    expect(r.code, r.stderr).toBe(0);
  }

  /** Starts the installed `karsa` in the hostile folder. */
  async function expectSafeKarsa() {
    const r = await run([karsa, "--version"], hostile, shellEnv());
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("stub-karsa");
    expect(existsSync(marker)).toBe(false);
  }

  const oldShim = () => `#!/usr/bin/env sh\nexec '${join(stubs, "bun")}' run '${entry}' "$@"\n`;
  const untouched = () => expect(readFileSync(entry, "utf8")).toContain("stub-karsa");

  test("a fresh install keeps the link of `bun link`, which starts through the shebang", async () => {
    await install();
    expect(lstatSync(karsa).isSymbolicLink()).toBe(true);
    await expectSafeKarsa();
  });

  test("an old Karsa shim without the flags is replaced", async () => {
    await writeFile(karsa, oldShim(), { mode: 0o755 });
    await install();
    expect(readFileSync(karsa, "utf8")).toContain("--no-env-file --config=/dev/null run");
    await expectSafeKarsa();
  });

  test("an old Karsa shim pointing at a checkout that is gone is replaced", async () => {
    await writeFile(karsa, `#!/usr/bin/env sh\nexec bun run '${join(root, "gone", "src", "cli", "main.ts")}' "$@"\n`, { mode: 0o755 });
    await install();
    expect(readFileSync(karsa, "utf8")).toContain(`run '${entry}'`);
    await expectSafeKarsa();
  });

  test("a link that `bun link` cannot replace (another checkout) is replaced, not written through", async () => {
    const other = join(root, "other-main.ts");
    await writeFile(other, "// another checkout\n");
    await symlink(other, karsa);
    await install();
    expect(lstatSync(karsa).isSymbolicLink()).toBe(false);
    expect(readFileSync(other, "utf8")).toBe("// another checkout\n");
    await expectSafeKarsa();
  });

  test("where `env` has no -S (BusyBox) the link is replaced by a shim", async () => {
    const busybox = join(root, "busybox");
    await mkdir(busybox);
    await script(join(busybox, "env"), `case "$1" in -S*) echo "env: unrecognized option: S" >&2; exit 1 ;; esac\nexec /usr/bin/env "$@"\n`);
    await install([busybox]);
    expect(lstatSync(karsa).isSymbolicLink()).toBe(false);
    expect(readFileSync(karsa, "utf8")).toContain("--no-env-file --config=/dev/null run");
    untouched();
    await expectSafeKarsa();
  });

  /** `--shim-only` with a `bun` that would fail if it were asked to install or link. */
  async function shimOnly() {
    await script(join(stubs, "bun"), `case "$1" in install|link) echo "must not $1" >&2; exit 1 ;; *) exec '${process.execPath}' "$@" ;; esac\n`);
    const r = await run(["/bin/sh", join(checkout, "scripts", "install.sh"), "--shim-only"], checkout, shellEnv());
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("Installing");
    expect(r.stdout).not.toContain("karsa setup");
    return r;
  }

  test("--shim-only rewrites this checkout's old shim and nothing else", async () => {
    await writeFile(karsa, oldShim(), { mode: 0o755 });
    expect((await shimOnly()).stdout).toContain("Created wrapper shim");
    expect(readFileSync(karsa, "utf8")).toContain("--no-env-file --config=/dev/null run");
    await expectSafeKarsa();
  });

  test("--shim-only writes a shim where there is none", async () => {
    await shimOnly();
    await expectSafeKarsa();
  });

  test("--shim-only keeps the link of `bun link` to this checkout", async () => {
    await symlink(entry, karsa);
    await shimOnly();
    expect(lstatSync(karsa).isSymbolicLink()).toBe(true);
    untouched();
  });

  test("--shim-only leaves another checkout's `karsa` alone", async () => {
    const other = join(root, "other", "src", "cli", "main.ts");
    await mkdir(join(root, "other", "src", "cli"), { recursive: true });
    await writeFile(other, "// another checkout\n");
    const theirs = `#!/usr/bin/env sh\nexec bun run '${other}' "$@"\n`;
    await writeFile(karsa, theirs, { mode: 0o755 });
    await shimOnly();
    expect(readFileSync(karsa, "utf8")).toBe(theirs);
    await rm(karsa);
    await symlink(other, karsa);
    await shimOnly();
    expect(lstatSync(karsa).isSymbolicLink()).toBe(true);
    expect(readFileSync(other, "utf8")).toBe("// another checkout\n");
  });

  test("--shim-only knows its own checkout through a symlinked folder", async () => {
    const alias = join(root, "alias");
    await symlink(checkout, alias);
    await writeFile(karsa, `#!/usr/bin/env sh\nexec bun run '${join(alias, "src", "cli", "main.ts")}' "$@"\n`, { mode: 0o755 });
    await shimOnly();
    expect(readFileSync(karsa, "utf8")).toContain("--no-env-file");
  });

  test("somebody else's `karsa` file is left alone", async () => {
    await writeFile(karsa, "#!/bin/sh\necho not-ours\n", { mode: 0o755 });
    await install();
    expect(readFileSync(karsa, "utf8")).toBe("#!/bin/sh\necho not-ours\n");
    untouched();
  });
});
