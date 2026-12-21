// `[notify]`: a terminal bell and/or a command when a long prompt ends or a question is waiting.
// The command gets its data in environment variables, never in the command line.

import type { NotifyConfig } from "../../config";
import { stripTerminalControls } from "../../shared/terminal-text";
import type { CliDeps } from "../deps";
import { runVerifyCommand } from "./verify";

const COMMAND_TIMEOUT_S = 10;
const MAX_MESSAGE_CHARS = 200;

export interface Notifier {
  /** A prompt ended after `durationMs`; short ones stay quiet. */
  done(durationMs: number, message: string): void;
  /** A question is on screen and waits for the user. */
  waiting(message: string): void;
  /** Resolves once the commands already started have ended (each is killed after its time limit). */
  drain(): Promise<void>;
}

export interface NotifierOptions {
  config: NotifyConfig;
  deps: Pick<CliDeps, "stdout" | "stderr" | "platform">;
  /** The environment of the command, already without the secrets. */
  env: Record<string, string | undefined>;
  envPassthrough: readonly string[];
  shellPath?: string | undefined;
  cwd: string;
  /** False when stdout carries data (`--json`). */
  bellOnStdout: boolean;
  warn(message: string): void;
}

export function createNotifier(opts: NotifierOptions): Notifier {
  const { config, deps } = opts;
  const running = new Set<Promise<void>>();
  let warned = false;

  const fail = (why: string): void => {
    if (warned) return;
    warned = true;
    opts.warn(`the notify command failed: ${why}`);
  };

  const run = async (command: string, event: "done" | "waiting", message: string): Promise<void> => {
    const result = await runVerifyCommand(command, opts.cwd, {
      baseEnv: {
        ...opts.env,
        KARSA_NOTIFY_EVENT: event,
        KARSA_NOTIFY_MESSAGE: message,
        KARSA_NOTIFY_CWD: opts.cwd,
      },
      envPassthrough: opts.envPassthrough,
      timeoutS: COMMAND_TIMEOUT_S,
      ...(opts.shellPath !== undefined ? { shellPath: opts.shellPath } : {}),
      ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    });
    if (result.spawnError !== undefined) fail(result.spawnError);
    else if (result.timedOut) fail(`it did not end within ${COMMAND_TIMEOUT_S} s`);
    else if (result.exitCode !== 0) fail(`exit code ${result.exitCode ?? "unknown"}`);
  };

  const notify = (event: "done" | "waiting", text: string): void => {
    if (config.bell) {
      const out = deps.stderr.isTTY ? deps.stderr : opts.bellOnStdout && deps.stdout.isTTY ? deps.stdout : undefined;
      out?.write("\x07");
    }
    if (config.command === undefined) return;
    const message = stripTerminalControls(text).slice(0, MAX_MESSAGE_CHARS);
    const job = run(config.command, event, message).catch((e) => fail(String(e)));
    running.add(job);
    void job.then(() => running.delete(job));
  };

  return {
    done(durationMs, message) {
      if (durationMs >= config.minSeconds * 1000) notify("done", message);
    },
    waiting: (message) => notify("waiting", message),
    drain: async () => void (await Promise.all(running)),
  };
}
