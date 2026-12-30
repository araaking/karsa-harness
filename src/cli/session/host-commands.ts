// The slash commands every front-end gets from its session host: nothing in them needs a terminal.
// `/undo`, `/checkpoints` and `/diff` are registered only where the session takes checkpoints.

import { DEFAULT_COMPACTION, findMode, modeNames, sessionLogPath } from "../../config";
import { contextReport, DEFAULT_COMPACTION_SETTINGS, estimateMessagesChars, minifyToolParameters, replayEntries, type Agent } from "../../core";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../shared/terminal-text";
import { errorMessage, type CliDeps } from "../deps";
import { isPromptLabel } from "../store/checkpoints";
import { readStoredSession } from "../store/session-store";
import { loadAgentProfiles } from "./agent-profiles";
import { registerMcpPromptCommands } from "./mcp-prompt-command";
import type { LoadedConfig, Session } from "./session";
import type { UndoOptions, UndoResult } from "./session-checkpoints";
import { createModelCatalog } from "./model-catalog";
import { createModelCommand, type ModelCommand, type ModelCompletion, type ModelEntry, type ModelPicker } from "./model-command";
import { noArgs, registerUnavailable, type CommandRegistry } from "./session-commands";
import { workspaceDiffText } from "./workspace-diff";

const MAX_LISTED_FILES = 20;

function formatFileList(files: readonly string[]): string {
  const shown = files.slice(0, MAX_LISTED_FILES).map(stripTerminalControls);
  const extra = files.length - shown.length;
  return `${shown.join(", ")}${extra > 0 ? ` (and ${extra} more)` : ""}`;
}

function parseUndoArgs(raw: string): { ok: true; opts: UndoOptions } | { ok: false; error: string } {
  const opts: UndoOptions = { mode: "safe", preview: false };
  const tokens = raw.trim().split(/\s+/).filter((t) => t !== "");
  for (const tok of tokens) {
    const t = tok.toLowerCase();
    if (t === "--preview" || t === "preview") opts.preview = true;
    else if (t === "force" || t === "--force") opts.mode = "force";
    else if (t === "all" || t === "--all") opts.mode = "all";
    else return { ok: false, error: "Usage: /undo [--preview] [force|all]" };
  }
  return { ok: true, opts };
}

function formatUndoOutput(r: UndoResult, preview: boolean): string {
  const label = stripTerminalControls(r.label);
  const shortRef = r.ref.slice(0, 8);
  const lines: string[] = [];
  if (preview) {
    lines.push(`Preview undo to checkpoint "${label}" (${shortRef}, mode: ${r.mode}):`);
    if (r.restoredFiles.length > 0) lines.push(`  Restore (${r.restoredFiles.length}): ${formatFileList(r.restoredFiles)}`);
    if (r.removedFiles.length > 0) lines.push(`  Remove (${r.removedFiles.length}): ${formatFileList(r.removedFiles)}`);
    if (r.conflicts.length > 0) lines.push(`  Conflicts (${r.conflicts.length}): ${formatFileList(r.conflicts)}`);
    if (r.keptFiles.length > 0) lines.push(`  ${keptLine(r.keptFiles)}`);
    if (r.restoredFiles.length === 0 && r.removedFiles.length === 0 && r.conflicts.length === 0) {
      lines.push("  No file changes would be applied.");
    }
    lines.push("  Note: manual edits made during the turn cannot be separated from agent bash changes.");
  } else if (!r.applied) {
    if (r.conflicts.length > 0) {
      lines.push(
        `Undo to "${label}" (${shortRef}) skipped ${r.conflicts.length} conflicting file(s): ${formatFileList(r.conflicts)}.`,
        "Use /undo force to overwrite conflicts or /undo all for a full tree restore.",
      );
      if (r.keptFiles.length > 0) lines.push(keptLine(r.keptFiles));
    } else {
      lines.push(`No agent-touched files to restore for checkpoint "${label}" (${shortRef}).`);
      if (r.keptFiles.length > 0) lines.push(keptLine(r.keptFiles));
    }
  } else {
    lines.push(
      `Undid to checkpoint "${label}" (${shortRef}); removed ${r.removedUntracked} untracked file(s).` +
        (r.safetyRef ? ` A safety checkpoint of the undone state was kept (${r.safetyRef.slice(0, 8)}).` : ""),
    );
    if (r.restoredFiles.length > 0) lines.push(`  Restored (${r.restoredFiles.length}): ${formatFileList(r.restoredFiles)}`);
    if (r.removedFiles.length > 0) lines.push(`  Removed (${r.removedFiles.length}): ${formatFileList(r.removedFiles)}`);
    if (r.conflicts.length > 0) {
      lines.push(
        `  Skipped ${r.conflicts.length} conflict(s): ${formatFileList(r.conflicts)} (use /undo force to overwrite).`,
      );
    }
    if (r.keptFiles.length > 0) lines.push(`  ${keptLine(r.keptFiles)}`);
  }
  if (r.headMoved) {
    lines.push(
      `Warning: git HEAD moved from ${r.headMoved.from.slice(0, 8)} to ${r.headMoved.to.slice(0, 8)} since this checkpoint was taken.`,
    );
  }
  return lines.join("\n");
}

/** Files left as they are because no snapshot holds what they were. */
const keptLine = (files: readonly string[]): string =>
  `Left as they are (${files.length}), they existed before but were not stored (too large or ignored): ${formatFileList(files)}`;

function formatRevertedNote(r: UndoResult): string | undefined {
  if (!r.applied) return undefined;
  const parts: string[] = [];
  if (r.restoredFiles.length > 0) parts.push(`restored: ${formatFileList(r.restoredFiles)}`);
  if (r.removedFiles.length > 0) parts.push(`removed: ${formatFileList(r.removedFiles)}`);
  if (r.conflicts.length > 0) parts.push(`kept conflicting user edits: ${formatFileList(r.conflicts)}`);
  if (parts.length === 0) return undefined;
  return `[Note: workspace files were reverted to checkpoint "${stripTerminalControls(r.label)}" (${r.ref.slice(0, 8)}) — ${parts.join("; ")}. Re-read affected files before editing.]`;
}

export interface HostCommandInputs {
  registry: CommandRegistry;
  session: Session;
  loaded: LoadedConfig;
  deps: CliDeps;
  cwd: string;
  checkpoints: boolean;
  /** The front-end shows ANSI colour. */
  color: boolean;
  /** `/model` with no argument asks with this instead of printing the list. */
  pickModel?: ModelPicker | undefined;
}

/**
 * The points `/rewind` offers, newest first: the start of each prompt. `/checkpoints` lists the same
 * ones with the same numbers.
 */
async function rewindPoints(session: Session): Promise<{ ref: string; label: string }[]> {
  const all = await session.listCheckpoints();
  const prompts = all.filter((c) => isPromptLabel(c.label));
  return prompts.length > 0 ? prompts : all;
}

const pointLine = (c: { ref: string; label: string }, n: number): string =>
  `${n + 1}. ${c.ref.slice(0, 8)}  ${stripTerminalControls(c.label)}`;

/** `/rewind redo`: the last rewind's files and conversation, as far as each can still go back. */
async function redoLastRewind(session: Session): Promise<string> {
  const { agent, native } = session;
  let last: Awaited<ReturnType<Session["redoRewind"]>>;
  try {
    last = await session.redoRewind();
  } catch (e) {
    return `Redo failed: ${stripTerminalControls(errorMessage(e))}`;
  }
  if (!last) return "Nothing to redo.";
  const lines = ["Rewind undone."];
  if (last.chat && native) {
    if (await native.redoRewind()) {
      session.historyRewritten();
      lines[0] = "Rewind undone (conversation restored).";
    } else {
      lines.push("The conversation can no longer be redone (it was compacted since the rewind).");
    }
  }
  // The model was never told of the revert, and now has nothing to be told.
  if (last.note !== undefined) agent.unsteer(last.note);
  const files = last.files;
  const say = (title: string, list: readonly string[], after = "") => {
    if (list.length > 0) lines.push(`  ${title} (${list.length}): ${formatFileList(list)}${after}`);
  };
  if (files) {
    say("Restored", files.restoredFiles);
    say("Removed", files.removedFiles);
    say("Skipped, conflict with a change made since the rewind", files.conflicts);
    say("Not brought back, they were never stored (too large or ignored)", files.lostFiles);
  }
  return lines.join("\n");
}

const REWIND_USAGE = "Usage: /rewind <index> [chat|files|both] [--preview] [force] | /rewind redo";

/** `/rewind`: the conversation, the files, or both, back to the start of a prompt. */
async function rewind(i: HostCommandInputs, args: string): Promise<string> {
  const { session } = i;
  const { agent, native } = session;
  const tokens = args.trim().split(/\s+/).filter((t) => t !== "");
  if (tokens.length === 1 && tokens[0]!.toLowerCase() === "redo") {
    if (agent.running) return "Cannot redo while a turn is running.";
    return redoLastRewind(session);
  }
  const cps = await rewindPoints(session);
  if (tokens.length === 0) {
    if (cps.length === 0) return "No checkpoints available to rewind.";
    let recorded = new Set<string>();
    try {
      if (!native) throw new Error("the engine keeps its own history");
      const stored = await readStoredSession(session.dir, sessionLogPath(session.dir));
      recorded = new Set((stored.replay.checkpoints ?? []).map((c) => c.ref));
    } catch {
      // no log written yet
    }
    return [
      "Available rewind points (Usage: /rewind <index> [chat|files|both] [--preview] [force] | /rewind redo):",
      ...cps.map((c, n) => `${pointLine(c, n)} ${recorded.has(c.ref) ? "[chat+files]" : "[files]"}`),
    ].join("\n");
  }
  if (agent.running) return "Cannot rewind while a turn is running.";
  let index: number | undefined;
  let mode: "chat" | "files" | "both" = "both";
  let preview = false;
  let force = false;
  for (const tok of tokens) {
    const t = tok.toLowerCase();
    if (t === "chat" || t === "files" || t === "both") mode = t;
    else if (t === "--preview" || t === "preview") preview = true;
    else if (t === "force" || t === "--force") force = true;
    else if (/^\d+$/.test(t) && index === undefined) index = Number(t);
    else return REWIND_USAGE;
  }
  if (index === undefined) return REWIND_USAGE;
  if (cps.length === 0) return "No checkpoints available to rewind.";
  if (index < 1 || index > cps.length) return `Invalid rewind index ${index}. Choose 1..${cps.length}.`;
  if (!native && mode === "chat") return `Not available with ${session.engine.label}: /rewind can only take back files.`;
  const chosen = cps[index - 1]!;
  const short = chosen.ref.slice(0, 8);
  const label = stripTerminalControls(chosen.label);

  let targetSeq: number | undefined;
  let stored: Awaited<ReturnType<typeof readStoredSession>> | undefined;
  if (mode !== "files" && native) {
    try {
      stored = await readStoredSession(session.dir, sessionLogPath(session.dir));
    } catch (e) {
      return `Cannot read session log for rewind: ${stripTerminalControls(errorMessage(e))}`;
    }
    targetSeq = (stored.replay.checkpoints ?? []).find((c) => c.ref === chosen.ref)?.atSeq;
    if (targetSeq === undefined) {
      return `No conversation position recorded for checkpoint ${short} (try "/rewind ${index} files").`;
    }
  }

  const outLines: string[] = [];
  if (!native && mode === "both") outLines.push(`${session.engine.label} keeps its own conversation: only files are taken back.`);
  let chatRewound = false;
  let fileResult: UndoResult | undefined;
  if (mode !== "chat") {
    try {
      // Every turn from the chosen point on, not only that one.
      fileResult = await session.undo({ ref: chosen.ref, scope: "since", mode: force ? "force" : "safe", preview });
      outLines.push(formatUndoOutput(fileResult, preview));
    } catch (e) {
      return `Rewind files failed: ${stripTerminalControls(errorMessage(e))}`;
    }
  }
  if (native && stored && targetSeq !== undefined) {
    if (preview) {
      outLines.push(`Preview conversation rewind to checkpoint "${label}" (${short}, seq ${targetSeq}).`);
    } else {
      const prefix = stored.entries.filter((e) => e.seq <= targetSeq);
      await native.rewindTo(targetSeq, replayEntries(stored.replay.header, prefix).messages);
      session.historyRewritten();
      chatRewound = true;
      outLines.push(`Conversation rewound to checkpoint "${label}" (${short}, seq ${targetSeq}). Use /rewind redo to undo.`);
    }
  }
  if (!preview) {
    const note = fileResult && formatRevertedNote(fileResult);
    if (note !== undefined) agent.steer(note);
    if (fileResult?.record && !chatRewound) outLines.push("Use /rewind redo to put the files back.");
    session.noteRewind({ chat: chatRewound, files: fileResult?.record, note });
  }
  return outLines.join("\n");
}

/** `/model` for an engine Karsa switches the model of: the engine says which ones it offers. */
function registerEngineModel(registry: CommandRegistry, session: Session, setModel: (model: string) => Promise<void>): void {
  registry.register(
    "model",
    async (args) => {
      const target = args.trim();
      const say = (text: string) => ({ handled: true, output: stripTerminalControls(text) });
      if (target === "") return say(`Current model: ${session.agent.model}`);
      try {
        await setModel(target);
        return say(`Model set to ${target}.`);
      } catch (e) {
        return say(errorMessage(e));
      }
    },
    { description: "Show or switch the engine's model", argumentHint: "[model]", builtin: true },
  );
}

/** `/btw`: one side question that leaves the history alone. */
function registerBtw(registry: CommandRegistry, session: Session, agent: Agent): void {
  registry.register(
    "btw",
    async (question, context) => {
      const q = question.trim();
      if (q === "") return { handled: true, output: "Usage: /btw <question>" };
      try {
        const res = await agent.askAside(q, context?.signal);
        return { handled: true, output: res.text.trim() || "(no answer)" };
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") return { handled: true, output: "Side question cancelled." };
        return { handled: true, output: `Side question failed: ${stripTerminalControls(errorMessage(e))}` };
      } finally {
        await session.flushSpend();
      }
    },
    { description: "Ask a quick side question without polluting conversation history", argumentHint: "<question>", builtin: true },
  );
}

/** The commands that drive Karsa's own agent. */
function registerKarsaCommands(i: HostCommandInputs, agent: Agent, models: ModelCommand): void {
  const { registry, session, loaded } = i;
  registry.register(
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
      return { handled: true, output: "Usage: /plan [on|off|status]" };
    },
    { description: "Toggle read-only plan mode", argumentHint: "[on|off]", builtin: true, midTurn: true },
  );
  registry.register(
    "compact",
    async (focus) => {
      if (!(loaded.config.compaction?.enabled ?? DEFAULT_COMPACTION.enabled)) {
        return { handled: true, output: "Compaction is disabled in config.toml ([compaction] enabled = false)." };
      }
      const overCap = await session.overSpendCap();
      if (overCap !== undefined) return { handled: true, output: overCap };
      const beforeMsgs = agent.messages.length;
      const tokens = () => Math.round(estimateMessagesChars(agent.messages) / 4).toLocaleString("en-US");
      const beforeTok = tokens();
      let dropped = 0;
      const off = agent.subscribe((event) => {
        if (event.type === "compaction") dropped = event.droppedMessages;
      });
      const done = await agent.compactNow(focus === "" ? undefined : { focus }).finally(off);
      if (done) {
        return {
          handled: true,
          output: `Conversation compacted. (dropped ${dropped} messages, ~${beforeTok} -> ~${tokens()} tokens)`,
        };
      }
      const keepRecent = loaded.config.compaction?.keepRecent ?? DEFAULT_COMPACTION_SETTINGS.keepRecent;
      if (beforeMsgs <= keepRecent) {
        return {
          handled: true,
          output: `Nothing to compact yet: history has ${beforeMsgs} message${beforeMsgs === 1 ? "" : "s"} (keeps the newest ${keepRecent}).`,
        };
      }
      return { handled: true, output: "Nothing to compact (compacting would not shrink the history)." };
    },
    { description: "Compact the earlier conversation", argumentHint: "[what to keep]", builtin: true },
  );
  registry.register(
    "model",
    async (args, context) => ({ handled: true, output: await models.run(args, context?.signal) }),
    { description: "Pick, switch or star a model", argumentHint: "[id|number|text|fav|unfav|favs] [--force]", builtin: true },
  );
  registry.register(
    "mode",
    (args) => {
      const typed = args.trim();
      const names = modeNames(loaded.config.modes).join(", ");
      if (typed === "") return { handled: true, output: `Current mode: ${session.mode} (available: ${names})` };
      const target = findMode(loaded.config.modes, typed);
      if (target === undefined) return { handled: true, output: `Unknown mode "${typed}". Available: ${names}` };
      session.setMode(target);
      return { handled: true, output: `Mode switched to ${target}.` };
    },
    { description: "Show or switch session mode", argumentHint: `[${modeNames(loaded.config.modes).join("|")}]`, builtin: true },
  );
  registry.register(
    "effort",
    (args) => {
      const target = args.trim().toLowerCase();
      const valid = ["low", "medium", "high", "xhigh", "max", "off"];
      if (target === "") return { handled: true, output: `Current effort: ${agent.effort ?? "default"}` };
      if (!valid.includes(target)) {
        return { handled: true, output: `Unknown effort "${target}". Valid: ${valid.join(", ")}` };
      }
      agent.setEffort(target as "low" | "medium" | "high" | "xhigh" | "max" | "off");
      return { handled: true, output: `Reasoning effort set to ${target}.` };
    },
    { description: "Show or set reasoning effort", argumentHint: "[low|medium|high|off]", builtin: true },
  );
  registry.register(
    "context",
    noArgs("context", async () => {
      const report = contextReport({
        system: agent.systemPrompt,
        tools: agent.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: minifyToolParameters(t.parameters) as Record<string, unknown>,
        })),
        messages: agent.messages,
        ...(agent.lastCallUsage ? { lastUsage: agent.lastCallUsage } : {}),
        ...(agent.contextWindow !== undefined ? { window: agent.contextWindow } : {}),
      });
      const pct = report.window ? ` (${Math.round((report.total / report.window) * 100)}% of ${report.window.toLocaleString("en-US")})` : "";
      const header = `Context: ~${report.total.toLocaleString("en-US")} tokens${pct}${report.calibrated ? " (calibrated)" : " (estimated)"}`;
      const lines = report.rows.map((r) => `  ${r.label.padEnd(18)} ${String(r.tokens).padStart(7)} tokens${r.hint ? `  — ${r.hint}` : ""}`);
      return { handled: true, output: [header, ...lines].join("\n") };
    }),
    { description: "Show context window token breakdown", builtin: true },
  );
  registry.register(
    "agent",
    noArgs("agent", async () => {
      const profiles = loadAgentProfiles({ home: loaded.home, cwd: i.cwd, trusted: session.trust.trusted });
      if (profiles.size === 0) return { handled: true, output: "No agent profiles found (add Markdown files under ~/.karsa/agents/ or .agents/agents/)." };
      const lines = [...profiles.values()].map(
        (p) => `- ${p.name} (${p.source}): ${p.error === undefined ? p.description : `not usable — ${p.error}`}`,
      );
      return { handled: true, output: lines.join("\n") };
    }),
    { description: "List available Markdown agent profiles", builtin: true },
  );
  // Off by default (F2-18 deferred, K15).
  if (loaded.config.subagent?.btw === true) registerBtw(registry, session, agent);
}

export interface HostCommands {
  /** What the composer offers after `/model `; nothing for an external engine. */
  modelCompletions: (partial: string) => ModelCompletion[];
  /** The models to choose from; none for an external engine. */
  modelEntries: () => Promise<ModelEntry[]>;
}

export function registerHostCommands(i: HostCommandInputs): HostCommands {
  const { registry, session, loaded, deps, pickModel } = i;
  const { agent } = session;
  let models: ModelCommand | undefined;
  if (session.native) {
    const providers = session.providers!;
    const catalog = createModelCatalog({
      config: loaded.config, slots: providers.slots, home: loaded.home, deps,
      current: () => ({ provider: providers.current().id, model: agent.model }),
    });
    models = createModelCommand({
      session, providers, config: loaded.config, home: loaded.home, catalog,
      ...(pickModel ? { pick: pickModel } : {}),
    });
    registerKarsaCommands(i, session.native, models);
  }
  // /compact, /context and /model are the engine's own: not registered, so they go to it as typed.
  else registerUnavailable(registry, session.engine.label, ["plan", "mode", "effort", "btw", "agent"]);
  if (session.setEngineModel) registerEngineModel(registry, session, session.setEngineModel);
  const host: HostCommands = {
    modelCompletions: (partial) => models?.completions(partial) ?? [],
    modelEntries: async () => (await models?.modelEntries()) ?? [],
  };
  registry.register(
    "memory",
    async (args) => {
      const sub = args.trim().toLowerCase();
      // Memory content is data from earlier sessions: cleaned before it reaches a terminal.
      const show = (text: string) => ({ handled: true, output: stripTerminalControlsMultiline(text) });
      if (sub === "proposals") {
        if (!session.memory.proposals) return { handled: true, output: "The active memory provider does not support proposals." };
        return show(await session.memory.proposals());
      }
      if (sub === "maintain" || sub === "upkeep") {
        if (!session.memory.maintain) return { handled: true, output: "The active memory provider does not support upkeep." };
        return show(await session.memory.maintain());
      }
      return { handled: true, output: "Usage: /memory [proposals|maintain]" };
    },
    { description: "Inspect memory proposals or run non-destructive upkeep", argumentHint: "[proposals|maintain]", builtin: true },
  );
  registerMcpPromptCommands(registry, session.mcpPrompts ?? []);
  if (!i.checkpoints) return host;
  registry.register(
    "rewind",
    async (args) => ({ handled: true, output: await rewind(i, args) }),
    { description: "List or rewind checkpoints (chat, files, or both) or redo", argumentHint: "[<n> [chat|files|both]|redo]", builtin: true },
  );
  registry.register(
    "undo",
    async (args) => {
      const parsed = parseUndoArgs(args);
      if (!parsed.ok) return { handled: true, output: parsed.error };
      try {
        const r = await session.undo(parsed.opts);
        if (!parsed.opts.preview) {
          const note = formatRevertedNote(r);
          if (note !== undefined) agent.steer(note);
        }
        return { handled: true, output: formatUndoOutput(r, parsed.opts.preview === true) };
      } catch (e) {
        return { handled: true, output: `Undo failed: ${stripTerminalControls(errorMessage(e))}` };
      }
    },
    { description: "Restore agent-touched files from the last prompt", argumentHint: "[--preview] [force|all]", builtin: true },
  );
  registry.register(
    "checkpoints",
    noArgs("checkpoints", async () => {
      const list = await rewindPoints(session);
      if (list.length === 0) return { handled: true, output: "No checkpoints yet for this session." };
      return { handled: true, output: list.map(pointLine).join("\n") };
    }),
    { description: "List workspace checkpoints", builtin: true },
  );
  registry.register(
    "diff",
    async (args) => {
      const arg = args.trim().toLowerCase();
      if (arg !== "" && arg !== "all") return { handled: true, output: "Usage: /diff [all]" };
      return { handled: true, output: await workspaceDiffText(i, arg === "all") };
    },
    { description: "Show what changed in the workspace", argumentHint: "[all]", builtin: true },
  );
  return host;
}
