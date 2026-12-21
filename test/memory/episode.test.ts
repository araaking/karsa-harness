import { describe, expect, test } from "bun:test";
import type { CliRunner } from "../../src/memory/ingatan/cli-runner";
import { captureEpisode } from "../../src/memory/ingatan/episode";

// Assembled at runtime so secret scanners do not flag fake keys in the source.
const GH = "ghp" + "_abcdefghijklmnopqrstuvwxyz0123456789";

function recordingRunner(): { runner: CliRunner; stdins: string[] } {
  const stdins: string[] = [];
  const runner: CliRunner = async (_cmd, _args, options) => {
    stdins.push(options.stdin ?? "");
    return { code: 0, stdout: JSON.stringify({ captured: true, episode_id: "e1", signal: null }), stderr: "" };
  };
  return { runner, stdins };
}

describe("captureEpisode redacts before anything leaves the process", () => {
  test("user and assistant text are masked; the session id and ordinary text are kept", async () => {
    const { runner, stdins } = recordingRunner();
    const res = await captureEpisode(
      { runner, command: "ingatan", cwd: "/work" },
      {
        userText: `deploy with ${GH} and DATABASE_PASSWORD="s3cr3t pass" please`,
        assistantText: 'config says {"api_key": "abcd1234efgh5678", "host": "db.internal"} and password=hunter2-prod',
        sessionId: "sess-1",
      },
    );
    expect(res).toMatchObject({ ok: true, captured: true });
    expect(stdins).toHaveLength(1);
    const sent = JSON.parse(stdins[0]!) as { user_text: string; assistant_text: string; session_id: string };
    for (const leak of [GH, "s3cr3t", "abcd1234efgh5678", "hunter2-prod"]) {
      expect(stdins[0]!).not.toContain(leak);
    }
    expect(sent.user_text).toContain("deploy with");
    expect(sent.user_text).toContain("[REDACTED]");
    expect(sent.assistant_text).toContain("db.internal");
    expect(sent.session_id).toBe("sess-1");
  });

  test("text without secrets is sent unchanged", async () => {
    const { runner, stdins } = recordingRunner();
    await captureEpisode({ runner, command: "ingatan", cwd: "/work" }, { userText: "fix the login bug", assistantText: "done", sessionId: "s" });
    expect(JSON.parse(stdins[0]!)).toEqual({ user_text: "fix the login bug", assistant_text: "done", session_id: "s" });
  });
});
