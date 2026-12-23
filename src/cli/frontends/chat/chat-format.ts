// Short texts the chat shows about folders, ages and resumed messages.

import { basename, dirname, sep } from "node:path";
import type { Message } from "../../../core";
import { stripTerminalControlsMultiline } from "../../../shared/terminal-text";

export function shortCwd(cwd: string, home?: string): string {
  let shown = cwd;
  if (home && (cwd === home || cwd.startsWith(home + sep))) shown = `~${cwd.slice(home.length)}`;
  if (shown.length <= 44) return shown;
  const leaf = basename(shown);
  const parent = basename(dirname(shown));
  return parent && parent !== shown ? `…/${parent}/${leaf}` : `…/${shown.slice(-40)}`;
}

export function formatShortAge(iso: string, nowMs: number): string {
  const diffS = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffS)) return iso.slice(0, 10);
  if (diffS < 60) return `${diffS}s ago`;
  if (diffS < 3600) return `${Math.floor(diffS / 60)}m ago`;
  if (diffS < 86400) return `${Math.floor(diffS / 3600)}h ago`;
  if (diffS < 86400 * 14) return `${Math.floor(diffS / 86400)}d ago`;
  return iso.slice(0, 10);
}

export function previewResumedMessages(messages: readonly Message[], limit = 4): string[] {
  const picked: string[] = [];
  for (let i = messages.length - 1; i >= 0 && picked.length < limit; i--) {
    const m = messages[i]!;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const joined = m.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .filter((t) => !t.startsWith("<environment>") && !t.startsWith("<skills>") && !t.startsWith("<project_instructions") && !t.startsWith("<memory"))
      .join(" ");
    // A summary of compacted or handed-off history is not something the user typed.
    const said = joined.startsWith("<compaction>") ? "(summary of earlier work)" : joined;
    const text = stripTerminalControlsMultiline(said).replace(/\s+/g, " ").trim();
    if (!text) continue;
    const clipped = text.length > 96 ? `${text.slice(0, 93)}...` : text;
    picked.unshift(`  ${m.role === "user" ? "you" : "karsa"}: ${clipped}`);
  }
  return picked;
}
