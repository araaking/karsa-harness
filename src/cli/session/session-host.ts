// SessionHost: the one place every front-end (chat, run, web, telegram, acp) gets its session
// from. It owns the permission bridge, the event subscription, the background reviewer, steering,
// commands and the idempotent close sequence, so the front-ends only render and transport.

import { DEFAULT_NOTIFY } from "../../config";
import type { AgentEvent, AskPermission, AskUser, PromptResult } from "../../core";
import type { Reviewer } from "../../review";
import { registerMarkdownCommands } from "./commands";
import { errorMessage, type CliDeps } from "../deps";
import { registerHostCommands, type HostCommands } from "./host-commands";
import type { ModelPicker } from "./model-command";
import { startReviewer } from "./review";
import { createCommandRegistry, dispatchLine, dispatchMidTurn, type CommandContext, type CommandRegistry, type CommandResult, type Dispatched } from "./session-commands";
import { openSession, secretEnvNames, shellBaseEnv, type LoadedConfig, type Session, type SessionOptions } from "./session";

export type { CommandResult, Dispatched } from "./session-commands";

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
  /** The front-end shows ANSI colour (`/diff`). */
  color?: boolean;
  /** An interactive choice for `/model` with no argument. Omit where the list is printed. */
  pickModel?: ModelPicker;
}

export interface HostFeatures {
  /** Shadow-git checkpoints at each prompt start, whatever `[checkpoints] surfaces` says (chat). */
  checkpoints: boolean;
  /** The background reviewer (still subject to `[review] enabled`). */
  review: boolean;
  /** `steer()` accepts text (the front-end can deliver messages mid-turn). */
  steering: boolean;
  /**
   * `[notify]` for a long prompt or a waiting question (terminal front-ends). `data-on-stdout`
   * keeps the bell off stdout.
   */
  notify?: "terminal" | "data-on-stdout";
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
  modelCompletions: HostCommands["modelCompletions"];
  modelEntries: HostCommands["modelEntries"];
  prompt(text: string): Promise<PromptResult>;
  /** Queues text that enters the history after the current turn's tool results (Agent.steer). */
  steer(text: string): void;
  /** Runs a prompt after the current one finishes, or right away when idle (Agent.followUp). */
  followUp(text: string): Promise<PromptResult>;
  runCommand(name: string, args: string): Promise<CommandResult>;
  /** Parses a typed line and runs the command it names (every front-end's slash pipeline). */
  dispatchLine(text: string, context?: CommandContext): Promise<Dispatched>;
  /** `dispatchLine` for a line typed while a turn runs; `unknown` is text to steer with. */
  dispatchMidTurn(text: string): Promise<Dispatched>;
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

/** Runs questions one after the other. An aborted waiter answers `cancelled` without ever being shown. */
export function createQuestionQueue(): <T>(signal: AbortSignal, cancelled: T, show: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(signal: AbortSignal, cancelled: T, show: () => Promise<T>): Promise<T> => {
    const ahead = tail;
    const mine = new Promise<T>((resolve, reject) => {
      const onAbort = (): void => resolve(cancelled);
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      void ahead.then(() => {
        signal.removeEventListener("abort", onAbort);
        if (!signal.aborted) show().then(resolve, reject);
      });
    });
    tail = Promise.allSettled([ahead, mine]);
    return mine;
  };
}

export async function createSessionHost(opts: SessionHostOptions): Promise<SessionHost> {
  const { deps, loaded, transport, features } = opts;
  const warn = (m: string): void => (transport.warn ?? transport.notice)(m);
  const ask = transport.ask;
  const askUser = transport.askUser;
  // Parallel tools and sub-agents ask at the same time; a front-end only ever has one question open.
  const oneAtATime = createQuestionQueue();
  const notify = loaded.config.notify ?? DEFAULT_NOTIFY;
  const notifier =
    features.notify !== undefined && (notify.bell || notify.command !== undefined)
      ? (await import("./notify")).createNotifier({
          config: notify,
          deps,
          env: shellBaseEnv(deps.env, secretEnvNames(loaded.config)),
          envPassthrough: loaded.config.bash.envPassthrough,
          shellPath: loaded.config.bash.shell,
          cwd: opts.session.cwd ?? deps.cwd,
          bellOnStdout: features.notify === "terminal",
          warn,
        })
      : undefined;
  const session = await (opts.seams?.openSession ?? openSession)({
    ...opts.session,
    deps,
    loaded,
    // Late-bound: a front-end may build its pending-question state after the host exists.
    ...(ask ? { ask: (req, signal) => oneAtATime(signal, { outcome: "cancelled" }, () => {
      notifier?.waiting(`Permission needed: ${req.summary}`);
      return ask(req, signal);
    }) } : {}),
    ...(askUser
      ? { askUser: (req, signal) => oneAtATime(signal, { kind: "cancelled" }, () => {
          notifier?.waiting(`Question: ${req.question}`);
          return askUser(req, signal);
        }) }
      : {}),
    onWarning: warn,
    checkpoints: features.checkpoints,
  });
  const { agent } = session;
  if (notifier) {
    let startedAt = 0;
    agent.subscribe((event) => {
      if (event.type === "agent_start") startedAt = deps.now();
      if (event.type !== "agent_end" || event.stopReason === "cancelled") return;
      const ms = deps.now() - startedAt;
      const how = event.stopReason === "end_turn" ? "Finished" : `Stopped (${event.stopReason})`;
      notifier.done(ms, `${how} after ${Math.round(ms / 1000)} s`);
    });
  }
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

  // The reviewer reads and prompts Karsa's own agent: none for an external engine.
  const { native, reviewKit } = session;
  const reviewer: Reviewer | undefined = features.review && native && reviewKit
    ? await (opts.seams?.startReviewer ?? startReviewer)({
        agent: native,
        kit: reviewKit,
        config: loaded.config.review,
        notice: (line) => transport.notice(line),
      }).catch((e) => {
        warn(`the background review could not start: ${errorMessage(e)}`);
        return undefined;
      })
    : undefined;

  const commands = createCommandRegistry();
  const { modelCompletions, modelEntries } = registerHostCommands({
    registry: commands,
    session,
    loaded,
    deps,
    cwd: opts.session.cwd ?? deps.cwd,
    // Any front end whose session takes checkpoints gets /undo, /rewind, /checkpoints and /diff.
    checkpoints: features.checkpoints || session.checkpointing,
    color: transport.color === true,
    pickModel: transport.pickModel,
  });
  registerMarkdownCommands(commands, {
    home: loaded.home,
    cwd: opts.session.cwd ?? deps.cwd,
    projectTrusted: session.trust.trusted,
    onWarning: warn,
  });
  let closed: Promise<void> | undefined;
  return {
    session,
    reviewer,
    commands,
    modelCompletions,
    modelEntries,
    prompt: (text) => agent.prompt(text),
    steer(text) {
      if (!features.steering) throw new Error("steering is not enabled for this session");
      agent.steer(text);
    },
    followUp: (text) => agent.followUp(text),
    runCommand: (name, args) => commands.run(name, args),
    dispatchLine: (text, context) => dispatchLine(commands, text, context),
    dispatchMidTurn: (text) => dispatchMidTurn(commands, text),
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
          await notifier?.drain();
        }
      })();
      return closed;
    },
  };
}
