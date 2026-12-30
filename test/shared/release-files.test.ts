// The files that say what a build is made of: the pinned Bun and actions, the record of the WebAssembly
// kernels, and the licence notices. Nothing here needs Blood or the network.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { posixOnly } from "../support/platform";

const ROOT = resolve(import.meta.dir, "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8").replaceAll("\r\n", "\n");
const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };

describe("the kernels are the ones recorded in blood/kernels.sha256", () => {
  const recorded = read("blood/kernels.sha256")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split("  ") as [hash: string, file: string]);
  const sha256 = (file: string): string => {
    // A checkout from before .gitattributes may still have CRLF line ends.
    const bytes = file.endsWith(".wasm") ? readFileSync(join(ROOT, file)) : read(file);
    return createHash("sha256").update(bytes).digest("hex");
  };

  test("a changed source needs a rebuild, and a kernel changes only by one: sh scripts/build-kernels.sh", () => {
    expect(recorded.filter(([hash, file]) => !existsSync(join(ROOT, file)) || sha256(file) !== hash).map(([, file]) => file)).toEqual([]);
  });

  test("every kernel and every source of one is recorded", () => {
    const folders = readdirSync(join(ROOT, "blood")).filter((name) => existsSync(join(ROOT, "blood", name, `${name}.wasm`)));
    expect(folders.length).toBeGreaterThan(0);
    const files = folders.flatMap((name) =>
      readdirSync(join(ROOT, "blood", name))
        .filter((file) => file === `${name}.wasm` || file === "package.lock" || (file.endsWith(".blood") && !file.endsWith("_tests.blood")))
        .map((file) => `blood/${name}/${file}`),
    );
    expect(recorded.map(([, file]) => file).sort()).toEqual(files.sort());
  });
});

describe("THIRD_PARTY_NOTICES.md", () => {
  const notices = read("THIRD_PARTY_NOTICES.md");
  /** `name -> [version, licence]` of the npm table under this sentence. */
  const table = (after: string): Record<string, [string, string]> => {
    const rows = notices.slice(notices.indexOf(after)).split("\n\n")[1]!.split("\n").slice(2);
    return Object.fromEntries(rows.map((row) => row.split("|").map((cell) => cell.trim())).map((c) => [c[1]!.replaceAll("`", ""), [c[2]!, c[3]!]]));
  };
  // bun.lock is JSON with trailing commas.
  const locked = JSON.parse(read("bun.lock").replace(/,(\s*[}\]])/g, "$1")).packages as Record<string, [string, string, { dependencies?: Record<string, string> }]>;
  const installed = (name: string): [string, string] => {
    const { license } = JSON.parse(readFileSync(join(ROOT, "node_modules", name, "package.json"), "utf8")) as { license: string };
    return [locked[name]![0].slice(name.length + 1), license];
  };
  const withWhatTheyBring = (names: string[]): string[] => {
    const all = new Set(names);
    // A Set visits what is added while it is walked.
    for (const name of all) for (const next of Object.keys(locked[name]![2].dependencies ?? {})) all.add(next);
    return [...all];
  };
  const expected = (names: string[]) => Object.fromEntries(names.map((name) => [name, installed(name)]));

  test("names every package used at run time, with its version and licence", () => {
    expect(table("Used at run time")).toEqual(expected(withWhatTheyBring(Object.keys(pkg.dependencies))));
  });

  test("names every development dependency", () => {
    expect(table("Used only to develop Karsa")).toEqual(expected(Object.keys(pkg.devDependencies)));
  });

  test("has the licence text of every package used at run time", () => {
    const headings = notices.split("\n").filter((line) => line.startsWith("### ")).join("\n");
    for (const name of withWhatTheyBring(Object.keys(pkg.dependencies))) expect(headings).toContain(name);
  });

  test("is about the Bun the engine is built with, and names its LGPL parts", () => {
    const version = read(".bun-version").trim();
    expect(notices).toContain(`## Bun ${version}\n`);
    expect(notices).toContain(`## LICENSE.md of Bun ${version}\n`);
    expect(notices).toMatch(/\| JavaScriptCore and WebKit .*\| LGPL-2 \|/);
    expect(notices).toMatch(/\| TinyCC .*\| LGPL-2\.1 \|/);
  });
});

describe(".github/workflows", () => {
  const workflows = readdirSync(join(ROOT, ".github", "workflows")).map((name) => read(`.github/workflows/${name}`));

  test("every action is pinned to a commit, with its tag beside it", () => {
    const uses = workflows.flatMap((text) => text.match(/^\s*-?\s*uses:.*$/gm) ?? []);
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  test("Bun comes from .bun-version, and Blood is the one the kernels need", () => {
    expect(read(".bun-version")).toMatch(/^\d+\.\d+\.\d+\n$/);
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("bun-version-file: .bun-version");
    expect(ci).not.toMatch(/bun-version:/);
    const blood = /^BLOOD_VERSION=(.+)$/m.exec(read("scripts/build-kernels.sh"))![1]!;
    expect(ci).toContain(`/v${blood}/blood-${blood}-linux-x86_64.tar.gz`);
    const app = /toolchain: "(.+)"/.exec(read("blood/karsa_desktop/package.blood"))![1]!;
    expect(ci).toContain(`/v${app}/blood-${app}-linux-x86_64.tar.gz`);
  });
});

describe("the build scripts", () => {
  const scriptTest = posixOnly("the script is for macOS and Linux");
  const NAMES = ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"];
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "karsa-release-"));
    for (const name of ["repo/scripts", "blood", "app", "image", "bin"]) mkdirSync(join(dir, name), { recursive: true });
    for (const name of ["copy-notices.sh", "build-engine.sh"]) copyFileSync(join(ROOT, "scripts", name), join(dir, "repo", "scripts", name));
    for (const name of NAMES) copyFileSync(join(ROOT, name), join(dir, "repo", name));
    copyFileSync(join(ROOT, ".bun-version"), join(dir, "repo", ".bun-version"));
    for (const name of ["THIRD-PARTY-NOTICES.md", "UNICODE-LICENSE.txt"]) writeFileSync(join(dir, "blood", name), `Blood's ${name}`);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (script: string, args: string[], env: Record<string, string> = {}) => {
    const done = Bun.spawnSync(["sh", join(dir, "repo", "scripts", script), ...args], { cwd: dir, env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, ...env } });
    return { code: done.exitCode, err: done.stderr.toString() };
  };

  scriptTest("copy-notices.sh puts Karsa's notices, and those of the Blood given, into every folder", () => {
    expect(run("copy-notices.sh", ["--blood", join(dir, "blood"), join(dir, "app"), join(dir, "image")])).toEqual({ code: 0, err: "" });
    for (const folder of ["app", "image"]) {
      expect(readdirSync(join(dir, folder)).sort()).toEqual(["Blood-THIRD-PARTY-NOTICES.md", "UNICODE-LICENSE.txt", ...NAMES].sort());
      for (const name of NAMES) expect(readFileSync(join(dir, folder, name), "utf8")).toBe(readFileSync(join(ROOT, name), "utf8"));
      expect(readFileSync(join(dir, folder, "Blood-THIRD-PARTY-NOTICES.md"), "utf8")).toBe("Blood's THIRD-PARTY-NOTICES.md");
    }
  });

  scriptTest("copy-notices.sh fails, naming the file, when one is missing or empty, and copies nothing", () => {
    for (const file of [...NAMES.map((name) => join("repo", name)), join("blood", "THIRD-PARTY-NOTICES.md"), join("blood", "UNICODE-LICENSE.txt")]) {
      const text = readFileSync(join(dir, file), "utf8");
      for (const spoil of [() => rmSync(join(dir, file)), () => writeFileSync(join(dir, file), "")]) {
        spoil();
        const { code, err } = run("copy-notices.sh", ["--blood", join(dir, "blood"), join(dir, "app")]);
        expect([file, code, err.includes(join(dir, file))]).toEqual([file, 1, true]);
        expect(readdirSync(join(dir, "app"))).toEqual([]);
        writeFileSync(join(dir, file), text);
      }
    }
  });

  test("build-desktop.sh copies them into the app and the image before it signs", () => {
    const script = read("scripts/build-desktop.sh");
    const copy = script.indexOf('scripts/copy-notices.sh" --blood');
    expect(copy).toBeGreaterThan(0);
    expect(script.slice(copy).split("\n")[0]).toEndWith('"$APP/Contents/Resources" "$WORK/image"');
    expect(copy).toBeLessThan(script.indexOf("\ncodesign "));
  });

  scriptTest("build-engine.sh refuses another Bun than .bun-version, unless told otherwise", () => {
    // It says its version, and writes the file after --outfile.
    writeFileSync(join(dir, "bin", "bun"), `#!/bin/sh\n[ "$1" = --version ] && { echo "$FAKE_BUN"; exit; }\nfor out; do :; done\necho built > "$out"\n`);
    chmodSync(join(dir, "bin", "bun"), 0o755);
    const out = join(dir, "app", "engine");
    const refused = run("build-engine.sh", [out], { FAKE_BUN: "1.4.5" });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("found 1.4.5");
    expect(existsSync(out)).toBe(false);
    expect(run("build-engine.sh", [out], { FAKE_BUN: "1.4.5", KARSA_ANY_BUN: "1" })).toEqual({ code: 0, err: "" });
    rmSync(out);
    expect(run("build-engine.sh", [out], { FAKE_BUN: read(".bun-version").trim() })).toEqual({ code: 0, err: "" });
    expect(existsSync(out)).toBe(true);
  });
});
