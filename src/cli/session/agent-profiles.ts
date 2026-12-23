// Markdown agent profiles and custom modes (F2-07 / E4.4 + E6.5).
// Loads `<home>/agents/*.md` and (only when trusted) `<project>/.agents/agents/*.md`.
// A profile only narrows, and it fails closed: anything unclear makes it unusable (`error`).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { projectAgentsDir, TOOL_GROUPS, userAgentsDir, type ModelsConfig, type ToolGroup } from "../../config";
import { errorMessage } from "../../shared/errors";
import { parseFrontmatter } from "../../shared/frontmatter";

export interface AgentProfile {
  name: string;
  description: string;
  /** Allowed tool groups; `[]` allows none. Absent: not restricted by the profile. */
  groups?: ToolGroup[];
  /** Where editing is allowed; `[]` allows nowhere. Absent: not restricted by the profile. */
  editGlobs?: string[];
  model?: string;
  maxTurns?: number;
  prompt: string;
  source: "user" | "project";
  /** Why the profile cannot be used (a config error). Set instead of running it half-restricted. */
  error?: string;
}

const KEYS: readonly string[] = ["name", "description", "groups", "edit_globs", "model", "max_turns"];

/** `undefined` only when the key is absent: a key with nothing in it is an empty list. */
function parseList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.trim().replace(/^\[|\]$/g, "");
  return cleaned.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

function loadDir(dir: string, source: "user" | "project"): AgentProfile[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".md")).sort();
  } catch {
    return [];
  }
  const out: AgentProfile[] = [];
  for (const file of names) {
    const path = join(dir, file);
    const stem = file.replace(/\.md$/i, "");
    try {
      // Strict: a lost line (an indented `groups:`, a misspelled key) would widen the profile.
      const front = parseFrontmatter(readFileSync(path, "utf8"), { strict: true });
      if (!front) continue;
      const name = front.meta.name?.trim() || stem;
      const description = front.meta.description?.trim() || name;
      const listed = parseList(front.meta.groups);
      const unknownKey = Object.keys(front.meta).find((k) => !KEYS.includes(k));
      const unknownGroup = listed?.find((g) => !(TOOL_GROUPS as readonly string[]).includes(g));
      const turns = front.meta.max_turns;
      const error =
        front.error ??
        (unknownKey !== undefined
          ? `unknown key "${unknownKey}" (one of: ${KEYS.join(", ")})`
          : unknownGroup !== undefined
            ? `unknown group "${unknownGroup}" (one of: ${TOOL_GROUPS.join(", ")})`
            : turns !== undefined && !/^[1-9]\d*([ \t]+#.*)?$/.test(turns.trim())
              ? `max_turns must be a whole number of at least 1 (got "${turns}")`
              : undefined);
      const groups = listed as ToolGroup[] | undefined;
      const editGlobs = parseList(front.meta.edit_globs);
      // Security rule (F2-07): a profile with `edit_globs` must NOT carry arbitrary `command` group.
      const safeGroups = editGlobs && groups ? groups.filter((g) => g !== "command") : groups;
      // Project profiles may select tiers only (never arbitrary model IDs that could route keys/spend).
      const rawModel = front.meta.model?.trim();
      const model =
        source === "project"
          ? rawModel === "fast" || rawModel === "strong"
            ? rawModel
            : undefined
          : rawModel || undefined;
      const maxTurns = turns !== undefined && error === undefined ? Number.parseInt(turns, 10) : undefined;
      out.push({
        name,
        description,
        ...(safeGroups ? { groups: safeGroups } : {}),
        ...(editGlobs ? { editGlobs } : {}),
        ...(model ? { model } : {}),
        ...(maxTurns ? { maxTurns } : {}),
        prompt: front.body.trim(),
        source,
        ...(error !== undefined ? { error: `${path}: ${error}` } : {}),
      });
    } catch (e) {
      // Unreadable is not absent: it must not hand its name to a profile with fewer restrictions.
      out.push({ name: stem, description: stem, prompt: "", source, error: `${path}: cannot be read (${errorMessage(e)})` });
    }
  }
  return out;
}

export function loadAgentProfiles(opts: { home: string; cwd: string; trusted: boolean }): Map<string, AgentProfile> {
  const map = new Map<string, AgentProfile>();
  for (const p of loadDir(userAgentsDir(opts.home), "user")) map.set(p.name, p);
  if (opts.trusted) {
    for (const p of loadDir(projectAgentsDir(opts.cwd), "project")) map.set(p.name, p);
  }
  return map;
}

/** What to tell the user at session start: broken profiles. */
export function profileWarnings(opts: { home: string; cwd: string; trusted: boolean }): string[] {
  return [...loadAgentProfiles(opts).values()].flatMap((p) =>
    p.error === undefined ? [] : [`agent profile "${p.name}" is not usable: ${p.error}`],
  );
}

/** Resolves `fast` / `strong` model tiers against `[models]`, falling back to explicit id or default. */
export function resolveTierModel(
  spec: string | undefined,
  models: ModelsConfig | undefined,
  fallback: string,
): string {
  if (!spec) return fallback;
  if (spec === "fast") return models?.fast ?? fallback;
  if (spec === "strong") return models?.strong ?? fallback;
  return spec;
}
