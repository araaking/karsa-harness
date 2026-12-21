// SessionHost: the one place every front-end (chat, run, web, telegram, acp) gets its session
// from. It owns the permission bridge, the event subscription, the background reviewer, steering,
// commands and the idempotent close sequence, so the front-ends only render and transport.

import type { AgentEvent, AskPermission, AskUser, PromptResult } from "../core";
import type { Reviewer } from "../review";
import { registerMarkdownCommands } from "./commands";
import { errorMessage, type CliDeps } from "./deps";
import { startReviewer } from "./review";
import { createCommandRegistry, type CommandRegistry, type CommandResult } from "./session-commands";
import { resolveFolderTrust } from "./session-toolset";
import { openSession, type LoadedConfig, type Session, type SessionOptions } from "./session";

export type { CommandResult } from "./session-commands";

export interface HostTransport {
  /** The permission bridge: how this front-end asks its user. Omit for an unattended session. */
  ask?: AskPermission;
  /** Structured question bridge for the `ask_user` tool. Omit for an unattended session. */
  askUser?: AskUser;
  /** Review notices and other informational lines; the front-end decides where they go (ACP: stderr). */
  notice(message: string): void;
  /** Warnings from wiring and background work. Defaults to `notice`. */
  warn?(message: string): void;
  /** Every agent event; the front-end renders it. Omit when the front-end subscribes itself. */
  emit?(event: AgentEvent): void | Promise<void>;
}

export interface HostFeatures {
  /** Shadow-git checkpoints at each prompt start (`/undo`). */
  checkpoints: boolean;
  /** The background reviewer (still subject to `[review] enabled`). */
  review: boolean;
  /** `steer()` accepts text (the front-end can deliver messages mid-turn). */
  steering: boolean;
}

export interface CloseOptions {
  /** Do not run the last (on exit) review, for example after a failure. */
  skipReview?: boolean;
  /** Aborting this skips the wait for the exit review (a second Ctrl+C). */
  skip?: AbortSignal;
  /** Called once when there is an exit review to wait for. */
  onWait?: () => void;
}

export interface SessionHost {
  session: Session;
  /** The background reviewer; `undefined` when off or not available. */
  reviewer: Reviewer | undefined;
  commands: CommandRegistry;
  prompt(text: string): Promise<PromptResult>;
  /** Queues text that enters the history after the current turn's tool results (Agent.steer). */
  steer(text: string): void;
  /** Runs a prompt after the current one finishes, or right away when idle (Agent.followUp). */
  followUp(text: string): Promise<PromptResult>;
  runCommand(name: string, args: string): Promise<CommandResult>;
  /** abort -> exit review (bounded) -> dispose reviewer -> session.stop(). Safe to call twice. */
  close(options?: CloseOptions): Promise<void>;
}

export interface SessionHostOptions {
  deps: CliDeps;
  loaded: LoadedConfig;
  session: Omit<SessionOptions, "ask" | "onWarning" | "checkpoints" | "deps" | "loaded">;
  transport: HostTransport;
  features: HostFeatures;
  /** Test seams. */
  seams?: { startReviewer?: typeof startReviewer; openSession?: typeof openSession };
}

export async function createSessionHost(opts: SessionHostOptions): Promise<SessionHost> {
  const { deps, loaded, transport, features } = opts;
  const warn = (m: string): void => (transport.warn ?? transport.notice)(m);
  const ask = transport.ask;
  const askUser = transport.askUser;
  const session = await (opts.seams?.openSession ?? openSession)({
    ...opts.session,
    deps,
    loaded,
    // Late-bound: a front-end may build its pending-question state after the host exists.
    ...(ask ? { ask: (req, signal) => ask(req, signal) } : {}),
    ...(askUser ? { askUser: (req, signal) => askUser(req, signal) } : {}),
    onWarning: warn,
    checkpoints: features.checkpoints,
  });
  const { agent } = session;
  const { emit } = transport;
  if (emit) {
    agent.subscribe((event) => {
      try {
        const r = emit(event);
        if (r) void r.catch((e) => warn(`event delivery failed: ${errorMessage(e)}`));
      } catch (e) {
        warn(`event delivery failed: ${errorMessage(e)}`);
      }
    });
  }

  const reviewer: Reviewer | undefined = features.review
    ? await (opts.seams?.startReviewer ?? startReviewer)({
        agent,
        kit: session.reviewKit,
        config: loaded.config.review,
        notice: (line) => transport.notice(line),
      }).catch((e) => {
        warn(`the background review could not start: ${errorMessage(e)}`);
        return undefined;
      })
    : undefined;

  const commands = createCommandRegistry();
  commands.register(
    "plan",
    (args) => {
      const arg = args.trim().toLowerCase();
      if (arg === "off") {
        session.setPlanMode(false);
        return { handled: true, output: "Plan mode disabled." };
      }
      if (arg === "on" || arg === "") {
        session.setPlanMode(true);
        return { handled: true, output: "Plan mode enabled: mutating tools are blocked until /plan off." };
      }
      if (arg === "status") {
        return { handled: true, output: `Plan mode is ${session.planMode ? "on" : "off"}.` };
      }
      return { handled: true, output: 'Usage: /plan [on|off|status]' };
    },
    { description: "Toggle read-only plan mode", argumentHint: "[on|off]", builtin: true },
  );
  const trust = resolveFolderTrust({ cwd: opts.session.cwd ?? deps.cwd, home: loaded.home, deps, onWarning: () => {} });
  registerMarkdownCommands(commands, {
    home: loaded.home,
    cwd: opts.session.cwd ?? deps.cwd,
    projectTrusted: trust.trusted,
    onWarning: warn,
  });
  let closed: Promise<void> | undefined;
  return {
    session,
    reviewer,
    commands,
    prompt: (text) => agent.prompt(text),
    steer(text) {
      if (!features.steering) throw new Error("steering is not enabled for this session");
      agent.steer(text);
    },
    followUp: (text) => agent.followUp(text),
    runCommand: (name, args) => commands.run(name, args),
    close(options = {}) {
      closed ??= (async () => {
        // Stop a running prompt first: its tools must not keep running after the session reports closed.
        agent.abort();
        try {
          const review = loaded.config.review;
          if (reviewer && options.skipReview !== true && review.onExit && review.exitTimeoutS > 0) {
            await reviewer.finish({
              timeoutMs: review.exitTimeoutS * 1000,
              ...(options.skip ? { skip: options.skip } : {}),
              ...(options.onWait ? { onWait: options.onWait } : {}),
            });
          }
        } catch (e) {
          warn(`the session review failed: ${errorMessage(e)}`);
        } finally {
          reviewer?.dispose();
          await session.stop();
        }
      })();
      return closed;
    },
  };
}
