// Markdown agent profiles and custom modes (F2-07 / E4.4 + E6.5).
// Loads `<home>/agents/*.md` and (only when trusted) `<project>/.agents/agents/*.md`.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { projectAgentsDir, TOOL_GROUPS, userAgentsDir, type ModelsConfig, type ToolGroup } from "../../config";
import { parseFrontmatter } from "../../shared/frontmatter";

export interface AgentProfile {
  name: string;
  description: string;
  groups?: ToolGroup[];
  editGlobs?: string[];
  model?: string;
  maxTurns?: number;
  prompt: string;
  source: "user" | "project";
}

function parseList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^\[|\]$/g, "");
  const items = cleaned.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  return items.length > 0 ? items : undefined;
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
    try {
      const raw = readFileSync(join(dir, file), "utf8");
      const front = parseFrontmatter(raw);
      if (!front) continue;
      const name = front.meta.name?.trim() || file.replace(/\.md$/i, "");
      const description = front.meta.description?.trim() || name;
      const rawGroups = parseList(front.meta.groups);
      const groups = rawGroups?.filter((g): g is ToolGroup => (TOOL_GROUPS as readonly string[]).includes(g));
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
      const maxTurnsRaw = front.meta.max_turns ? Number.parseInt(front.meta.max_turns, 10) : undefined;
      const maxTurns = maxTurnsRaw && maxTurnsRaw > 0 ? maxTurnsRaw : undefined;
      out.push({
        name,
        description,
        ...(safeGroups && safeGroups.length > 0 ? { groups: safeGroups } : {}),
        ...(editGlobs ? { editGlobs } : {}),
        ...(model ? { model } : {}),
        ...(maxTurns ? { maxTurns } : {}),
        prompt: front.body.trim(),
        source,
      });
    } catch {
      // skip malformed profile file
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
