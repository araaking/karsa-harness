// `karsa chat`: interactive terminal chat loop (rich inline ANSI on TTY, plain text on pipes).

import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { findTrustRoot } from "../../../prompt";
import { stripTerminalControls } from "../../../shared/terminal-text";
import { createInputDebugLog } from "../../store/input-debug-log";
import { formatListedSession, listStoredSessions } from "../../store/session-list";
import { createChatAsk } from "./chat-ask";
import { registerChatBuiltins } from "./chat-builtins";
import { CHAT_COMMAND_NAMES, CHAT_HELP, CHAT_OPTIONS } from "./chat-help";
import { registerHandoffCommand } from "./chat-handoff";
import { createModelPicker } from "./chat-model";
import { promptLabel, runChatLoop } from "./chat-repl";
import type { ChatScope } from "./chat-scope";
import {
  createChatRenderer,
  printChatHeader,
  printReadyHeader,
  printStartHeader,
  readComposerLine,
  type ChatUsage,
  type ComposerView,
} from "./chat-screen";
import { registerSessionCommands } from "./chat-session-commands";
import { registerToolCommands } from "./chat-tool-commands";
import { createFolderTrustPrompt } from "./chat-trust";
import { createChatUi, type ChatUi } from "./chat-ui";
import type { EngineKind } from "../../../config";
import { loadCliConfig, parsePermissionMode, parseSessionMode } from "../../session/config-loader";
import { CliError, type CliDeps } from "../../deps";
import { createNotices, EXIT_REVIEW_NOTICE } from "../../ui/notices";
import { openTtyInput, type TtyInput } from "../../ui/tty-input";
import type { createRenderer } from "../../ui/render";
import type { LoadedConfig } from "../../session/session";
import { createSessionHost, type SessionHost } from "../../session/session-host";
import { engineKindFor, engineLabel, parseEngineFlag } from "../../session/engine-select";
import { branchStoredSession, loadSessionForChat, parseBranchAt, type StoredSession } from "../../store/session-store";

export { CHAT_COMMAND_NAMES, CHAT_COMMANDS_HELP, CHAT_HELP } from "./chat-help";
export { parseImageLine } from "./chat-image";
export { completeSlashLine } from "./chat-slash";

type ChatValues = ReturnType<typeof parseArgs<{ options: typeof CHAT_OPTIONS }>>["values"];

/** The stored session to continue: `--resume`, or a fresh `--branch` of one. */
async function startingSession(values: ChatValues, loaded: LoadedConfig, ui: ChatUi): Promise<StoredSession | undefined> {
  const { deps } = ui;
  if (values.branch !== undefined && values.resume !== undefined) {
    throw new CliError("Give either --branch or --resume, not both.", 2);
  }
  if (values.branch !== undefined) {
    const source = await loadSessionForChat(loaded.home, deps.cwd, values.branch, ui.out);
    const atSeq = parseBranchAt(values.at, source.replay.lastSeq);
    const branched = await branchStoredSession(loaded.home, source, {
      newId: deps.newSessionId?.() ?? randomUUID().slice(0, 8),
      nowMs: deps.now(),
      ...(atSeq !== undefined ? { atSeq } : {}),
    });
    ui.out(`Branched session ${source.replay.header.id} -> ${branched.replay.header.id}.`);
    return branched;
  }
  if (values.resume === undefined) return undefined;
  if (values.at !== undefined) throw new CliError("--at only makes sense together with --branch.", 2);
  return loadSessionForChat(loaded.home, deps.cwd, values.resume, ui.out);
}

/**
 * A raw terminal is taken once for the whole chat: from here on every reader (composer, steering,
 * pickers, line prompts) reads the stream that stands in for stdin.
 */
function takeTerminal(ui: ChatUi, home: string): TtyInput | undefined {
  if (!ui.rawTty) return undefined;
  const { deps } = ui;
  const log = deps.env.KARSA_DEBUG_INPUT === "1" ? createInputDebugLog(home, deps.now) : undefined;
  log?.(`chat start: platform=${deps.platform ?? "?"} bun=${deps.runtimeVersion ?? "?"}`);
  const terminal = openTtyInput(deps.stdin, { interrupt: () => ui.onInterrupt(), log });
  if (terminal) ui.deps = { ...deps, stdin: terminal.stream };
  return terminal;
}

/** How long leaving during the start waits to close a session that is just about open. */
const ABANDON_WAIT_MS = 1000;

/** What is still being connected, from the config. */
function startingStatus(loaded: LoadedConfig): string {
  const { memory, mcp } = loaded.config;
  const parts = [
    ...(memory.provider !== "none" ? [`memory (${stripTerminalControls(memory.provider)})`] : []),
    ...(Object.keys(mcp?.servers ?? {}).length > 0 ? ["MCP servers"] : []),
  ];
  return parts.length > 0 ? `connecting ${parts.join(", ")}…` : "starting…";
}

/** Runs one session to its end; returns the session to switch to, if the user asked for one. */
async function runChatSession(
  ui: ChatUi,
  values: ChatValues,
  loaded: LoadedConfig,
  resume: StoredSession | undefined,
  /** `--engine`, for a new session and the one `--resume` / `--branch` named. */
  engine: EngineKind | undefined,
  skippedTrustRoot: string | undefined,
  history: string[],
): Promise<{ switchTo: StoredSession | "new" } | undefined> {
  const { deps, warn } = ui;
  if (resume && resume.skippedLines.length > 0) {
    const lines = resume.skippedLines.slice(0, 5).map((n) => `line ${n}`).join(", ");
    warn(
      `skipped ${resume.skippedLines.length} corrupt line(s) in the session log (${lines}${resume.skippedLines.length > 5 ? ", ..." : ""}); the rest was loaded, nothing was deleted.`,
    );
  }

  let notices: ReturnType<typeof createNotices> | undefined;
  let renderer: ReturnType<typeof createRenderer> | undefined;
  const { ask, askUser } = createChatAsk(ui);
  const permissionMode = parsePermissionMode(values.permission);
  const sessionMode = parseSessionMode(values.mode, loaded.config.modes);
  // A session resumed from another folder runs in its own folder (tools, memory, rules).
  const cwd = resume?.replay.header.cwd || deps.cwd;
  const kind = engineKindFor({ flag: engine, stored: resume?.replay.header, config: loaded.config });
  const view: ComposerView = {
    ui,
    loaded,
    cwd,
    model: kind === "karsa" ? (values.model ?? resume?.replay.modelSwitch?.model ?? loaded.config.llm.model) : engineLabel(loaded.config, kind),
    ...(kind === "karsa" ? {} : { engine: engineLabel(loaded.config, kind) }),
    starting: {
      permissionMode: values["allow-all"] ? "auto" : (permissionMode ?? loaded.config.permissions.defaultMode ?? "ask"),
      chosen: false,
      status: startingStatus(loaded),
    },
  };
  const usage: ChatUsage = { last: undefined, costUsd: 0 };

  const open = async () => {
    const host: SessionHost = await createSessionHost({
      deps,
      loaded,
      session: {
        mode: "interactive",
        allow: values.allow ?? [],
        allowAll: values["allow-all"] === true,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(values.model !== undefined ? { model: values.model } : {}),
        ...(sessionMode !== undefined ? { sessionMode } : {}),
        ...(engine !== undefined ? { engine } : {}),
        ...(resume?.replay.header.cwd ? { cwd } : {}),
        ...(resume ? { resume } : {}),
      },
      transport: {
        ask,
        askUser,
        // Review notices carry skill and memory names.
        notice: (line) => notices?.push(stripTerminalControls(line)),
        warn,
        emit: (event) => renderer?.listener(event),
        color: ui.color,
        ...(ui.rawTty ? { pickModel: createModelPicker(ui) } : {}),
      },
      features: { checkpoints: true, review: true, steering: true, notify: "terminal" },
    });
    const scope: ChatScope = { ui, loaded, host, cwd, switchTo: undefined, command: undefined };
    registerChatBuiltins(scope);
    registerSessionCommands(scope);
    registerToolCommands(scope);
    registerHandoffCommand(scope);
    if (view.starting.chosen) host.session.setPermissionMode(view.starting.permissionMode);

    const screen = createChatRenderer(scope, values["show-thinking"] === true || loaded.config.ui?.showThinking === true, usage);
    renderer = screen;
    const noticeQueue = createNotices({
      isBusy: () => host.session.agent.running,
      emit: (line) => (ui.screen.print ? ui.screen.print(line) : ui.reader.print(line, deps.stderr)),
    });
    return { host, scope, screen, noticeQueue };
  };

  const leaveOnSignal = (signal?: NodeJS.Signals) => {
    ui.stopBySignal(signal === "SIGTERM" || signal === "SIGHUP" ? signal : "SIGINT");
    ui.releaseReader();
  };
  let offDeps: (() => void) | undefined;
  let opened: Awaited<ReturnType<typeof open>>;
  let first: string | undefined;
  try {
    if (!ui.rawTty) {
      opened = await open();
    } else {
      // The composer opens at once; what needs the session waits for it.
      ui.onInterrupt = leaveOnSignal;
      offDeps = deps.interrupts?.((sig) => ui.onInterrupt(sig));
      printStartHeader(view, skippedTrustRoot);
      const starting = open();
      let ready = false;
      const failed = new AbortController();
      const whenReady = starting.then(
        (o) => {
          ready = true;
          if (ui.leaving) return;
          view.scope = o.scope;
          printReadyHeader(o.scope, resume);
          ui.screen.refresh?.();
        },
        () => failed.abort(),
      );
      const leavesAtOnce = (line: string) => line.trim() === "/exit" || line.trim() === "/quit";
      first = await readComposerLine(view, promptLabel(ui.pretty), history, usage, {
        signal: failed.signal,
        gate: { ready: () => ready, whenReady, passes: leavesAtOnce, waiting: "Waiting for the session… Ctrl+C to keep editing" },
      });
      if (first === undefined) ui.leaving ||= !failed.signal.aborted;
      if (!ready && !failed.signal.aborted && (first === undefined || leavesAtOnce(first))) {
        // Leaving before the session is open: close it if it is nearly there, else let the exit end it.
        ui.leaving = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          starting.then((o) => o.host.close({ skipReview: true })).catch(() => {}),
          new Promise<void>((resolve) => (timer = setTimeout(resolve, ABANDON_WAIT_MS))),
        ]);
        clearTimeout(timer);
        offDeps?.();
        return undefined;
      }
      opened = await starting;
      view.scope = opened.scope;
    }
  } catch (e) {
    offDeps?.();
    ui.releaseReader();
    throw e;
  }

  const { host, scope, screen, noticeQueue } = opened;
  const { agent } = host.session;
  notices = noticeQueue;
  ui.breakLine = () => screen.breakLine();
  ui.flushOutput = screen.flush;
  ui.onInterrupt = (signal) => {
    const stopping = signal === "SIGTERM" || signal === "SIGHUP";
    const busy = agent.running || scope.command !== undefined;
    if (agent.running) agent.abort();
    scope.command?.abort();
    if (stopping || !busy) {
      ui.stopBySignal(stopping ? signal : "SIGINT");
      ui.releaseReader();
    }
  };
  offDeps ??= deps.interrupts?.((sig) => ui.onInterrupt(sig));

  // Text still held for its frame goes out even when the process is ended from outside.
  process.on("exit", screen.flush);
  let failure: unknown;
  try {
    if (!ui.rawTty) printChatHeader(scope, resume, skippedTrustRoot);
    await runChatLoop(view, scope, noticeQueue, history, usage, first);
  } catch (e) {
    failure = e;
  } finally {
    screen.dispose?.();
    process.off("exit", screen.flush);
  }

  const switching = scope.switchTo !== undefined && failure === undefined && !ui.leaving;
  const skip = new AbortController();
  // The interrupt handlers above stay on until the session is closed, so a signal keeps its
  // force-exit backstop; a Ctrl+C now only skips the wait for the exit review.
  ui.onInterrupt = (signal) => {
    if (signal === "SIGTERM" || signal === "SIGHUP") ui.stopBySignal(signal);
    skip.abort();
  };
  try {
    await host.close({
      // A stop signal leaves no time for a review: the process is force-ended after 10 s.
      skipReview: failure !== undefined || switching || ui.exitCode === 143 || ui.exitCode === 129,
      skip: skip.signal,
      onWait: () => void deps.stderr.write(`${EXIT_REVIEW_NOTICE}\n`),
    });
  } finally {
    offDeps?.();
  }
  noticeQueue.flush();
  if (failure !== undefined) throw failure;
  return switching ? { switchTo: scope.switchTo! } : undefined;
}

export async function chatCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: CHAT_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(CHAT_HELP);
    return 0;
  }
  const ui = createChatUi(deps, [...CHAT_COMMAND_NAMES].sort());
  const loaded = await loadCliConfig(deps);
  if (values.list === true) {
    const page = await listStoredSessions(loaded.home, { cwd: deps.cwd, offset: 0, limit: 50 });
    if (page.sessions.length === 0) ui.out(`No sessions for ${deps.cwd} yet.`);
    for (const row of page.sessions) ui.out(stripTerminalControls(formatListedSession(row)));
    return 0;
  }
  const engine = parseEngineFlag(values.engine);
  let resume = await startingSession(values, loaded, ui);
  /** Applies to new sessions, and to the one asked for on the command line; a later /resume follows its log. */
  let flag = engine;
  const history: string[] = [];
  const terminal = takeTerminal(ui, loaded.home);

  try {
    const trust = createFolderTrustPrompt(ui, loaded.home);
    while (!ui.leaving) {
      const targetCwd = resume?.replay.header.cwd || deps.cwd;
      const trustGate = await trust.ask(targetCwd);
      if (trustGate === "exit") {
        ui.leaving = true;
        break;
      }
      if (trustGate === "interrupt") {
        ui.leaving = true;
        ui.exitCode = 130;
        break;
      }
      const targetRoot = findTrustRoot(targetCwd, deps.homedir);
      const skippedTrustRoot = trust.skipped.has(targetRoot) ? targetRoot : undefined;
      ui.suppressUntrustedWarning = skippedTrustRoot !== undefined;

      const next = await runChatSession(ui, values, loaded, resume, flag, skippedTrustRoot, history);
      if (!next) break;
      resume = next.switchTo === "new" ? undefined : next.switchTo;
      flag = resume ? undefined : engine;
    }
  } finally {
    ui.releaseReader();
    terminal?.close();
  }

  if (ui.leaving && ui.exitCode === 130) ui.out("");
  return ui.exitCode;
}
