import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isFolderTrusted,
  loadTrustedFolders,
  setFolderTrusted,
  trustKey,
} from "../../src/config/trust";
import { createProjectInstructionsProvider } from "../../src/prompt/project-instructions";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

describe("trust.json file mode", () => {
  test.skipIf(process.platform === "win32")("is written 0600", async () => {
    const { statSync } = await import("node:fs");
    setFolderTrusted(tmp.dir, tmp.dir, true, "linux");
    expect(statSync(join(tmp.dir, "trust.json")).mode & 0o777).toBe(0o600);
  });
});

describe("folder trust store", () => {
  test("grant, persist, revoke round-trip", () => {
    expect(isFolderTrusted(tmp.dir, tmp.dir)).toBe(false);
    setFolderTrusted(tmp.dir, tmp.dir, true, "linux");
    expect(isFolderTrusted(tmp.dir, tmp.dir, "linux")).toBe(true);
    expect(loadTrustedFolders(tmp.dir).has(trustKey(tmp.dir, "linux"))).toBe(true);
    setFolderTrusted(tmp.dir, tmp.dir, false, "linux");
    expect(isFolderTrusted(tmp.dir, tmp.dir, "linux")).toBe(false);
  });

  test("windows keys are case- and slash-insensitive", () => {
    expect(trustKey("C:\\Work\\App\\", "win32")).toBe(trustKey("c:/work/app", "win32"));
    setFolderTrusted(tmp.dir, "C:\\Work\\App", true, "win32");
    expect(isFolderTrusted(tmp.dir, "c:/work/app/", "win32")).toBe(true);
    expect(isFolderTrusted(tmp.dir, "c:/work/other", "win32")).toBe(false);
  });

  test("an untrusted folder's AGENTS.md is withheld by the provider", async () => {
    await writeFile(join(tmp.dir, "AGENTS.md"), "# Mine\n");
    const untrusted = createProjectInstructionsProvider({ cwd: tmp.dir, trusted: false });
    expect(await untrusted.blocks()).toEqual([]);
    const trusted = createProjectInstructionsProvider({ cwd: tmp.dir, trusted: true });
    expect((await trusted.blocks())[0]).toContain("# Mine");
  });

  test("project skills are not discovered when the project root is omitted", async () => {
    const { createSkills } = await import("../../src/skills");
    const proj = join(tmp.dir, "proj");
    await mkdir(join(proj, ".agents", "skills", "demo"), { recursive: true });
    await writeFile(join(proj, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\nBody\n");
    const userRoot = join(tmp.dir, "user-skills");
    const gated = createSkills({ userRoot, onWarning: () => {} });
    expect((await gated.list()).map((s) => s.name)).not.toContain("demo");
    const open = createSkills({ projectRoot: join(proj, ".agents", "skills"), userRoot, onWarning: () => {} });
    expect((await open.list()).map((s) => s.name)).toContain("demo");
  });

  test("trustKey preserves filesystem roots and refuses to overwrite corrupt trust.json", async () => {
    expect(trustKey("/", "linux")).toBe("/");
    expect(trustKey("c:\\", "win32")).toBe("c:/");
    await writeFile(join(tmp.dir, "trust.json"), "{corrupt json");
    expect(() => setFolderTrusted(tmp.dir, tmp.dir, true, "linux")).toThrow(/corrupt/i);
  });
});
