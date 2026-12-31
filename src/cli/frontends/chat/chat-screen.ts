// What the chat draws around a turn: the streaming renderer, the opening header and the composer.

import pkg from "../../../../package.json";
import { PERMISSION_MODES, sessionOutputsDir, type PermissionMode } from "../../../config";
import { stripTerminalControls } from "../../../shared/terminal-text";
import { previewResumedMessages, shortCwd } from "./chat-format";
import { CHAT_COMMAND_NAMES } from "./chat-help";
import { readChatLine } from "../../ui/chat-input";
import type { ChatScope } from "./chat-scope";
import { buildSlashMenuItems } from "./chat-slash";
import type { ChatUi } from "./chat-ui";
import { readClipboardImageAsync } from "../../ui/clipboard";
import type { SubmitGate } from "../../ui/composer-types";
import { imageByteLimitForConfig } from "../../session/llm";
import { createRenderer, type RenderUsageSnapshot } from "../../ui/render";
import type { LoadedConfig } from "../../session/session";
import type { StoredSession } from "../../store/session-store";
import { getColumns, renderCallout, renderHeaderBlock, type TtyOutStream } from "../../ui/tui";

export interface ChatUsage {
  last: RenderUsageSnapshot | undefined;
  costUsd: number | undefined;
}

/** About thirty writes a second while an answer streams: enough for the eye, fewer redraws and packets. */
const FRAME_MS = 33;

export function createChatRenderer(scope: ChatScope, showThinking: boolean, usage: ChatUsage) {
  const { ui, loaded } = scope;
  const { deps, color, pretty } = ui;
  const { session } = scope.host;
  return createRenderer({
    text: deps.stdout,
    info: deps.stdout,
    color,
    pretty,
    ...(pretty ? { frameMs: FRAME_MS } : {}),
    describe: session.describe,
    costOf: session.costOf,
    ...(session.contextWindow !== undefined ? { contextWindow: session.contextWindow } : {}),
    maxTurns: () => session.agent.maxTurns,
    ...(loaded.config.limits.maxCostUsd !== undefined ? { maxCostUsd: loaded.config.limits.maxCostUsd } : {}),
    ...(session.memory.label ? { memoryLabel: session.memory.label } : {}),
    ...(session.native ? {} : { engine: { label: session.engine.label, totalCostUsd: () => session.agent.cost } }),
    showThinking,
    typing: (width) => ui.steerView?.(width) ?? "",
    onUsageUpdate: (snap) => {
      usage.last = snap;
      if (snap.cost === undefined || usage.costUsd === undefined) usage.costUsd = undefined;
      else usage.costUsd += snap.cost;
    },
    now: deps.now,
  });
}

function printBox(ui: ChatUi, lines: string[]): void {
  ui.out("");
  ui.out(
    renderHeaderBlock({
      title: "Karsa Chat",
      badge: `v${pkg.version}`,
      lines: lines.map((line) => ui.s.dim(line)),
      color: true,
      width: getColumns(ui.deps.stdout as TtyOutStream),
    }),
  );
}

function printUntrusted(ui: ChatUi, root: string): void {
  ui.out("");
  ui.out(
    renderCallout(
      "amber",
      "Untrusted folder",
      [`Project instructions/skills/commands skipped for this session. Run \`karsa trust ${shortCwd(root, ui.deps.homedir)}\` anytime.`],
      true,
      getColumns(ui.deps.stdout as TtyOutStream),
    ),
  );
}

function printResumed(scope: ChatScope, resume: StoredSession): void {
  const { ui } = scope;
  const { session } = scope.host;
  ui.out("");
  ui.out(
    renderCallout(
      "green",
      `Resumed ${session.sessionId} (${session.resumedMessages} messages)`,
      previewResumedMessages(resume.replay.messages).map((l) => l.trim()),
      true,
      getColumns(ui.deps.stdout as TtyOutStream),
    ),
  );
}

/** What the header can say once the session is open. */
function sessionFacts(scope: ChatScope): { memory: string | undefined; mcp: string | undefined; flags: string[] } {
  const { session } = scope.host;
  const mcpCount = session.tools.filter((t) => t.name.startsWith("mcp__")).length;
  const flags = [`session ${session.sessionId}`];
  if (session.mode !== "standard") flags.push(`mode ${session.mode}`);
  if (session.planMode) flags.push("plan mode");
  return {
    memory: session.memory.label ? stripTerminalControls(session.memory.label) : undefined,
    mcp: mcpCount > 0 ? `${mcpCount} mcp tool${mcpCount === 1 ? "" : "s"}` : undefined,
    flags,
  };
}

export function printChatHeader(scope: ChatScope, resume: StoredSession | undefined, skippedTrustRoot: string | undefined): void {
  const { ui } = scope;
  const { session } = scope.host;
  if (ui.pretty) {
    const facts = sessionFacts(scope);
    printBox(ui, [
      [session.native ? undefined : session.engine.label, session.model, facts.memory, facts.mcp].filter(Boolean).join(" · "),
      facts.flags.join(" · "),
      shortCwd(scope.cwd, ui.deps.homedir),
    ]);
    if (skippedTrustRoot !== undefined) printUntrusted(ui, skippedTrustRoot);
    if (resume) printResumed(scope, resume);
    ui.out("");
  } else {
    const engine = session.native ? "" : `${session.engine.label}. `;
    ui.out(`Karsa chat. ${engine}Model: ${session.model}.${session.memory.label ? ` Memory: ${stripTerminalControls(session.memory.label)}.` : ""}`);
    if (resume) ui.out(`Resumed session ${session.sessionId} (${session.resumedMessages} messages).`);
    ui.out("Type /help for commands, /exit to leave.");
  }
}

/** The part of the header that is known before the session is open. */
export function printStartHeader(view: ComposerView, skippedTrustRoot: string | undefined): void {
  const { ui } = view;
  if (ui.pretty) {
    printBox(ui, [view.model, shortCwd(view.cwd, ui.deps.homedir)]);
    if (skippedTrustRoot !== undefined) printUntrusted(ui, skippedTrustRoot);
    ui.out("");
  } else {
    ui.out(`Karsa chat. Model: ${view.model}.`);
    ui.out("Type /help for commands, /exit to leave.");
  }
}

/** The rest of it, printed above the open composer. */
export function printReadyHeader(scope: ChatScope, resume: StoredSession | undefined): void {
  const { ui } = scope;
  const facts = sessionFacts(scope);
  const line = [...facts.flags, facts.memory, facts.mcp].filter(Boolean).join(" · ");
  if (ui.screen.print) ui.screen.print(ui.s.dim(line));
  else ui.out(ui.s.dim(line));
  if (resume && ui.pretty) {
    const width = getColumns(ui.deps.stdout as TtyOutStream);
    const callout = renderCallout(
      "green",
      `Resumed ${scope.host.session.sessionId} (${scope.host.session.resumedMessages} messages)`,
      previewResumedMessages(resume.replay.messages).map((l) => l.trim()),
      true,
      width,
    );
    if (ui.screen.print) ui.screen.print(callout);
    else ui.out(callout);
  } else if (resume) {
    const text = `Resumed session ${scope.host.session.sessionId} (${scope.host.session.resumedMessages} messages).`;
    if (ui.screen.print) ui.screen.print(text);
    else ui.out(text);
  }
}

/** What the composer shows; `scope` is set once the session is open. */
export interface ComposerView {
  ui: ChatUi;
  loaded: LoadedConfig;
  cwd: string;
  model: string;
  /** The label of an external engine: its own settings decide what may run. */
  engine?: string;
  scope?: ChatScope;
  /** Stands in for the session until then; `chosen` records a Shift+Tab to carry over. */
  starting: { permissionMode: PermissionMode; chosen: boolean; status: string };
}

/** The framed composer of a raw-mode terminal. */
export function readComposerLine(
  view: ComposerView,
  prompt: string,
  history: string[],
  usage: ChatUsage,
  extra: { initial?: string | undefined; gate?: SubmitGate; signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const { ui, loaded, starting } = view;
  const session = () => view.scope?.host.session;
  const permissionMode = () => session()?.permissionMode ?? starting.permissionMode;
  const ttyOut = ui.deps.stdout as TtyOutStream;
  const { s } = ui;
  return readChatLine({
    stdin: ui.deps.stdin,
    stdout: ui.deps.stdout,
    prompt,
    color: ui.color,
    history,
    screen: ui.screen,
    signal: extra.signal ? AbortSignal.any([ui.stop.signal, extra.signal]) : ui.stop.signal,
    ...(extra.initial ? { initial: extra.initial } : {}),
    ...(extra.gate ? { gate: extra.gate } : {}),
    placeholder: view.engine !== undefined ? "Ask anything · / commands · Ctrl+V image" : "Ask anything · / commands · Ctrl+V image · Shift+Tab mode",
    getMetaRight: () => {
      const open = session();
      if (!open) return s.dim(starting.status);
      if (usage.last && usage.last.lastContext !== undefined && usage.last.contextWindow !== undefined) {
        const pct = Math.round((usage.last.lastContext / usage.last.contextWindow) * 100);
        const pctColored = pct >= 85 ? s.red(`ctx ${pct}%`) : pct >= 60 ? s.yellow(`ctx ${pct}%`) : s.dim(`ctx ${pct}%`);
        const costTag = usage.costUsd !== undefined && usage.costUsd > 0 ? `${s.dim(" · ")}${s.dim(`$${usage.costUsd.toFixed(4)}`)}` : "";
        return `${pctColored}${costTag}${s.dim(` · ${open.sessionId}`)}`;
      }
      return s.dim(`session ${open.sessionId}${open.memory.label ? ` · ${stripTerminalControls(open.memory.label)}` : ""}`);
    },
    getFooterLeft: () => {
      if (view.engine !== undefined) return s.dim(`${view.engine} · /help`);
      const planTag = session()?.planMode ? `${s.dim(" · ")}${s.yellow("plan")}` : "";
      const mode = permissionMode();
      if (mode === "auto") {
        return `${s.yellow("▸▸ perm:auto")} ${s.dim("· shift+tab")}${planTag}`;
      }
      if (mode === "auto-edit") {
        return `${s.cyan("▸ perm:auto-edit")} ${s.dim("· shift+tab")}${planTag}`;
      }
      if (mode === "strict") {
        return `${s.green("● perm:strict")} ${s.dim("· shift+tab")}${planTag}`;
      }
      return `${s.dim("/help · perm:ask · shift+tab mode")}${planTag}`;
    },
    getFooterRight: () => {
      const cols = getColumns(ttyOut);
      const model = session()?.model ?? view.model;
      return s.dim(cols >= 100 ? `${shortCwd(view.cwd, ui.deps.homedir)} · ${model}` : model);
    },
    onCyclePermissionMode: () => {
      if (view.engine !== undefined) return permissionMode();
      const idx = PERMISSION_MODES.indexOf(permissionMode());
      const next = PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length]!;
      const open = session();
      if (open) open.setPermissionMode(next);
      else Object.assign(starting, { permissionMode: next, chosen: true });
      return next;
    },
    getSlashItems: (input) =>
      buildSlashMenuItems(
        input,
        view.scope?.host.commands.list() ?? [...CHAT_COMMAND_NAMES].sort().map((name) => ({ name, description: "" })),
        view.scope?.host.modelCompletions,
      ),
    onInterrupt: () => ui.onInterrupt(),
    onPasteImage: async () => {
      const open = session();
      if (!open) return { error: "Still starting; paste the image again in a moment." };
      const maxBytes = imageByteLimitForConfig(loaded.config);
      const clipped = await readClipboardImageAsync(sessionOutputsDir(open.dir), {
        maxBytes,
        now: ui.deps.now,
        ...(ui.deps.platform ? { platform: ui.deps.platform } : {}),
      });
      return clipped.ok ? { path: clipped.path } : { error: clipped.error };
    },
  });
}
