import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
