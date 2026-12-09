import type { CliRunner } from "./cli-runner";

export interface EpisodeInput {
  userText: string;
  assistantText: string;
  sessionId: string;
}

export type EpisodeResult =
  | { ok: true; captured: boolean; episodeId: unknown; signal: unknown; reason?: string }
  | { ok: false; error: string };

export interface EpisodeDeps {
  runner: CliRunner;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

/** Runs `episode capture`. Failures are returned as values, never thrown. */
export async function captureEpisode(deps: EpisodeDeps, input: EpisodeInput): Promise<EpisodeResult> {
  try {
    const res = await deps.runner(
      deps.command,
      ["episode", "capture", "--stdin-json", "--quiet-unscoped", "--json"],
      {
        cwd: deps.cwd,
        env: deps.env,
        timeoutMs: deps.timeoutMs ?? 30_000,
        stdin: JSON.stringify({
          user_text: input.userText,
          assistant_text: input.assistantText,
          session_id: input.sessionId,
        }),
      },
    );
    if (res.code !== 0) {
      return { ok: false, error: `exit ${res.code}: ${res.stderr.trim() || res.stdout.trim()}` };
    }
    const parsed: unknown = JSON.parse(res.stdout.trim());
    if (typeof parsed !== "object" || parsed === null) return { ok: false, error: "unexpected output" };
    const p = parsed as Record<string, unknown>;
    return {
      ok: true,
      captured: p.captured === true,
      episodeId: p.episode_id ?? null,
      signal: p.signal ?? null,
      reason: typeof p.reason === "string" ? p.reason : undefined,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
