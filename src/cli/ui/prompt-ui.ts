// Zero-dependency terminal UI helpers for interactive prompts (used by `chat` and `setup`).
// Uses full-width hairline framing and full-width active highlight rows on raw-mode TTYs,
// and falls back to plain text automatically when stdout/stdin is not a TTY.

import { stripTerminalControls, stripTerminalControlsMultiline } from "../../shared/terminal-text";
import type { InStream, OutStream } from "../deps";
import { createKeyReader, type Key } from "./keys";
import { hardWrap, terminalRows, visibleRange } from "./picker-layout";
import { hasEnded, PromptCancelledError, renderDone, style, type CancelReason, type RawInStream } from "./prompt-base";
import { disableMode, enableMode } from "./terminal-state";
import { nameReader } from "./tty-input";
import {
  getColumns,
  hairline,
  highlightRow,
  renderHeaderBlock,
  subscribeResize,
  truncateVisible,
  visibleLength,
  wrapText,
  type TtyOutStream,
} from "./tui";

export { isRawTty, PromptCancelledError, renderDone, style, type CancelReason } from "./prompt-base";
export { interactiveSecret } from "./secret-prompt";

export interface SelectItem {
  value: string;
  label: string;
  hint?: string;
  /** A heading above the first item of each run with the same one, and a sub-heading inside it. */
  section?: string;
  group?: string;
}

export interface InteractiveSelectOptions {
  /** Optional muted line directly beneath the title (e.g. folder path or "Choose action"). */
  subtitle?: string;
  /** Optional prose description wrapped neatly above the options. */
  body?: string;
  /** Optional custom key hint line below the options. */
  footer?: string;
  /** Render full-width top/bottom hairline rules. Default: true. */
  framed?: boolean;
  /** Erase the selector without printing a `✓ ...` summary line on finish. Default: false. */
  clearOnDone?: boolean;
  /** Type-to-filter. Default: only for lists longer than 8. */
  search?: boolean;
  /** Force numbered options (`1. `, `2. `). Defaults to true for short non-search lists (<= 9). */
  numbered?: boolean;
  /** Show `[default]` tag beside the default item. Default: true when not `clearOnDone`. */
  showDefaultTag?: boolean;
  /** Accent color for the title bar. Default: "cyan". */
  accent?: "cyan" | "amber";
  /**
   * For approvals, where text meant for another prompt must not decide: digits and letters only move
   * the cursor, Enter confirms, input within 250 ms after the first frame is dropped, and Enter does
   * nothing for a moment after typing that has no meaning here.
   */
  confirm?: "enter";
  /** Shown in full behind a left bar, at most two thirds of the screen at a time (`e` scrolls). */
  detail?: string;
  /** Aborting closes the picker, restores the terminal and rejects as cancelled. */
  signal?: AbortSignal;
  /** Replaces the list and the built-in filter: the items for what is typed, and where the cursor goes. */
  view?: (query: string) => { items: readonly SelectItem[]; cursor: number };
  /** Ctrl+F on the highlighted item (with `view`, which is then asked again). */
  onCtrlF?: (value: string) => void;
}

const VIEWPORT = 10;
/** A list with headings shows more, so that a section is seen with its neighbours. */
const SECTIONED_VIEWPORT = 16;
const SEARCH_THRESHOLD = 8;
const CONFIRM_GRACE_MS = 250;
/** After stray typing in a `confirm` picker, Enter counts again once the keys have been still this long. */
const STRAY_TYPING_MS = 1_000;

/** The clock of the `confirm` grace window; tests replace `now` so they need not wait. */
export const pickerClock = { now: (): number => performance.now() };

export function renderBanner(title: string, subtitle: string, color: boolean, width?: number): string {
  return renderHeaderBlock({
    title,
    lines: subtitle ? [subtitle] : [],
    color,
    ...(width !== undefined ? { width } : {}),
  });
}

export function renderStep(step: number, total: number, title: string, color: boolean): string {
  const s = style(color);
  return `\n${s.cyan(`Step ${step}/${total}`)} ${s.dim("·")} ${s.bold(title)}`;
}

/**
 * Renders a full-width framed arrow-key selector (Codex-style highlight bar) on a raw-mode TTY
 * and resolves with the selected item's value. Lists longer than 8 entries also support live
 * type-to-filter search and a scrolling viewport.
 */
export function interactiveSelect(
  stdin: InStream,
  stdout: OutStream,
  question: string,
  items: readonly SelectItem[],
  defaultIndex: number,
  color: boolean,
  opts: InteractiveSelectOptions = {},
): Promise<string> {
  if (items.length === 0) return Promise.resolve("");
  const { signal } = opts;
  if (signal?.aborted) return Promise.reject(new PromptCancelledError("aborted"));
  if (hasEnded(stdin)) return Promise.reject(new PromptCancelledError("closed"));
  const rawIn = stdin as RawInStream;
  const ttyOut = stdout as TtyOutStream;
  const s = style(color);
  const { view } = opts;
  const allowSearch = view !== undefined || (opts.search ?? items.length > SEARCH_THRESHOLD);
  const allowDigits = !allowSearch && items.length <= 9;
  const numbered = opts.numbered ?? allowDigits;
  const framed = opts.framed ?? true;
  const showDefaultTag = view === undefined && (opts.showDefaultTag ?? !opts.clearOnDone);
  const accentColor = opts.accent === "amber" ? s.yellow : s.cyan;
  const safeDefault = defaultIndex >= 0 && defaultIndex < items.length ? defaultIndex : 0;
  const confirm = opts.confirm === "enter";
  // Everything shown may come from a model or a file: no terminal control gets through.
  const title = stripTerminalControlsMultiline(question);
  const subtitle = stripTerminalControlsMultiline(opts.subtitle ?? "");
  const body = stripTerminalControlsMultiline(opts.body ?? "");
  const detail = stripTerminalControlsMultiline(opts.detail ?? "");
  const shown = (item: SelectItem) => ({
    label: stripTerminalControls(item.label),
    hint: stripTerminalControls(item.hint ?? ""),
  });
  let viewed = view?.("");

  const syncStart = color ? "\x1b[?2026h" : "";
  const syncEnd = color ? "\x1b[?2026l" : "";
  let query = "";
  let cursor = viewed?.cursor ?? safeDefault;
  let drawn = false;
  let detailTop = 0;
  let detailPage = 0;
  let detailCount = 0;
  let wrapped: { width: number; rows: string[] } | undefined;
  let paintedAt: number | undefined;
  let strayAt: number | undefined;

  const filtered = (): { item: SelectItem; origIdx: number }[] => {
    if (viewed) return viewed.items.map((item, origIdx) => ({ item, origIdx }));
    const q = query.trim().toLowerCase();
    const all = items.map((item, origIdx) => ({ item, origIdx }));
    if (!allowSearch || q === "") return all;
    return all.filter(({ item }) => `${item.label} ${item.hint ?? ""} ${item.value}`.toLowerCase().includes(q));
  };

  const optionRows = (item: SelectItem, origIdx: number, active: boolean, width: number): string[] => {
    const { label, hint } = shown(item);
    const numPrefix = numbered ? `${origIdx + 1}. ` : "";
    const defPlain = showDefaultTag && origIdx === safeDefault ? " [default]" : "";
    const plain = `${active ? "›" : " "} ${numPrefix}${label}${hint ? ` — ${hint}` : ""}${defPlain}`;
    if (visibleLength(plain) <= width) {
      if (active) return [highlightRow(plain, width, color, "blue")];
      const prefix = `  ${numbered ? s.dim(numPrefix) : ""}`;
      const styledHint = hint ? ` ${s.dim(`— ${hint}`)}` : "";
      return [`${prefix}${label}${styledHint}${defPlain ? ` ${s.dim("[default]")}` : ""}`];
    }
    const indent = " ".repeat(2 + numPrefix.length);
    const parts = wrapText(plain.slice(2), Math.max(8, width - indent.length)).flatMap((l) =>
      hardWrap(l, Math.max(8, width - indent.length)),
    );
    const rows = parts.map((part, i) => `${i === 0 ? plain.slice(0, 2) : indent}${part}`);
    return active ? rows.map((row) => highlightRow(row, width, color, "blue")) : rows;
  };

  /** The headings above row `at`, given the row before it (none when the view starts there). */
  const headings = (rows: readonly { item: SelectItem }[], at: number, width: number): string[] => {
    const { section, group } = rows[at]!.item;
    const before = rows[at - 1]?.item;
    const out: string[] = [];
    if (section !== undefined && section !== before?.section) out.push(s.bold(truncateVisible(stripTerminalControls(section), width)));
    if (group !== undefined && (section !== before?.section || group !== before?.group)) {
      out.push(s.dim(truncateVisible(` ${stripTerminalControls(group)}`, width)));
    }
    return out;
  };

  const footerText = (): string => {
    if (strayAt !== undefined) return "that typing was not sent anywhere · ↑/↓ move, then enter select · esc cancel";
    if (opts.footer) return opts.footer;
    const parts = ["↑/↓ move", "enter select"];
    if (allowDigits) parts.push(`1-${items.length} ${confirm ? "move" : "jump"}`);
    if (allowSearch) parts.push("type to filter");
    parts.push("esc cancel");
    return parts.join(" · ");
  };

  const wrap = (text: string, width: number): string[] => wrapText(text, width).flatMap((l) => hardWrap(l, width));

  const render = (): void => {
    const width = getColumns(ttyOut);
    const height = terminalRows(ttyOut);
    const rule = hairline(width, color);
    const rows = filtered();
    if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1);

    const head: string[] = [];
    if (framed) head.push(rule);
    for (const line of wrap(title, width)) head.push(s.bold(opts.accent === "amber" ? accentColor(line) : line));
    if (subtitle !== "") head.push(...wrap(subtitle, width).map((l) => s.dim(l)));
    if (body !== "") head.push("", ...wrap(body, width));

    const tail: string[] = ["", ...wrap(footerText(), width).map((l) => s.dim(l))];
    if (framed) tail.push(rule);

    const options = rows.map((row, i) => [...headings(rows, i, width), ...optionRows(row.item, row.origIdx, i === cursor, width)]);
    const sectioned = rows.some((row) => row.item.section !== undefined);

    if (detail !== "") {
      if (wrapped?.width !== width) wrapped = { width, rows: hardWrap(detail, Math.max(8, width - 2)) };
      const all = wrapped.rows;
      // Room is what the rest of the frame leaves over, never more than two thirds of the screen.
      const rest = head.length + tail.length + options.reduce((a, o) => a + o.length, 0) + 4;
      const page = Math.max(1, Math.min(Math.floor((height * 2) / 3) - 1, height - rest));
      detailCount = all.length;
      detailPage = page;
      detailTop = Math.max(0, Math.min(detailTop, all.length - page));
      const bar = color ? "\x1b[33m│\x1b[0m" : "│";
      head.push("", ...all.slice(detailTop, detailTop + page).map((row) => `${bar} ${row}`));
      if (all.length > page) {
        const left = all.length - detailTop - page;
        head.push(
          s.dim(
            detailTop === 0
              ? `${left} more line${left === 1 ? "" : "s"}, press e to show all`
              : `lines ${detailTop + 1}-${detailTop + page} of ${all.length}, press e to scroll`,
          ),
        );
      }
    }

    const lines = [...head];
    if (allowSearch && query !== "") lines.push(truncateVisible(`${s.dim("Filter:")} ${query}`, width));
    lines.push("");
    if (rows.length === 0) {
      lines.push(s.dim("  (no matching options)"));
    } else {
      const heights = options.map((o) => o.length);
      // One row for the closing newline, and two for the "more above / below" notes when cut (two more
      // for the headings repeated at the top of a cut list).
      const free = height - lines.length - tail.length - 1;
      const room = heights.reduce((a, h) => a + h, 0) <= free ? free : Math.max(1, free - (sectioned ? 4 : 2));
      const [start, end] = visibleRange(heights, cursor, room, sectioned ? SECTIONED_VIEWPORT : VIEWPORT);
      if (start > 0) lines.push(s.dim(`  … ${start} more above`));
      for (const [i, option] of options.slice(start, end).entries()) {
        // The first row shown says where it is, though its headings scrolled off.
        if (i === 0 && start > 0) {
          const own = headings(rows, start, width).length;
          lines.push(...headings(rows.slice(start), 0, width), ...option.slice(own));
        } else lines.push(...option);
      }
      if (end < rows.length) lines.push(s.dim(`  … ${rows.length - end} more below`));
    }
    lines.push(...tail);

    // Scroll first, then save the top of the frame: redraws and resizes clear from that position.
    const room = lines.length;
    const clear = drawn ? "\x1b8\r\x1b[J" : "";
    stdout.write(`${syncStart}${clear}${"\n".repeat(room)}\x1b[${room}A\r\x1b7${lines.join("\n")}\n${syncEnd}`);
    drawn = true;
  };

  return new Promise<string>((resolve, reject) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;
    let offResize: (() => void) | undefined;

    const cleanup = (finalLine?: string) => {
      if (done) return;
      done = true;
      offResize?.();
      reader.dispose();
      signal?.removeEventListener("abort", onAbort);
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
      rawIn.pause?.();
      const clear = drawn ? "\x1b8\r\x1b[J" : "";
      const tail = finalLine !== undefined ? `${finalLine}\n` : "";
      stdout.write(`${syncStart}${clear}${tail}${disableMode(stdout, "hiddenCursor")}${syncEnd}`);
    };

    const finish = (item: SelectItem) => {
      cleanup(opts.clearOnDone ? undefined : renderDone(stripTerminalControls(title), shown(item).label, color));
      resolve(item.value);
    };

    /** Ctrl+F: the list is asked again and the cursor stays on the same item. */
    const toggle = () => {
      const hit = filtered()[cursor]?.item;
      if (!hit || !opts.onCtrlF || !view) return;
      opts.onCtrlF(hit.value);
      viewed = view(query);
      const same = (strict: boolean) => viewed!.items.findIndex((i) => i.value === hit.value && (!strict || i.section === hit.section));
      const at = same(true);
      cursor = at >= 0 ? at : Math.max(0, same(false));
      dirty = true;
    };

    const cancel = (reason: CancelReason) => {
      cleanup(opts.clearOnDone ? undefined : `${s.yellow("!")} ${s.dim("Cancelled.")}`);
      reject(new PromptCancelledError(reason));
    };

    const onEnd = () => cancel("closed");
    const onAbort = () => cancel("aborted");

    let dirty = false;
    const move = (to: number) => {
      const count = filtered().length;
      if (count === 0) return;
      cursor = (to + count) % count;
      dirty = true;
    };

    /** After the filter changed: the cursor goes to the best match, or back to the top. */
    const searched = () => {
      viewed = view?.(query);
      cursor = viewed?.cursor ?? 0;
      dirty = true;
    };

    const stray = () => {
      if (!confirm) return;
      strayAt = pickerClock.now();
      dirty = true;
    };

    /** A typed character; true when it chose an option. */
    const typed = (ch: string): boolean => {
      if (!allowSearch && ch === "k") move(cursor - 1);
      else if (!allowSearch && ch === "j") move(cursor + 1);
      else if (ch === "e" && detail !== "") {
        detailTop = detailTop + detailPage >= detailCount ? 0 : detailTop + detailPage;
        dirty = true;
      } else if (allowDigits && ch >= "1" && ch <= String(items.length)) {
        if (!confirm) {
          finish(items[Number(ch) - 1]!);
          return true;
        }
        move(Number(ch) - 1);
      } else if (allowSearch) {
        query += ch;
        searched();
      } else {
        stray();
      }
      return false;
    };

    const apply = (key: Key): boolean => {
      switch (key.type) {
        case "ctrl_c":
          cancel("ctrl_c");
          return true;
        case "esc":
          cancel("escape");
          return true;
        case "up":
        case "down":
          strayAt = undefined; // Moving on purpose: Enter counts at once.
          move(cursor + (key.type === "up" ? -1 : 1));
          break;
        case "enter":
        case "newline": {
          if (strayAt !== undefined && pickerClock.now() - strayAt < STRAY_TYPING_MS) {
            stray();
            break;
          }
          const hit = filtered()[cursor];
          if (!hit) break;
          finish(hit.item);
          return true;
        }
        case "ctrl_f":
          toggle();
          break;
        case "backspace":
          if (allowSearch && query.length > 0) {
            query = query.slice(0, -1);
            searched();
          }
          break;
        case "text":
          for (const ch of key.text) if (typed(ch)) return true;
          break;
        case "paste":
          // A paste never chooses an option; in a searchable list it is filter text.
          if (allowSearch) {
            query += stripTerminalControls(key.text);
            searched();
          } else stray();
          break;
      }
      return false;
    };

    const tooEarly = () => confirm && (paintedAt === undefined || pickerClock.now() - paintedAt < CONFIRM_GRACE_MS);

    const reader = createKeyReader((keys) => {
      dirty = false;
      for (const key of keys) if (done || apply(key)) return;
      if (dirty && !done) render();
    });

    const onData = (chunk: Buffer | string) => {
      if (done) return;
      if (!tooEarly()) reader.push(chunk);
      else if (chunk.toString().includes("\x03")) cancel("ctrl_c");
    };

    enableMode(stdout, "hiddenCursor");
    try {
      rawIn.setRawMode?.(true);
    } catch {
      stdout.write(disableMode(stdout, "hiddenCursor"));
      reject(new Error("Could not switch terminal to raw mode."));
      return;
    }
    nameReader(stdin, "picker");
    rawIn.resume?.();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    signal?.addEventListener("abort", onAbort, { once: true });
    offResize = subscribeResize(ttyOut, () => {
      if (!done) render();
    });
    render();
    paintedAt = pickerClock.now();
  });
}
