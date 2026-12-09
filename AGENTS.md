# AGENTS.md

Instructions for coding agents working on Karsa Harness. The source of truth is `docs/PLAN.md`.

## Commands
- Test: `bun test`
- Typecheck: `bun run typecheck`
- Dev run: `bun run dev`

## Import rules (enforced by `test/architecture.test.ts`)
- `core` imports only `core` and `llm/types`.
- `llm` and `config` import nothing else from the project.
- `tools`, `permissions`, `memory`, `prompt` may import `core` and `config` (and themselves), never each other and never `cli`.
- Only `cli` imports `cli`. Only `cli` wires everything together and touches the terminal.

## Forbidden in `src/core/` and `src/llm/`
`console.`, `process.stdout`, `process.stdin`, `process.env`, `readline`, ANSI escape codes, the string `ingatan` (any case), and `.karsa` paths.

## Memory rule
The string `ingatan` (any case) may appear in `src/` only inside `src/memory/ingatan/` and in `src/memory/index.ts`. `cli` talks to memory only through `MemoryProvider`.

## Tests and safety
- Never touch the real `~/.karsa` or `~/.ingatan` in tests. Use temp dirs via `KARSA_HOME` / `INGATAN_HOME`.
- No commits unless the owner asks.
- Only the milestone you were assigned; do not edit `package.json` (all dependencies are already installed).

## MCP client package
- Package: `@modelcontextprotocol/client` version 2.5.0 (official; the older `@modelcontextprotocol/sdk` 1.x is the previous monolith).
- `import { Client } from "@modelcontextprotocol/client";`
- `import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";`
