// What the chat composer is opened with.

import type { InStream } from "../deps";
import type { TtyOutStream } from "./tui";

export interface SlashMenuItem {
  name: string;
  label: string;
  description?: string;
  /** Text inserted into the buffer when selected with Tab (or Enter for argument-taking commands). */
  insertText: string;
  /** If true, pressing Enter fills `insertText` for arguments instead of submitting immediately. */
  needsArgs?: boolean;
}

export interface ChatInputOptions {
  stdin: InStream;
  stdout: TtyOutStream;
  prompt: string;
  color: boolean;
  history: string[];
  /** Subtle hint shown inside the empty input line. */
  placeholder?: string;
  /** Optional subtle right-aligned line shown directly above the top hairline rule. */
  getMetaRight?: () => string;
  /** Left side of the split footer below the bottom rule. */
  getFooterLeft?: () => string;
  /** Right side of the split footer below the bottom rule (flush right). */
  getFooterRight?: () => string;
  /** Legacy single-string footer fallback when split getters are not provided. */
  getFooter?: () => string;
  /** Called on Shift+Tab to cycle permission mode; returns the new mode label for a brief notice. */
  onCyclePermissionMode?: () => string;
  getSlashItems: (line: string) => SlashMenuItem[];
  onInterrupt: () => void;
  /** Optional handler for Ctrl+V clipboard image paste; returns the saved path or an error. */
  onPasteImage?: () => Promise<{ path: string } | { error: string }>;
  /** Aborting closes the composer, restores the terminal and resolves to `undefined`. */
  signal?: AbortSignal;
  /** Filled in while the composer is open. */
  screen?: ComposerScreen;
  /** Text already in the buffer when the composer opens. */
  initial?: string;
  /** Holds a submit until the session can take it. */
  gate?: SubmitGate;
}

export interface SubmitGate {
  ready(): boolean;
  /** Resolves when `ready()` turned true; the held line is then submitted. */
  whenReady: Promise<void>;
  /** A line that does not need the session (`/exit`). */
  passes(line: string): boolean;
  /** Shown while a submitted line waits. */
  waiting: string;
}

/** Lets background work write a line without landing inside the composer frame. */
export interface ComposerScreen {
  print?: (line: string) => void;
  /** Draws the meta bar and footer again after what they show changed. */
  refresh?: () => void;
}
