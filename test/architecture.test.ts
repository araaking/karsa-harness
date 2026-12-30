import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { extractSpecifiers, resolveSpecifier, scanSources, type Rule, type SourceFile } from "./support/arch-scanner";

const root = join(import.meta.dir, "..");

async function loadSrc(): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for await (const rel of new Glob("src/**/*.ts").scan({ cwd: root })) {
    const path = rel.replace(/\\/g, "/");
    files.push({ path, source: await Bun.file(join(root, rel)).text() });
  }
  return files;
}

describe("architecture: real source tree", () => {
  test("src/ has no violations", async () => {
    const files = await loadSrc();
    expect(files.length).toBeGreaterThan(0);
    expect(scanSources(files)).toEqual([]);
  });
});

function rulesFor(path: string, source: string): Rule[] {
  return scanSources([{ path, source }]).map((v) => v.rule);
}

function clean(path: string, source: string): void {
  expect(scanSources([{ path, source }])).toEqual([]);
}

describe("scanner: passing samples", () => {
  test("core imports core and llm/types", () => {
    clean(
      "src/core/agent.ts",
      `import { a } from "./x";\nimport type { M } from "../llm/types";\nexport * from "./y.ts";`,
    );
  });
  test("tools may import core, config and themselves", () => {
    clean(
      "src/tools/bash.ts",
      `import type { Tool } from "../core/types";\nimport { c } from "../config/paths";\nimport { t } from "./truncate";`,
    );
  });
  test("cli may import everything", () => {
    clean(
      "src/cli/run.ts",
      `import { a } from "../core/agent";\nimport { m } from "../memory";\nimport { l } from "../llm/openai-compat";`,
    );
  });
  test("the folders of cli keep their direction", () => {
    clean("src/cli/cli.ts", `const m = await import("./commands/run");`);
    clean("src/cli/ui/render.ts", `import type { OutStream } from "../deps";\nimport { getColumns } from "./tui";`);
    clean("src/cli/session/session.ts", `import { createCheckpointStore } from "../store/checkpoints";`);
    clean("src/cli/frontends/web/web.ts", `import { createSessionHost } from "../../session/session-host";`);
    for (const [path, spec] of [
      ["src/cli/ui/render.ts", "../session/session"],
      ["src/cli/store/checkpoints.ts", "../ui/tui"],
      ["src/cli/session/session.ts", "../frontends/chat/chat"],
      ["src/cli/session/session.ts", "../ui/render"],
      ["src/cli/frontends/web/web.ts", "../telegram/telegram"],
      ["src/cli/frontends/acp/acp.ts", "../../commands/run"],
      ["src/cli/deps.ts", "./ui/tui"],
      ["src/cli/newfolder/a.ts", "../deps"],
    ] as const) {
      expect(rulesFor(path, `import { x } from "${spec}";`)).toEqual(["cli-area"]);
    }
  });
  test("commands import no front end; ui and store take only types from cli, and no memory (F2-19 e)", () => {
    for (const [path, source] of [
      ["src/cli/commands/sessions.ts", `import { chatCommand } from "../frontends/chat/chat";`],
      ["src/cli/store/session-store.ts", `import { CliError } from "../deps";`],
      ["src/cli/ui/io.ts", `export { errorMessage } from "../deps";`],
      ["src/cli/ui/io.ts", `import type { SetupIO } from "../../memory";`],
      ["src/cli/store/a.ts", `import { x } from "../../memory";`],
    ] as const) {
      expect(rulesFor(path, source)).toEqual(["cli-area"]);
    }
    clean("src/cli/store/env-file.ts", `import type { Env } from "../deps";\nimport { CliError } from "../../shared/errors";`);
    clean("src/cli/session/session.ts", `import { CliError } from "../deps";\nimport { x } from "../../memory";`);
  });
  test("the engine area imports no other folder of cli; only the session reaches it", () => {
    clean("src/cli/engine/claude-cli.ts", `import type { Env } from "../deps";\nimport { x } from "./claude-stream";\nimport { SessionLog } from "../../core";`);
    clean("src/cli/session/external-session.ts", `import { createClaudeCliDriver } from "../engine/claude-cli";`);
    for (const [path, spec] of [
      ["src/cli/engine/external-agent.ts", "../session/session-env"],
      ["src/cli/engine/bridge-server.ts", "../store/estop-store"],
      ["src/cli/frontends/web/web.ts", "../../engine/engine-types"],
      ["src/cli/commands/doctor.ts", "../engine/claude-cli"],
    ] as const) {
      expect(rulesFor(path, `import { x } from "${spec}";`)).toEqual(["cli-area"]);
    }
  });
  test("ingatan is allowed in memory/ingatan and memory/index.ts", () => {
    clean("src/memory/ingatan/mcp.ts", `const n = "ingatan";`);
    clean("src/memory/index.ts", `// Ingatan registry`);
  });
  test("memory/ingatan may import its own parent folder", () => {
    clean("src/memory/ingatan/a.ts", `import { x } from "../types";`);
  });
  test("the kernel loaders may import their .wasm under blood/ as a file", () => {
    for (const [path, kernel] of [
      ["src/shared/search-wasm.ts", "karsa_search"],
      ["src/shared/compute-wasm.ts", "karsa_compute"],
      ["src/permissions/perms-wasm.ts", "karsa_perms"],
    ] as const) {
      clean(path, `import wasm from "../../blood/${kernel}/${kernel}.wasm" with { type: "file" };`);
    }
  });
  test("bare package imports and commented-out imports are ignored", () => {
    clean(
      "src/core/types.ts",
      `// import { x } from "../cli/main";\nimport { Type } from "@sinclair/typebox";`,
    );
  });
});

describe("scanner: import rules", () => {
  test("core importing tools fails", () => {
    expect(rulesFor("src/core/a.ts", `import { x } from "../tools/bash";`)).toEqual(["import-boundary"]);
  });
  test("core importing llm other than types fails", () => {
    expect(rulesFor("src/core/a.ts", `import { x } from "../llm/anthropic";`)).toEqual(["import-boundary"]);
  });
  test("llm importing core fails", () => {
    expect(rulesFor("src/llm/a.ts", `import type { T } from "../core/types";`)).toEqual(["import-boundary"]);
  });
  test("config importing core fails", () => {
    expect(rulesFor("src/config/a.ts", `import { x } from "../core/types";`)).toEqual(["import-boundary"]);
  });
  test("tools importing memory fails", () => {
    expect(rulesFor("src/tools/a.ts", `import { x } from "../memory";`)).toEqual(["import-boundary"]);
  });
  test("memory importing permissions fails", () => {
    expect(rulesFor("src/memory/a.ts", `import { x } from "../permissions/gate";`)).toEqual(["import-boundary"]);
  });
  test("prompt importing tools fails", () => {
    expect(rulesFor("src/prompt/a.ts", `import { x } from "../tools/read";`)).toEqual(["import-boundary"]);
  });
  test("the kernel exception covers only blood/*/*.wasm, from shared and permissions", () => {
    for (const [path, spec] of [
      ["src/shared/a.ts", "../../blood/karsa_search/lib.blood"],
      ["src/shared/a.ts", "../../vendor/a/a.wasm"],
      ["src/permissions/a.ts", "../../test/blood/a.wasm"],
      ["src/core/a.ts", "../../blood/karsa_search/karsa_search.wasm"],
      ["src/tools/a.ts", "../../blood/karsa_search/karsa_search.wasm"],
      ["src/cli/a.ts", "../../blood/karsa_search/karsa_search.wasm"],
    ] as const) {
      expect(rulesFor(path, `import x from "${spec}";`)).toEqual(["import-boundary"]);
    }
  });
  test("nested file resolves relative paths (memory/ingatan -> ../../tools)", () => {
    expect(rulesFor("src/memory/ingatan/a.ts", `import { x } from "../../tools/read";`)).toEqual([
      "import-boundary",
    ]);
  });
  test("nothing but cli imports cli", () => {
    expect(rulesFor("src/permissions/a.ts", `import { x } from "../cli/ask";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/core/a.ts", `import { x } from "../cli/ask";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/memory/a.ts", `import { x } from "../cli/ask";`)).toEqual(["import-boundary"]);
  });
  test("detects import type, export from, dynamic import and side-effect import", () => {
    const bad = (s: string) => rulesFor("src/tools/a.ts", s);
    expect(bad(`import type { X } from "../memory/types";`)).toEqual(["import-boundary"]);
    expect(bad(`export { X } from "../memory/types";`)).toEqual(["import-boundary"]);
    expect(bad(`export * from "../memory/types";`)).toEqual(["import-boundary"]);
    expect(bad(`const m = await import("../memory/types");`)).toEqual(["import-boundary"]);
    expect(bad(`import "../memory/side-effect";`)).toEqual(["import-boundary"]);
  });
});

describe("scanner: forbidden in core and llm", () => {
  const forbidden: [string, string][] = [
    ["console.", `console.log("x");`],
    ["process.stdout", `process.stdout.write("x");`],
    ["process.stdin", `process.stdin.on("data", f);`],
    ["process.env", `const k = process.env.KEY;`],
    ["readline import", `import * as rl from "node:readline";`],
    ["plain readline import", `import rl from "readline";`],
    ["ANSI \\x1b[", 'const c = "\\x1b[31m";'],
    ["ANSI \\u001b[", 'const c = "\\u001b[0m";'],
    ["ingatan", `const n = "Ingatan";`],
    [".karsa", `const p = "~/.karsa/config.toml";`],
  ];
  for (const [name, src] of forbidden) {
    for (const path of ["src/core/a.ts", "src/llm/a.ts"]) {
      test(`${name} in ${path} fails`, () => {
        expect(rulesFor(path, src)).toContain("forbidden-core-llm");
      });
    }
  }
  test("console, process.env and readline are fine in cli", () => {
    clean("src/cli/a.ts", `console.log(process.env.X); import r from "node:readline";`);
  });
});

describe("scanner: memory rule", () => {
  test("ingatan outside memory/ingatan and memory/index.ts fails", () => {
    expect(rulesFor("src/cli/setup.ts", `const x = "ingatan";`)).toEqual(["memory-rule"]);
    expect(rulesFor("src/tools/a.ts", `// uses INGATAN`)).toEqual(["memory-rule"]);
    expect(rulesFor("src/memory/none.ts", `const x = "ingatan";`)).toEqual(["memory-rule"]);
    expect(rulesFor("src/memory/types.ts", `// ingatan`)).toEqual(["memory-rule"]);
  });
});

describe("scanner: skills and review (v0.2)", () => {
  test("skills may import core, config and itself", () => {
    clean(
      "src/skills/skill-view.ts",
      `import type { Tool } from "../core";\nimport { skillsDir } from "../config/paths";\nimport { x } from "./discover";`,
    );
  });
  test("review may import core, llm/types and itself", () => {
    clean(
      "src/review/reviewer.ts",
      `import type { AgentEvent } from "../core";\nimport type { Message } from "../llm/types";\nimport { d } from "./digest";`,
    );
  });
  test("cli may import skills and review", () => {
    clean("src/cli/review.ts", `import { createReviewer } from "../review";\nimport { createSkills } from "../skills";`);
  });

  test("skills importing a tier-mate, llm or cli fails", () => {
    expect(rulesFor("src/skills/a.ts", `import { x } from "../tools/read";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import { x } from "../memory";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import { x } from "../permissions/gate";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import { x } from "../prompt";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import { x } from "../review";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import type { M } from "../llm/types";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import { x } from "../cli/ask";`)).toEqual(["import-boundary"]);
  });
  test("review importing anything but core and llm/types fails", () => {
    expect(rulesFor("src/review/a.ts", `import { x } from "../tools/read";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../permissions/gate";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../memory";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../prompt";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../skills";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../config";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../llm/anthropic";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/review/a.ts", `import { x } from "../cli/ask";`)).toEqual(["import-boundary"]);
  });
  test("the tier-mates and core may not import skills or review", () => {
    expect(rulesFor("src/tools/a.ts", `import { x } from "../skills";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/memory/a.ts", `import { x } from "../skills";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/permissions/a.ts", `import { x } from "../review";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/core/a.ts", `import { x } from "../review";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/core/a.ts", `import { x } from "../skills";`)).toEqual(["import-boundary"]);
  });
  test("ingatan in skills or review fails the memory rule", () => {
    expect(rulesFor("src/skills/a.ts", `const x = "ingatan_remember";`)).toEqual(["memory-rule"]);
    expect(rulesFor("src/review/a.ts", `// Ingatan`)).toEqual(["memory-rule"]);
  });
});

describe("scanner: acp and mcp (v0.3)", () => {
  test("acp may import core and itself", () => {
    clean("src/acp/server.ts", `import type { Tool } from "../core";\nimport { x } from "./jsonrpc";\nimport { isAbsolute } from "node:path";`);
  });
  test("mcp may import core, config, itself and bare packages", () => {
    clean(
      "src/mcp/client.ts",
      `import type { Tool } from "../core";\nimport { c } from "../config/paths";\nimport { Client } from "@modelcontextprotocol/client";\nimport { n } from "./names";`,
    );
  });
  test("cli may import acp and mcp", () => {
    clean("src/cli/acp.ts", `import { createAcpServer } from "../acp";\nimport { connectMcpServers } from "../mcp";`);
  });

  test("acp importing anything but core fails", () => {
    for (const target of ["tools/read", "permissions/gate", "memory", "prompt", "skills", "review", "mcp", "config", "cli/ask"]) {
      expect(rulesFor("src/acp/a.ts", `import { x } from "../${target}";`)).toEqual(["import-boundary"]);
    }
    // not even llm/types: acp reaches the LLM types through core
    expect(rulesFor("src/acp/a.ts", `import type { M } from "../llm/types";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/acp/a.ts", `import { x } from "../llm/anthropic";`)).toEqual(["import-boundary"]);
  });
  test("mcp importing a tier-mate, acp, review, llm or cli fails", () => {
    for (const target of ["tools/read", "permissions/gate", "memory", "prompt", "skills", "review", "acp", "cli/ask"]) {
      expect(rulesFor("src/mcp/a.ts", `import { x } from "../${target}";`)).toEqual(["import-boundary"]);
    }
    expect(rulesFor("src/mcp/a.ts", `import type { M } from "../llm/types";`)).toEqual(["import-boundary"]);
  });
  test("nothing but cli imports acp or mcp", () => {
    for (const from of ["core", "tools", "permissions", "memory", "prompt", "skills", "review", "config", "llm", "acp", "mcp"]) {
      const target = from === "acp" ? "mcp" : "acp";
      expect(rulesFor(`src/${from}/a.ts`, `import { x } from "../${target}";`)).toEqual(["import-boundary"]);
    }
    expect(rulesFor("src/memory/a.ts", `import { x } from "../mcp";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/skills/a.ts", `import { x } from "../mcp";`)).toEqual(["import-boundary"]);
  });

  const forbiddenInAcp: [string, string][] = [
    ["console.", `console.log("x");`],
    ["process.stdout", `process.stdout.write("x");`],
    ["process.stdin", `process.stdin.on("data", f);`],
    ["process.env", `const k = process.env.KEY;`],
    ["any process.", `const c = process.cwd();`],
    ["readline import", `import * as rl from "node:readline";`],
    ["ANSI", 'const c = "\x1b[31m";'],
    ["ingatan", `const n = "Ingatan";`],
    [".karsa", `const p = "~/.karsa/config.toml";`],
  ];
  for (const [name, src] of forbiddenInAcp) {
    test(`${name} in src/acp fails`, () => {
      expect(rulesFor("src/acp/a.ts", src)).toContain("forbidden-acp");
    });
  }
  test("ingatan in src/mcp fails the memory rule; process and console are fine there", () => {
    expect(rulesFor("src/mcp/a.ts", `const x = "ingatan";`)).toEqual(["memory-rule"]);
    clean("src/mcp/a.ts", `const p = process.platform;`);
  });
});

describe("scanner: comments, unknown modules and escapes", () => {
  test("a glob inside a line comment does not hide the imports after it", () => {
    const src = `// see commands/*.md\nimport { x } from "../memory";\n/* end */`;
    expect(extractSpecifiers(src)).toEqual(["../memory"]);
    expect(rulesFor("src/tools/a.ts", src)).toEqual(["import-boundary"]);
  });
  test("comment markers inside strings, templates and regexes are not comments", () => {
    expect(extractSpecifiers(`const a = "/*"; import { x } from "../memory"; const b = "*/";`)).toEqual(["../memory"]);
    expect(extractSpecifiers("const a = `//`; import { x } from '../memory';")).toEqual(["../memory"]);
    expect(extractSpecifiers(`const r = /["'\`/*]/g;\nimport { x } from "../memory";`)).toEqual(["../memory"]);
  });
  test("every import of the two files the old scanner could not see is found", async () => {
    for (const rel of ["src/skills/commands.ts", "src/cli/session/commands.ts"]) {
      expect(extractSpecifiers(await Bun.file(join(root, rel)).text()).length).toBeGreaterThan(0);
    }
  });
  test("a new top-level folder or a file directly in src/ must get a rule first", () => {
    expect(rulesFor("src/newmod/a.ts", `export const a = 1;`)).toEqual(["unknown-module"]);
    expect(rulesFor("src/a.ts", `export const a = 1;`)).toEqual(["unknown-module"]);
  });
  test("imports that leave src/ fail, except package.json from cli", () => {
    expect(rulesFor("src/tools/a.ts", `import { x } from "../../test/helpers";`)).toEqual(["import-boundary"]);
    clean("src/cli/cli.ts", `import pkg from "../../package.json";`);
  });
  test("dynamic imports need a literal", () => {
    expect(rulesFor("src/cli/a.ts", "const m = await import(`./${name}`);")).toEqual(["opaque-import"]);
    expect(rulesFor("src/cli/a.ts", `const m = await import(name);`)).toEqual(["opaque-import"]);
    clean("src/cli/a.ts", `const m = await import("./chat");`);
  });
  test("other spellings of process and escape codes are caught in core", () => {
    for (const src of [
      `const k = Bun.env.KEY;`,
      `const k = process["env"].KEY;`,
      `const { env, stdout } = process;`,
      `import tty from "node:tty";`,
      'const c = "\\x1b]0;title";',
      "const c = String.fromCharCode(27);",
      'const c = "\\u{1b}[31m";',
    ]) {
      expect(rulesFor("src/core/a.ts", src)).toContain("forbidden-core-llm");
    }
  });
  test("Bun.stdout and Bun.write are caught in acp", () => {
    expect(rulesFor("src/acp/a.ts", `await Bun.write(Bun.stdout, "x");`)).toContain("forbidden-acp");
  });
  test("shared is a leaf: anyone may import it, it imports nothing and stays headless", () => {
    for (const mod of ["core", "llm", "config", "tools", "review", "acp", "mcp", "cli"]) {
      clean(`src/${mod}/a.ts`, `import { errorMessage } from "../shared/errors";`);
    }
    expect(rulesFor("src/shared/a.ts", `import { x } from "../core/paths";`)).toEqual(["import-boundary"]);
    expect(rulesFor("src/shared/a.ts", `console.log(1);`)).toEqual(["forbidden-shared"]);
  });
});

/** Files loaded at start by static, non-type imports from `entry`, plus the bare packages they pull in. */
async function staticClosure(entry: string): Promise<{ files: Set<string>; packages: Set<string> }> {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (files.has(path)) continue;
    files.add(path);
    // The transpiler drops type-only imports, which is what the runtime loads too.
    const source = (await Bun.file(join(root, path)).text()).replace(/^#!.*/, "");
    for (const imp of new Bun.Transpiler({ loader: "ts" }).scanImports(source)) {
      if (imp.kind !== "import-statement") continue;
      const target = resolveSpecifier(path, imp.path);
      if (target === undefined) {
        if (!imp.path.startsWith("node:")) packages.add(imp.path);
        continue;
      }
      if (target.endsWith(".json") || target.endsWith(".wasm")) continue;
      const file = (await Bun.file(join(root, `${target}.ts`)).exists()) ? `${target}.ts` : `${target}/index.ts`;
      queue.push(file);
    }
  }
  return { files, packages };
}

describe("start-up cost: static import closure", () => {
  const mcpSdk = (packages: Set<string>) => [...packages].filter((p) => p.startsWith("@modelcontextprotocol/"));

  test("main.ts loads only the command router", async () => {
    const { files, packages } = await staticClosure("src/cli/main.ts");
    expect([...packages]).toEqual([]);
    expect([...files].filter((f) => !f.startsWith("src/cli/") && !f.startsWith("src/shared/") && f !== "src/config/paths.ts")).toEqual([]);
    expect(files.size).toBeLessThanOrEqual(12);
  });
  // Source files each command loads before it does anything: most of its start-up time. Raise a number only for something the command needs at start; else import it when it is used.
  const MOST_FILES: Record<string, number> = { chat: 257, acp: 241, serve: 235, telegram: 228, run: 220, doctor: 133, setup: 116, sessions: 55, mcp: 115 };
  const entries = {
    chat: "frontends/chat/chat",
    acp: "frontends/acp/acp",
    serve: "frontends/web/web",
    telegram: "frontends/telegram/telegram",
    run: "commands/run",
    doctor: "commands/doctor",
    setup: "commands/setup",
    sessions: "commands/sessions",
    mcp: "commands/mcp",
  };
  for (const [entry, file] of Object.entries(entries)) {
    test(`karsa ${entry} does not load more files at start than it did`, async () => {
      const { files } = await staticClosure(`src/cli/${file}.ts`);
      expect(files.size).toBeLessThanOrEqual(MOST_FILES[entry]!);
    });
    test(`karsa ${entry} does not load the MCP SDK at start`, async () => {
      const { packages } = await staticClosure(`src/cli/${file}.ts`);
      expect(mcpSdk(packages)).toEqual([]);
    });
  }
  for (const [entry, file] of Object.entries({ session: "session/session", "session host": "session/session-host", ...entries })) {
    test(`karsa ${entry} loads no external-engine code until an engine is chosen`, async () => {
      const { files } = await staticClosure(`src/cli/${file}.ts`);
      expect([...files].filter((f) => f.startsWith("src/cli/engine/") || f.endsWith("/external-session.ts"))).toEqual([]);
    });
  }
  test("karsa acp does not load the terminal UI", async () => {
    const { files } = await staticClosure("src/cli/frontends/acp/acp.ts");
    expect([...files].filter((f) => /\/(?:chat|tui|prompt-ui|chat-input|markdown)\.ts$/.test(f))).toEqual([]);
  });
});
