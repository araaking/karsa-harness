// What every part of `karsa chat` shares: printing, the line reader, and leaving.

import { stripTerminalControlsMultiline } from "../../../shared/terminal-text";
import type { ComposerScreen } from "../../ui/chat-input";
import { completeSlashLine } from "./chat-slash";
import type { CliDeps } from "../../deps";
import { createLineReader, type LineReader } from "../../ui/io";
import { isRawTty, style } from "../../ui/prompt-ui";

export interface ChatUi {
  deps: CliDeps;
  color: boolean;
  pretty: boolean;
  rawTty: boolean;
  s: ReturnType<typeof style>;
  out(line: string): void;
  warn(message: string): void;
  /** Set by the composer while it is open. */
  screen: ComposerScreen;
  /** SIGTERM, SIGHUP or an outside SIGINT at idle: closes whatever is waiting for input. */
  stop: AbortController;
  leaving: boolean;
  exitCode: number;
  stopBySignal(signal: "SIGTERM" | "SIGHUP" | "SIGINT"): void;
  suppressUntrustedWarning: boolean;
  /** Line input, created on first use and released before a raw-mode screen takes the terminal. */
  reader: LineReader;
  releaseReader(): void;
  /** What Ctrl+C or a stop signal does right now. */
  onInterrupt(signal?: NodeJS.Signals): void;
  /** Ends a streamed line before a question; set once a renderer exists. */
  breakLine(): void;
  /** Writes what the renderer still holds; called before anything else is written to the terminal. */
  flushOutput(): void;
  /** Stop and restart the steering input around a question; set while a turn runs. */
  steerPause?: (() => void) | undefined;
  steerResume?: (() => void) | undefined;
  /** What is being typed during a turn, cut to a width in columns. */
  steerView?: ((width: number) => string) | undefined;
  /** Typed during a turn but not submitted: the next composer opens with it. */
  draft?: string | undefined;
  /** For Tab completion. */
  commandNames: readonly string[];
}

export function createChatUi(deps: CliDeps, commandNames: readonly string[]): ChatUi {
  const color = deps.stdout.isTTY === true && deps.env.NO_COLOR === undefined;
  const s = style(color);
  let active: LineReader | undefined;
  let offActive: (() => void) | undefined;
  const ensureReader = (): LineReader => {
    if (!active) {
      // `ui.deps`: the chat swaps in the stream of the terminal it has taken.
      active = createLineReader(ui.deps.stdin, deps.stdout, {
        completer: (line) => completeSlashLine(line, ui.commandNames),
      });
      offActive = active.onInterrupt((sig?: NodeJS.Signals) => ui.onInterrupt(sig));
    }
    return active;
  };
  const releaseReader = (): void => {
    offActive?.();
    offActive = undefined;
    try {
      active?.close();
    } catch {
      // Leaving raw mode fails once the terminal is gone.
    }
    active = undefined;
  };
  const ui: ChatUi = {
    deps,
    color,
    pretty: color,
    rawTty: isRawTty(deps.stdin, deps.stdout),
    s,
    out: (line) => {
      ui.flushOutput();
      deps.stdout.write(`${line}\n`);
    },
    warn(m) {
      if (ui.suppressUntrustedWarning && m.includes("not trusted")) return;
      // Also for stderr: it is the same terminal.
      ui.flushOutput();
      // Warnings carry provider error text and file names.
      const text = stripTerminalControlsMultiline(m);
      const line = ui.pretty ? `${s.yellow("│")} ${s.dim(text)}` : `warning: ${text}`;
      if (ui.screen.print) ui.screen.print(line);
      else deps.stderr.write(`${line}\n`);
    },
    screen: {},
    stop: new AbortController(),
    leaving: false,
    exitCode: 0,
    stopBySignal(signal) {
      ui.leaving = true;
      ui.exitCode = signal === "SIGTERM" ? 143 : signal === "SIGHUP" ? 129 : 130;
      ui.stop.abort();
    },
    suppressUntrustedWarning: false,
    reader: {
      readLine: (prompt, signal) => ensureReader().readLine(prompt, signal),
      onInterrupt: (handler) => ensureReader().onInterrupt(handler),
      print: (line, fallback) => {
        ui.flushOutput();
        if (active) active.print(line, fallback);
        else fallback.write(`${line}\n`);
      },
      close: releaseReader,
    },
    releaseReader,
    onInterrupt: () => {},
    breakLine: () => {},
    flushOutput: () => {},
    commandNames,
  };
  return ui;
}
