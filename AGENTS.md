# AGENTS.md

Instructions for coding agents working on Karsa Harness. The source of truth is `docs/PLAN.md`.

## Commands
- Test: `bun test`
- Typecheck: `bun run typecheck`
- Dev run: `bun run dev`

## Import rules (enforced by `test/architecture.test.ts`)
- `core` imports only `core` and `llm/types`.
- `llm` and `config` import nothing else from the project.
- `tools`, `permissions`, `memory`, `prompt`, `skills` may import `core` and `config` (and themselves), never each other and never `cli`.
- `review` imports only `core` (plus `llm/types`, like `core`) and itself; the review agent factory, tools and gate are injected by `cli`.
- `acp` (ACP protocol layer: JSON-RPC, event mapping, server) imports only `acp` and `core` (never `llm`, not even `llm/types`; use the re-exports in `core`). It is as clean as `core`: no `console.`, `process.*`, `readline`, ANSI codes, `ingatan` or `.karsa`. Streams and callbacks are injected by `cli`.
- `mcp` (generic stdio MCP client for servers an ACP client hands over) is a tier-mate of `tools`/`permissions`/`memory`/`prompt`/`skills`: it may import `core` and `config` (and itself), nothing else; no `ingatan`.
- Only `cli` imports `acp`, `mcp` and `cli`. Only `cli` wires everything together and touches the terminal.
- In `karsa acp` stdout carries ONLY JSON-RPC messages (one per line). Anything else (warnings, review notices, diagnostics) goes to stderr; `src/cli/acp.ts` is the only code that writes to stdout in that mode.

## Forbidden in `src/core/` and `src/llm/`
`console.`, `process.stdout`, `process.stdin`, `process.env`, `readline`, ANSI escape codes, the string `ingatan` (any case), and `.karsa` paths.

## Memory rule
The string `ingatan` (any case) may appear in `src/` only inside `src/memory/ingatan/` and in `src/memory/index.ts` (so never in `skills` or `review` either). `cli` talks to memory only through `MemoryProvider`.

## Tests and safety
- Never touch the real `~/.karsa` or `~/.ingatan` in tests. Use temp dirs via `KARSA_HOME` / `INGATAN_HOME`.
- No commits unless the owner asks.
- Only the milestone you were assigned; do not edit `package.json` (all dependencies are already installed).

## MCP client package
- Package: `@modelcontextprotocol/client` version 2.5.0 (official; the older `@modelcontextprotocol/sdk` 1.x is the previous monolith).
- `import { Client } from "@modelcontextprotocol/client";`
- `import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";`
