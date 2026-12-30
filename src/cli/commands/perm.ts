// `karsa perm test "<command>"`: what the permission policy would decide for a shell command in this
// folder, and why. A dry run: nothing is executed and nothing is written.

import { parseArgs } from "node:util";
import { DEFAULT_MODE, permissionsPath } from "../../config";
import type { ToolCallInfo } from "../../core";
import { createFileRuleStore, explain, policyContext, repoFacts, type Explanation } from "../../permissions";
import { stripTerminalControls } from "../../shared/terminal-text";
import { ASK_USER_TOOL, createTools } from "../../tools";
import { loadCliConfig, parsePermissionMode, parseSessionMode } from "../session/config-loader";
import { modeRestriction } from "../session/session-modes";
import { CliError, type CliDeps } from "../deps";
import { instructionFileReader } from "../session/session-gate";
import { filterToolsForMode, resolveFolderTrust } from "../session/session-toolset";

export const PERM_HELP = `Usage: karsa perm test [options] "<command>"

Says whether Karsa would run this shell command in this folder, ask first, or deny it, and why.
The command is not run and nothing is changed.

Options:
      --mode <m>        minimal, standard, parallel or a [modes.<name>] (default: [mode] default)
      --permission <m>  strict, ask, auto-edit or auto (default: [permissions] default_mode)
      --allow <x>       As in \`karsa run\`: a tool name, or a bash command prefix (repeatable)
  -h, --help            Show this help

Exit code: 0 allow, 3 ask, 4 deny, 2 wrong usage.
`;

const OPTIONS = {
  mode: { type: "string" },
  permission: { type: "string" },
  allow: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
} as const;

const EXIT_CODES = { allow: 0, ask: 3, deny: 4 } as const;

type Answer = Omit<Explanation, "step"> & { step: Explanation["step"] | "session-mode" };

function report(decision: Answer): string {
  const { verdict, step, rule, allowWith } = decision;
  const lines = [`Decision: ${verdict.kind}`, `Decided by: ${step}`];
  if (verdict.kind !== "allow" && verdict.reason !== undefined) lines.push(`Reason: ${verdict.reason}`);
  if (rule) lines.push(`Rule: action = ${rule.action}, resource = ${rule.resource}, effect = ${rule.effect}`);
  if (allowWith !== undefined) lines.push(`To allow it: ${allowWith}`);
  if (verdict.kind === "ask") {
    lines.push("An unattended run (`karsa run`, or Telegram without an answer) denies it.");
  }
  return lines.map((l) => `${stripTerminalControls(l)}\n`).join("");
}

export async function permCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  if (values.help) {
    deps.stdout.write(PERM_HELP);
    return 0;
  }
  const [sub, command, ...extra] = positionals;
  if (sub !== "test" || command === undefined || command.trim() === "" || extra.length > 0) {
    throw new CliError('usage: karsa perm test "<command>" (quote the command). See `karsa perm --help`.', 2);
  }
  const flagPermission = parsePermissionMode(values.permission);

  const { config, home } = await loadCliConfig(deps);
  const flagMode = parseSessionMode(values.mode, config.modes);
  const warn = (m: string) => void deps.stderr.write(`warning: ${stripTerminalControls(m)}\n`);
  const cwd = deps.cwd;
  const mode = flagMode ?? config.mode?.default ?? DEFAULT_MODE.default;
  // The untrusted-folder notice is about instructions and skills, which play no part here.
  const trust = resolveFolderTrust({ cwd, home, deps, onWarning: () => {} });
  const tools = createTools({ cwd, outputsDir: home });
  const bash = filterToolsForMode(tools, mode).find((t) => t.name === "bash");

  let decision: Answer;
  if (!bash) {
    decision = {
      step: "session-mode",
      verdict: { kind: "deny", reason: `${mode} mode offers read-only tools only, so there is no bash tool` },
    };
  } else {
    const call: ToolCallInfo = {
      id: "perm-test",
      name: bash.name,
      args: { command },
      describe: bash.describe!({ command }),
    };
    const permissionMode = flagPermission ?? config.permissions.defaultMode ?? "ask";
    const ctx = policyContext({
      cwd,
      ...(deps.platform ? { platform: deps.platform as NodeJS.Platform } : {}),
      rules: config.permissions.rules,
      allow: values.allow ?? [],
      allowAll: false,
      store: createFileRuleStore(permissionsPath(home, cwd), { onError: (e) => warn(e.message) }),
      // Neither set can contain bash.
      irreversibleTools: new Set(),
      defaultAllowTools: new Set(),
      knownTools: new Set([...tools.map((t) => t.name), ASK_USER_TOOL]),
      getPermissionMode: () => permissionMode,
      instructionFiles: instructionFileReader(cwd, config.instructions.files, deps.homedir),
      ...(config.bash.shell !== undefined ? { shell: config.bash.shell } : {}),
    });
    const customMode = modeRestriction(config.modes, mode);
    decision = explain(call, { ...ctx, ...(await repoFacts(call, cwd, trust.trusted)), ...(customMode ? { customMode } : {}) });
  }
  deps.stdout.write(report(decision));
  return EXIT_CODES[decision.verdict.kind];
}
