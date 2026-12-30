import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ignoreProgramsInWorkingFolder } from "../../src/shared/runtime";

describe("programs in the working folder", () => {
  test("are taken out of the lookup on Windows, where they would come before PATH; a user's own value stays", () => {
    const env: Record<string, string | undefined> = {};
    ignoreProgramsInWorkingFolder(env, "win32");
    expect(env).toEqual({ NoDefaultCurrentDirectoryInExePath: "1" });
    const own = { NoDefaultCurrentDirectoryInExePath: "x" };
    ignoreProgramsInWorkingFolder(own, "win32");
    expect(own).toEqual({ NoDefaultCurrentDirectoryInExePath: "x" });
    for (const platform of ["linux", "darwin"]) {
      const other = {};
      ignoreProgramsInWorkingFolder(other, platform);
      expect(other).toEqual({});
    }
  });

  test("karsa does it before anything else runs", () => {
    const main = readFileSync(join(import.meta.dir, "../../src/cli/main.ts"), "utf8");
    const code = main.split("\n").filter((line) => line !== "" && !/^(?:import|\/\/|#!)/.test(line));
    expect(code[0]).toBe("ignoreProgramsInWorkingFolder(process.env, process.platform);");
  });
});
