import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile, atomicWriteFileSync, writePrivateFile } from "../../src/shared/atomic-file";

const posix = process.platform !== "win32";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "karsa-atomic-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const mode = (p: string) => statSync(p).mode & 0o777;

describe("atomic file writes", () => {
  test("both variants replace the content and leave no temp file", async () => {
    const f = join(dir, "a.json");
    await atomicWriteFile(f, "one");
    atomicWriteFileSync(f, "two");
    expect(readFileSync(f, "utf8")).toBe("two");
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });

  test("a failed rename keeps the old file and removes the temp file", async () => {
    const f = join(dir, "a.json");
    writeFileSync(f, "old");
    const failing = atomicWriteFile(f, "new", { rename: () => Promise.reject(new Error("no")) });
    await expect(failing).rejects.toThrow("no");
    expect(readFileSync(f, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });

  test("the synchronous writer retries a rename that Windows refuses for a moment, and only there", () => {
    const f = join(dir, "a.json");
    writeFileSync(f, "old");
    let calls = 0;
    const refusing = (times: number) => (from: string, to: string) => {
      if (++calls <= times) throw Object.assign(new Error("busy"), { code: "EPERM" });
      renameSync(from, to);
    };
    atomicWriteFileSync(f, "new", { platform: "win32", rename: refusing(2) });
    expect([calls, readFileSync(f, "utf8")]).toEqual([3, "new"]);
    calls = 0;
    expect(() => atomicWriteFileSync(f, "newer", { platform: "linux", rename: refusing(1) })).toThrow("busy");
    calls = 0;
    expect(() => atomicWriteFileSync(f, "newer", { platform: "win32", rename: refusing(99) })).toThrow("busy");
    expect([calls, readFileSync(f, "utf8"), readdirSync(dir)]).toEqual([6, "new", ["a.json"]]);
  });

  test.skipIf(!posix)("an existing file keeps its mode unless forceMode is set", () => {
    const f = join(dir, "a.json");
    writeFileSync(f, "old");
    chmodSync(f, 0o644);
    atomicWriteFileSync(f, "x", { mode: 0o600 });
    expect(mode(f)).toBe(0o644);
    atomicWriteFileSync(f, "x", { mode: 0o600, forceMode: true });
    expect(mode(f)).toBe(0o600);
  });

  test.skipIf(!posix)("writePrivateFile creates the folder and tightens a loose file", async () => {
    const f = join(dir, "home", ".env");
    await writePrivateFile(f, "A=1\n");
    expect([mode(join(dir, "home")), mode(f)]).toEqual([0o700, 0o600]);
    chmodSync(f, 0o644);
    await writePrivateFile(f, "A=2\n");
    expect(mode(f)).toBe(0o600);
  });

  test.skipIf(!posix)("a symlink is written through and stays a link", async () => {
    const real = join(dir, "real.toml");
    const link = join(dir, "link.toml");
    writeFileSync(real, "old");
    symlinkSync(real, link);
    await atomicWriteFile(link, "new");
    atomicWriteFileSync(link, "newer");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("newer");
    expect(existsSync(link)).toBe(true);
  });
});
