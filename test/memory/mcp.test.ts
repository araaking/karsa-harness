import { describe, expect, test } from "bun:test";
import { connectMcp } from "../../src/memory/ingatan/mcp";

describe("connectMcp failures explain themselves", () => {
  test("includes the server stderr tail when the server dies during start", async () => {
    // Not ingatan: a throwaway process that writes a config-style error and exits.
    await expect(
      connectMcp({
        command: process.execPath,
        args: ["-e", "console.error('business is not set in config'); process.exit(1)"],
        cwd: process.cwd(),
        startTimeoutMs: 15_000,
      }),
    ).rejects.toThrow(/business is not set in config/);
  }, 30_000);
});
