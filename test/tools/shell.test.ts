import { describe, expect, test } from "bun:test";
import { isShFallback, isWslLauncher, resolveShell, SH_FALLBACK_WARNING, ShellNotFoundError } from "../../src/tools/shell";

const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const winEnv = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
};

function win(existing: string[], which: Record<string, string> = {}) {
  const set = new Set(existing.map((p) => p.toLowerCase()));
  return {
    platform: "win32",
    env: winEnv,
    exists: (p: string) => set.has(p.toLowerCase()),
    which: (n: string) => which[n],
  };
}

describe("resolveShell on Windows", () => {
  test("explicit shellPath wins", () => {
    const custom = "D:\\tools\\bash.exe";
    expect(resolveShell({ ...win([custom, GIT_BASH]), shellPath: custom })).toBe(custom);
  });

  test("explicit shellPath that does not exist fails", () => {
    expect(() => resolveShell({ ...win([GIT_BASH]), shellPath: "D:\\nope\\bash.exe" })).toThrow(/not found/);
  });

  test("explicit WSL launcher is refused", () => {
    const wsl = "C:\\Windows\\System32\\bash.exe";
    expect(() => resolveShell({ ...win([wsl]), shellPath: wsl })).toThrow(/WSL/);
  });

  test("picks Git Bash under ProgramFiles", () => {
    expect(resolveShell(win([GIT_BASH]))).toBe(GIT_BASH);
  });

  test("falls back to the x86 and the per-user install", () => {
    const x86 = "C:\\Program Files (x86)\\Git\\bin\\bash.exe";
    expect(resolveShell(win([x86]))).toBe(x86);
    const local = "C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    expect(resolveShell(win([local]))).toBe(local);
  });

  test("derives from git.exe on PATH", () => {
    const bash = "E:\\apps\\Git\\bin\\bash.exe";
    expect(resolveShell(win([bash], { "git.exe": "E:\\apps\\Git\\cmd\\git.exe" }))).toBe(bash);
    expect(resolveShell(win([bash], { "git.exe": "E:\\apps\\Git\\mingw64\\bin\\git.exe" }))).toBe(bash);
  });

  test("never picks System32 or WindowsApps bash even when it is the only one", () => {
    const sys = "C:\\Windows\\System32\\bash.exe";
    const apps = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
    expect(() => resolveShell(win([sys, apps], { bash: sys, "bash.exe": apps }))).toThrow(ShellNotFoundError);
  });

  test("fails clearly when nothing exists", () => {
    let message = "";
    try {
      resolveShell(win([]));
    } catch (e) {
      expect(e).toBeInstanceOf(ShellNotFoundError);
      message = (e as Error).message;
    }
    expect(message).toContain("Install Git for Windows");
    expect(message).toContain("shell path");
  });
});

describe("resolveShell on other platforms", () => {
  const posix = (existing: string[], which: Record<string, string> = {}) => ({
    platform: "linux",
    env: {},
    exists: (p: string) => existing.includes(p),
    which: (n: string) => which[n],
  });

  test("prefers /bin/bash, then bash on PATH, then /bin/sh", () => {
    expect(resolveShell(posix(["/bin/bash", "/bin/sh"]))).toBe("/bin/bash");
    expect(resolveShell(posix(["/bin/sh"], { bash: "/opt/bin/bash" }))).toBe("/opt/bin/bash");
    expect(resolveShell(posix(["/bin/sh"]))).toBe("/bin/sh");
  });

  test("fails when there is no shell", () => {
    expect(() => resolveShell(posix([]))).toThrow(/No shell found/);
  });
});

describe("bash.shell as a bare name (BUG-41)", () => {
  const posix = (existing: string[], which: Record<string, string> = {}) => ({
    platform: "linux",
    env: {},
    exists: (p: string) => existing.includes(p),
    which: (n: string) => which[n],
  });

  test("a bare name is resolved on PATH, not relative to the working folder", () => {
    expect(resolveShell({ ...posix(["/usr/bin/zsh"], { zsh: "/usr/bin/zsh" }), shellPath: "zsh" })).toBe("/usr/bin/zsh");
  });

  test("a bare name that is not on PATH is an actionable error", () => {
    expect(() => resolveShell({ ...posix([], {}), shellPath: "zsh" })).toThrow(/not found on PATH: zsh/);
  });

  test("a path is still checked as a path", () => {
    expect(() => resolveShell({ ...posix([]), shellPath: "/opt/zsh" })).toThrow(/Configured shell not found: \/opt\/zsh/);
    expect(resolveShell({ ...posix(["/opt/zsh"]), shellPath: "/opt/zsh" })).toBe("/opt/zsh");
  });

  test("on Windows a bare name also goes through PATH, and a WSL launcher found that way is refused", () => {
    const wsl = "C:\\Windows\\System32\\bash.exe";
    const win = { platform: "win32", env: {}, exists: (p: string) => p === wsl, which: (n: string) => (n === "bash" ? wsl : undefined) };
    expect(() => resolveShell({ ...win, shellPath: "bash" })).toThrow(/WSL/);
  });

  test("falling back to /bin/sh warns; finding bash does not", () => {
    const warnings: string[] = [];
    expect(resolveShell({ ...posix(["/bin/sh"]), onWarn: (m) => warnings.push(m) })).toBe("/bin/sh");
    expect(warnings).toEqual([SH_FALLBACK_WARNING]);
    resolveShell({ ...posix(["/bin/bash", "/bin/sh"]), onWarn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
  });

  test("isShFallback", () => {
    expect(isShFallback("/bin/sh")).toBe(true);
    expect(isShFallback("/usr/bin/sh")).toBe(true);
    expect(isShFallback("/bin/bash")).toBe(false);
    expect(isShFallback("C:\\Program Files\\Git\\bin\\bash.exe")).toBe(false);
  });
});

test("isWslLauncher", () => {
  expect(isWslLauncher("C:\\Windows\\System32\\bash.exe")).toBe(true);
  expect(isWslLauncher("c:/windows/system32/BASH.EXE")).toBe(true);
  expect(isWslLauncher("C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe")).toBe(true);
  expect(isWslLauncher("C:\\Program Files\\Git\\bin\\bash.exe")).toBe(false);
});

test.skipIf(process.platform !== "win32")("real machine: resolves to a Git Bash, not WSL", () => {
  expect(resolveShell().toLowerCase()).toMatch(/git\\bin\\bash\.exe$/);
});
