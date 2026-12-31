import { describe, expect, test } from "bun:test";
import { engineProgram } from "../../src/cli/engine/stdio-proc";

describe("the program of an external engine", () => {
  test("a batch file is started by its name on Windows, with its folder first on the PATH", () => {
    const env = { Path: "C:\\Windows", KEY: "x" };
    expect(engineProgram("C:\\Users\\me\\npm\\npx.cmd", env, "win32")).toEqual({ command: "npx", env: { Path: "C:\\Users\\me\\npm;C:\\Windows", KEY: "x" } });
    expect(engineProgram("D:/tools/Claude.BAT", {}, "win32")).toEqual({ command: "Claude", env: { PATH: "D:/tools" } });
    expect(engineProgram("npx.cmd", env, "win32")).toEqual({ command: "npx", env });
    expect(env.Path).toBe("C:\\Windows"); // the caller's own is left alone
  });

  test("anything else is started as configured", () => {
    const env = { PATH: "/usr/bin" };
    for (const [command, platform] of [["npx", "win32"], ["C:\\x\\claude.exe", "win32"], ["/opt/npx.cmd", "linux"], ["npx", "darwin"]] as const) {
      expect(engineProgram(command, env, platform)).toEqual({ command, env });
    }
  });
});
