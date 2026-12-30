# AGENTS.md

Instructions for coding agents working on Karsa Harness. The source of truth is `docs/PLAN.md`; for the Mac app also `docs/desktop/PRD.md` and `docs/desktop/PLAN.md`.

## Commands
- Test: `bun test` (parts: `bun run test:unit`, `bun run test:e2e`)
- Typecheck: `bun run typecheck`
- Dev run: `bun run dev`
- Engine executable: `sh scripts/build-engine.sh <outfile>`. This is the only supported engine build: a plain `bun build --compile` silently loads the `.env` and runs the `bunfig.toml` preload of the folder the executable starts in.
- WASM kernels (`blood/karsa_{perms,search,compute}`): after changing a source, `sh scripts/build-kernels.sh` (Blood 0.0.26, clang and wasm-ld 19); a unit test compares `blood/kernels.sha256`. The TypeScript twin changes with it.
- Mac app and DMG (Apple Silicon): `sh scripts/build-desktop.sh`, output in `dist/`.

## Mac app (`blood/karsa_desktop`)
Blood `0.0.27`, pinned in `package.blood`; upgrading it is a task of its own (check `macos/composer.m` then: it uses `blood_mac_nswindow`, which is not public API, and replaces an `NSApplication` method). `bun test` does not test the app; CI runs `blood check` and `blood test` on Linux, without the tests tagged `window`, and never builds the bundle.

```sh
export PATH="$HOME/.blood/bin:$PATH" BLOOD_CACHE_MAX_GB=3
cd blood/karsa_desktop    # blood does not find the package from the repo root
blood check
BLOOD_NO_VERDICT_CACHE=1 blood test    # cached verdicts hide changes in tests that start processes
```

**Never run the app (`blood run`, a built binary, the bundle) without a temporary `HOME`:** it starts the engine, which would use the real `~/.karsa`. From the repo root:

```sh
T=$(mktemp -d)
sh scripts/build-engine.sh "$T/karsa-engine"
(cd blood/karsa_desktop && blood build karsa_desktop.main --release -o "$T/Karsa")
HOME="$T" KARSA_HOME="$T/.karsa" INGATAN_HOME="$T/.ingatan" KARSA_ENGINE="$T/karsa-engine" "$T/Karsa"
```

- Names are package-wide, `priv` ones too: prefix a private helper with its screen (`ask_`, `conv_`, `pick_`, ...).
- Text the app makes is Indonesian; engine and model text is shown as it is.

## Import rules (enforced by `test/architecture.test.ts`)
- `shared` is the leaf layer: every module may import it, it imports nothing from the project (but see the kernel loaders below) and is as headless as `core`. Error text, atomic writes, process-tree kill, real paths and capped HTTP bodies live there once; do not write a second copy.
- The kernel loaders in `shared` and `permissions` import `blood/*/*.wasm` as files (`with { type: "file" }`), so that the compiled engine embeds them. This is the only way `src/` reaches into `blood/`.
- `core` imports only `core`, `shared` and `llm/types`.
- `llm` and `config` import nothing else from the project except `shared`.
- `tools`, `permissions`, `memory`, `prompt`, `skills` may import `core` and `config` (and themselves), never each other and never `cli`.
- `review` imports only `core` (plus `llm/types`, like `core`) and itself; the review agent factory, tools and gate are injected by `cli`.
- `acp` (ACP protocol layer: JSON-RPC, event mapping, server) imports only `acp` and `core` (never `llm`, not even `llm/types`; use the re-exports in `core`). It is as clean as `core`: no `console.`, `process.*`, `readline`, ANSI codes, `ingatan` or `.karsa`. Streams and callbacks are injected by `cli`.
- `mcp` (generic MCP client over stdio, streamable HTTP or SSE, for the servers in `[mcp]` and the ones an ACP client hands over) is a tier-mate of `tools`/`permissions`/`memory`/`prompt`/`skills`: it may import `core` and `config` (and itself), nothing else; no `ingatan`.
- A new folder under `src/` needs a rule in `test/support/arch-scanner.ts` first; `import()` takes a plain string literal.
- Start-up stays light: `main.ts` loads only the command router, no command loads the MCP SDK before it connects to a server, `karsa acp` does not load the terminal UI (closure tests in `test/architecture.test.ts`).
- Inside `cli` (also enforced, `CLI_AREAS` in `test/support/arch-scanner.ts`): `ui/` (terminal widgets) and `store/` (files under the Karsa home) import no other folder; `session/` (session wiring, `SessionHost`, config loading) imports only `store/`; `commands/` holds one file per subcommand; `frontends/{chat,acp,web,telegram}/` never import each other. Slash commands every front end shares are registered in `session/host-commands.ts` and run through `host.dispatchLine()`.
- Only `cli` imports `acp`, `mcp` and `cli`. Only `cli` wires everything together and touches the terminal.
- In `karsa acp` stdout carries ONLY JSON-RPC messages (one per line). Anything else (warnings, review notices, diagnostics) goes to stderr; `src/cli/frontends/acp/acp.ts` is the only code that writes to stdout in that mode.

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
