// Raw-mode interactive chat composer (inspired by Antigravity CLI, Claude Code & Codex):
// edge-to-edge top/bottom hairline rules, optional right-aligned meta bar above the top rule,
// dim placeholder, multi-line editing with horizontal scrolling per row, Shift+Tab permission
// cycling, split left/right status footer, live highlighted `/` command dropdown, bracketed paste,
// Ctrl+V image paste, and resize redraws. Collapses to a clean `❯ <text>` in scrollback on Enter.

import { errorMessage } from "../../shared/errors";
import type { InStream } from "../deps";
import { createPasteStore } from "./composer-pastes";
import { createComposerRenderer } from "./composer-renderer";
import { createComposerState } from "./composer-state";
import type { ChatInputOptions } from "./composer-types";
import { createKeyReader, type Key } from "./keys";
import { hasEnded, type RawInStream } from "./prompt-base";
import { disableMode, enableMode } from "./terminal-state";
import { nameReader } from "./tty-input";
import { subscribeResize } from "./tui";

export type { ChatInputOptions, ComposerScreen, SlashMenuItem } from "./composer-types";

const MAX_HISTORY = 50;
/** Keys typed after the Enter that submitted, for the next composer on the same input. */
const typedAhead = new WeakMap<InStream, Key[]>();

/**
 * Reads one message inside a full-width framed composer on a raw-mode TTY. Resolves to the text,
 * or `undefined` on end of input, abort, Ctrl+D or Ctrl+C on an empty prompt.
 */
export function readChatLine(opts: ChatInputOptions): Promise<string | undefined> {
  const { stdin, stdout, prompt, history, onInterrupt, signal, screen } = opts;
  if (signal?.aborted || hasEnded(stdin)) return Promise.resolve(undefined);
  const rawIn = stdin as RawInStream;
  const pastes = createPasteStore();
  const state = createComposerState(opts, pastes);
  const renderer = createComposerRenderer(opts, pastes);

  return new Promise<string | undefined>((resolve) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;
    let offResize: (() => void) | undefined;

    const cleanup = (finalText?: string) => {
      if (done) return;
      done = true;
      offResize?.();
      reader.dispose();
      if (screen) {
        delete screen.print;
        delete screen.refresh;
      }
      signal?.removeEventListener("abort", onEnd);
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore already-closed stream teardown errors.
      }
      rawIn.pause?.();
      // Collapse the composer box back into a clean transcript entry in scrollback.
      const final =
        finalText === undefined ? "" : `${prompt}${pastes.shown(finalText).replaceAll("\n", `\n${renderer.indent}`)}`;
      stdout.write(
        `${renderer.syncStart}${renderer.toFrameTop()}${final}\n${disableMode(stdout, "bracketedPaste")}${renderer.syncEnd}`,
      );
      renderer.resetFrame();
    };

    const finish = (value: string | undefined) => {
      cleanup();
      resolve(value);
    };

    const submit = (display: string) => {
      const value = pastes.expand(display);
      const trimmed = value.trim();
      if (trimmed !== "" && history[history.length - 1] !== trimmed) {
        history.push(trimmed);
        if (history.length > MAX_HISTORY) history.shift();
      }
      cleanup(display);
      resolve(value);
    };

    const onEnd = () => finish(undefined);

    const readClipboard = () => {
      if (!opts.onPasteImage || state.readingClipboard) return;
      state.readingClipboard = true;
      state.statusNotice = { text: "Reading image from clipboard…", tone: "cyan" };
      renderer.render(state);
      void Promise.resolve()
        .then(opts.onPasteImage)
        .then((res) => {
          if (done) return;
          if ("path" in res) {
            const quoted = /\s/.test(res.path) ? `"${res.path}"` : res.path;
            // The chat looks for `image:` at the start of a word.
            const gap = state.cursor > 0 && !/\s/.test(state.buf[state.cursor - 1]!) ? " " : "";
            state.replace(state.cursor, state.cursor, `${gap}image:${quoted} `);
            state.statusNotice = { text: `Attached clipboard image (${res.path})`, tone: "cyan" };
          } else {
            state.statusNotice = { text: res.error, tone: "amber" };
          }
          renderer.render(state);
        })
        .catch((e) => {
          if (done) return;
          state.statusNotice = { text: `Could not read the clipboard: ${errorMessage(e)}`, tone: "amber" };
          renderer.render(state);
        })
        .finally(() => {
          state.readingClipboard = false;
        });
    };

    const actions = {
      submit,
      finish,
      interrupt() {
        cleanup();
        onInterrupt();
        resolve(undefined);
      },
      readClipboard,
      invalidateFooter: () => renderer.invalidateFooter(),
    };

    const onKeys = (keys: Key[]) => {
      state.dirty = false;
      for (const [i, key] of keys.entries()) {
        if (done) return;
        if (!state.applyKey(key, actions)) continue;
        if (i + 1 < keys.length) typedAhead.set(stdin, keys.slice(i + 1));
        return;
      }
      if (state.dirty && !done) renderer.render(state);
    };

    const reader = createKeyReader(onKeys);
    const onData = (chunk: Buffer | string) => {
      if (!done) reader.push(chunk);
    };

    try {
      rawIn.setRawMode?.(true);
    } catch {
      resolve(undefined);
      return;
    }
    enableMode(stdout, "bracketedPaste");
    nameReader(stdin, "composer");
    rawIn.resume?.();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    signal?.addEventListener("abort", onEnd, { once: true });
    offResize = subscribeResize(stdout, () => {
      if (done) return;
      // The terminal may have moved what is on screen: draw it all again.
      renderer.invalidateChrome();
      renderer.render(state);
    });
    if (screen) {
      screen.print = (line) => {
        stdout.write(`${renderer.syncStart}${renderer.toFrameTop()}${line}\n${renderer.syncEnd}`);
        renderer.resetFrame();
        renderer.render(state);
      };
      screen.refresh = () => {
        renderer.invalidateChrome();
        renderer.render(state);
      };
    }
    renderer.render(state);
    void opts.gate?.whenReady.then(() => {
      if (!done && state.held) submit(state.buf);
    });
    const ahead = typedAhead.get(stdin);
    if (ahead) {
      typedAhead.delete(stdin);
      onKeys(ahead);
    }
  });
}
