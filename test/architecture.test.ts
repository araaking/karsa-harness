import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { scanSources, type Rule, type SourceFile } from "./support/arch-scanner";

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
  test("ingatan is allowed in memory/ingatan and memory/index.ts", () => {
    clean("src/memory/ingatan/mcp.ts", `const n = "ingatan";`);
    clean("src/memory/index.ts", `// Ingatan registry`);
  });
  test("memory/ingatan may import its own parent folder", () => {
    clean("src/memory/ingatan/a.ts", `import { x } from "../types";`);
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
