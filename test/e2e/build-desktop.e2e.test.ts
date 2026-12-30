// scripts/build-desktop.sh, run in a throwaway repo where the engine, Blood, codesign and hdiutil are
// stand-ins and `mv` can be told to fail: what is left in dist/ when something goes wrong, and which
// `blood` is run. Nothing is compiled and the real repo's dist/ is not touched.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./karsa-process";

// The script builds on Apple Silicon only, with macOS's own plutil, xattr and stat.
const here = process.platform === "darwin" && process.arch === "arm64";

/** Writes an executable `#!/bin/sh` script. */
function program(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** Writes a program of this body at the path after `-o`, as `blood build` does. */
const BLOOD_STUB = `while [ $# -gt 0 ]; do [ "$1" = -o ] && { printf 'new' > "$2"; chmod 755 "$2"; }; shift; done`;

const NOTICES = ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"];

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "karsa-build-desktop-")));
  const macos = join(root, "repo", "blood", "karsa_desktop", "macos");
  for (const dir of [macos, join(root, "repo", "scripts"), join(root, "tools")]) mkdirSync(dir, { recursive: true });
  for (const name of ["build-desktop.sh", "copy-notices.sh"]) copyFileSync(join(REPO_ROOT, "scripts", name), join(root, "repo", "scripts", name));
  for (const name of NOTICES) writeFileSync(join(root, "repo", name), `Karsa's ${name}`);
  copyFileSync(join(REPO_ROOT, "blood", "karsa_desktop", "macos", "Info.plist"), join(macos, "Info.plist"));
  writeFileSync(join(macos, "icon.icns"), "icon");
  program(join(root, "repo", "scripts", "build-engine.sh"), `printf engine > "$1"; chmod 755 "$1"`);
  const tools = join(root, "tools");
  program(join(tools, "blood"), BLOOD_STUB);
  for (const name of ["THIRD-PARTY-NOTICES.md", "UNICODE-LICENSE.txt"]) writeFileSync(join(tools, name), `Blood's ${name}`);
  program(join(tools, "bun"), "exit 0");
  program(join(tools, "codesign"), "exit 0");
  program(join(tools, "hdiutil"), `[ "$1" = create ] || exit 0\nfor out; do :; done\nprintf new > "$out"`);
  // FAIL_MV=app: the new app cannot be moved into dist/. FAIL_MV=dmg: the new image cannot.
  program(
    join(tools, "mv"),
    `from=; for word; do case "$word" in -*) ;; *) from=\${from:-$word}; to=$word ;; esac; done
case "$FAIL_MV:$from:$to" in
  app:*/image/Karsa.app:*/dist/Karsa.app | dmg:*.dmg:*/dist/*.dmg) echo "mv: refused by the test" >&2; exit 1 ;;
esac
exec /bin/mv "$@"`,
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const dist = (...path: string[]) => join(root, "repo", "dist", ...path);
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const inDist = () => (existsSync(dist()) ? readdirSync(dist()).sort() : []);

function build(env: Record<string, string> = {}) {
  const run = Bun.spawnSync(["/bin/sh", join(root, "repo", "scripts", "build-desktop.sh")], {
    cwd: root,
    env: { PATH: `${join(root, "tools")}:/usr/bin:/bin`, HOME: root, TMPDIR: root, BLOOD: join(root, "tools", "blood"), ...env },
  });
  return { code: run.exitCode, out: `${run.stdout}${run.stderr}` };
}

/** What an earlier, good build left. */
function earlierBuild(): void {
  mkdirSync(dist("Karsa.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(dist("Karsa.app", "Contents", "MacOS", "Karsa"), "old");
  writeFileSync(dist("Karsa-0.1.0.dmg"), "old");
}

const built = () => ({ app: read(dist("Karsa.app", "Contents", "MacOS", "Karsa")), dmg: read(dist("Karsa-0.1.0.dmg")) });

describe.skipIf(!here)("scripts/build-desktop.sh", () => {
  test("replaces the earlier app and image, and leaves nothing else in dist/", () => {
    earlierBuild();
    const run = build();
    expect(run.code, run.out).toBe(0);
    expect(built()).toEqual({ app: "new", dmg: "new" });
    expect(inDist()).toEqual(["Karsa-0.1.0.dmg", "Karsa.app"]);
  });

  test("the app has the licence files, with those of the Blood that built it", () => {
    const run = build();
    expect(run.code, run.out).toBe(0);
    const resource = (name: string) => read(dist("Karsa.app", "Contents", "Resources", name));
    for (const name of NOTICES) expect(resource(name)).toBe(`Karsa's ${name}`);
    expect(resource("Blood-THIRD-PARTY-NOTICES.md")).toBe("Blood's THIRD-PARTY-NOTICES.md");
    expect(resource("UNICODE-LICENSE.txt")).toBe("Blood's UNICODE-LICENSE.txt");
  });

  test("a missing licence file stops the build before the engine is built", () => {
    rmSync(join(root, "repo", "THIRD_PARTY_NOTICES.md"));
    earlierBuild();
    const run = build();
    expect(run.code, run.out).not.toBe(0);
    expect(run.out).toContain('FAILED at step "add the licence files"');
    expect(run.out).toContain("THIRD_PARTY_NOTICES.md");
    expect(run.out).not.toContain("build the engine");
    expect(built()).toEqual({ app: "old", dmg: "old" });
  });

  test.each(["app", "dmg"])("the new %s cannot be moved in: the earlier app and image both stay", (what) => {
    earlierBuild();
    const run = build({ FAIL_MV: what });
    expect(run.code, run.out).not.toBe(0);
    expect(run.out).toContain('FAILED at step "move to dist/"');
    expect(built()).toEqual({ app: "old", dmg: "old" });
    expect(inDist()).toEqual(["Karsa-0.1.0.dmg", "Karsa.app"]);
  });

  test("the image cannot be moved in and there was no app before: no app is left beside the old image", () => {
    mkdirSync(dist(), { recursive: true });
    writeFileSync(dist("Karsa-0.1.0.dmg"), "old");
    const run = build({ FAIL_MV: "dmg" });
    expect(run.code, run.out).not.toBe(0);
    expect(inDist()).toEqual(["Karsa-0.1.0.dmg"]);
  });

  test("a relative BLOOD is the one in the folder the script is run from", () => {
    const run = build({ BLOOD: "tools/blood" });
    expect(run.code, run.out).toBe(0);
    expect(built().app).toBe("new");
  });
});
