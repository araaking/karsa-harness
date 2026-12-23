// `/skills` and `/mcp`.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { projectSkillsDir } from "../../../config";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../../shared/terminal-text";
import type { ChatScope } from "./chat-scope";
import { splitCommandArgs } from "./chat-slash";
import { loadCliConfig } from "../../session/config-loader";
import { errorMessage } from "../../deps";
import {
  buildMcpAddSpec,
  collectMcpEntries,
  describeMcpServer,
  formatMcpEntries,
  removeMcpServer,
  setMcpServerEnabled,
  upsertMcpServer,
} from "../../commands/mcp";
import { resolveFolderTrust } from "../../session/session-toolset";
import { formatSkillsList, installSkillSource, listInstalledSkills, removeUserSkill } from "../../commands/skills";
import { registerUnavailable } from "../../session/session-commands";

export function registerToolCommands(scope: ChatScope): void {
  const { session } = scope.host;
  // Claude has its own skills; Karsa's are not offered to it.
  if (!session.native) registerUnavailable(scope.host.commands, session.engine.label, ["skills"]);
  else registerSkillsCommand(scope);
  registerMcpCommand(scope);
}

function registerSkillsCommand(scope: ChatScope): void {
  const { ui, loaded, host } = scope;
  host.commands.register(
    "skills",
    async (cmdArgs) => {
      const tokens = splitCommandArgs(cmdArgs);
      const sub = tokens[0]?.toLowerCase() ?? "list";
      if (sub === "list") {
        const trust = resolveFolderTrust({ cwd: scope.cwd, home: loaded.home, deps: ui.deps, onWarning: () => {} });
        const hasProj = existsSync(projectSkillsDir(scope.cwd));
        const list = await listInstalledSkills({
          home: loaded.home,
          cwd: scope.cwd,
          projectTrusted: trust.trusted,
          ...(ui.deps.platform ? { platform: ui.deps.platform } : {}),
        });
        const listing = formatSkillsList(list, { untrustedProjectSkills: !trust.trusted && hasProj });
        return { handled: true, output: stripTerminalControlsMultiline(listing) };
      }
      if (sub === "add") {
        const force = tokens.includes("--force");
        const src = tokens.slice(1).find((t) => t !== "--force");
        if (!src) return { handled: true, output: "Usage: /skills add <folder|SKILL.md|https://...> [--force]" };
        try {
          const signal = scope.command?.signal;
          const installed = await installSkillSource({ source: src, home: loaded.home, cwd: scope.cwd, force, ...(signal ? { signal } : {}) });
          return {
            handled: true,
            output: stripTerminalControls(`Installed skill "${installed.name}" to ${installed.dest}. It is available via skill_view right away (and in the <skills> index on new sessions).`),
          };
        } catch (e) {
          return { handled: true, output: stripTerminalControls(`Could not add skill: ${errorMessage(e)}`) };
        }
      }
      if (sub === "remove") {
        const name = tokens[1];
        if (!name) return { handled: true, output: "Usage: /skills remove <name>" };
        try {
          const removed = removeUserSkill(loaded.home, name);
          return { handled: true, output: `Removed skill "${name}" (${removed}).` };
        } catch (e) {
          return { handled: true, output: stripTerminalControls(`Could not remove skill: ${errorMessage(e)}`) };
        }
      }
      if (sub === "view") {
        const name = tokens[1];
        if (!name) return { handled: true, output: "Usage: /skills view <name>" };
        const trust = resolveFolderTrust({ cwd: scope.cwd, home: loaded.home, deps: ui.deps, onWarning: () => {} });
        const list = await listInstalledSkills({
          home: loaded.home,
          cwd: scope.cwd,
          projectTrusted: trust.trusted,
          ...(ui.deps.platform ? { platform: ui.deps.platform } : {}),
        });
        const skill = list.find((item) => item.name === name);
        if (!skill) return { handled: true, output: `Skill "${name}" not found.` };
        try {
          const content = await readFile(skill.file, "utf8");
          const lines = content.split(/\r?\n/);
          const preview = lines.slice(0, 40).join("\n");
          const more = lines.length > 40 ? `\n… (${lines.length - 40} more lines in ${skill.file})` : "";
          return { handled: true, output: stripTerminalControlsMultiline(`[${skill.scope}] ${skill.file}\n${preview}${more}`) };
        } catch (e) {
          return { handled: true, output: stripTerminalControls(`Could not read ${skill.file}: ${errorMessage(e)}`) };
        }
      }
      return { handled: true, output: "Usage: /skills [list | add <path|url> [--force] | view <name> | remove <name>]" };
    },
    { description: "List, add, view, or remove skills", argumentHint: "[subcmd]", builtin: true },
  );
}

function registerMcpCommand(scope: ChatScope): void {
  const { ui, host } = scope;
  const { session } = host;
  host.commands.register(
    "mcp",
    async (cmdArgs) => {
      const tokens = splitCommandArgs(cmdArgs);
      const sub = tokens[0]?.toLowerCase() ?? "list";
      const current = await loadCliConfig(ui.deps);
      const trust = resolveFolderTrust({ cwd: scope.cwd, home: current.home, deps: ui.deps, onWarning: () => {} });
      const activeMcpTools = session.tools.map((t) => t.name).filter((n) => n.startsWith("mcp__"));
      if (sub === "list") {
        const info = await collectMcpEntries({ config: current.config, cwd: scope.cwd, trusted: trust.trusted });
        return { handled: true, output: stripTerminalControlsMultiline(formatMcpEntries(info, activeMcpTools)) };
      }
      /** Appended to the reply when the rewrite dropped the config's comments. */
      let note = "";
      const notice = (message: string): void => {
        note = `\n${stripTerminalControls(message)}`;
      };
      if (sub === "add") {
        const name = tokens[1];
        const rest = tokens.slice(2);
        const sep = rest.indexOf("--");
        const payload = sep >= 0 ? rest.slice(sep + 1) : rest;
        if (!name || payload.length === 0) {
          return { handled: true, output: "Usage: /mcp add <name> <https://url | command [args...]>" };
        }
        if (sep > 0) {
          return { handled: true, output: "/mcp add takes no options; use `karsa mcp add` for --env, --transport, --timeout or --force." };
        }
        try {
          const isUrl = payload.length === 1 && /^https?:\/\//i.test(payload[0]!);
          const spec = buildMcpAddSpec(isUrl ? { name, url: payload[0]! } : { name, commandArgs: payload });
          if (Object.hasOwn(current.config.mcp?.servers ?? {}, name)) {
            throw new Error(`MCP server "${name}" already exists. Remove it first with /mcp remove ${name}.`);
          }
          await upsertMcpServer(current.path, current.config, name, spec, notice);
          return {
            handled: true,
            output: `Added MCP server "${name}" (${describeMcpServer(spec)}). Run /resume or restart chat to connect it.${note}`,
          };
        } catch (e) {
          return { handled: true, output: stripTerminalControls(`Could not add MCP server: ${errorMessage(e)}`) };
        }
      }
      if (sub === "remove") {
        const name = tokens[1];
        if (!name) return { handled: true, output: "Usage: /mcp remove <name>" };
        const res = await removeMcpServer(current.path, current.config, name, notice);
        return {
          handled: true,
          output: res.removed
            ? `Removed MCP server "${name}". Restart or /resume to disconnect its tools.${note}`
            : `MCP server "${name}" not found.`,
        };
      }
      if (sub === "enable" || sub === "disable") {
        const name = tokens[1];
        if (!name) return { handled: true, output: `Usage: /mcp ${sub} <name>` };
        const enabled = sub === "enable";
        const res = await setMcpServerEnabled(current.path, current.config, name, enabled, notice);
        return {
          handled: true,
          output: res.found
            ? `${enabled ? "Enabled" : "Disabled"} MCP server "${name}". Restart or /resume to apply.${note}`
            : `MCP server "${name}" not found.`,
        };
      }
      return { handled: true, output: "Usage: /mcp [list | add <name> <url|cmd...> | enable/disable/remove <name>]" };
    },
    { description: "List, add, toggle, or remove MCP servers", argumentHint: "[subcmd]", builtin: true },
  );
}
