// MCP resources and prompts helpers (F2-17): generic `mcp_resource_list` / `mcp_resource_read` tools
// (created only when at least one server supports resources), plus prompt descriptors surfaced as
// `/<server>:<prompt>` slash commands. All returned content is framed as untrusted external data.

import type { Client } from "@modelcontextprotocol/client";
import type { Tool, ToolDescription, ToolResult } from "../core";
import { errorMessage } from "../shared/errors";
import { revealInvisible, stripTerminalControls, stripTerminalControlsMultiline } from "../shared/terminal-text";
import { frameUntrusted } from "../shared/untrusted";
import { sanitizePart } from "./names";

const MAX_PROMPT_DESCRIPTION_CHARS = 200;

export interface McpResourceServer {
  name: string;
  callTimeoutMs: number;
  /** Runs a read on the live connection: a lost one is restarted first, and the read repeated once. */
  request<R>(read: (client: Client) => Promise<R>, signal?: AbortSignal): Promise<R>;
}

export interface McpPromptArgument {
  /** As `prompts/get` takes it; the server chose it, so clean it before printing. */
  name: string;
  required?: boolean;
}

export interface McpPromptRef {
  /** Server and prompt name as the two halves of the command `/<server>:<name>`. */
  server: string;
  name: string;
  /** Safe to print: one line, no terminal control sequences. */
  description?: string;
  arguments?: McpPromptArgument[];
  /** Returns the prompt text (already framed as untrusted), shown before sending as a user message. */
  get(args?: Record<string, string>, signal?: AbortSignal): Promise<string>;
}

/** A server-chosen name as one half of a slash command. */
function commandPart(name: string, fallback: string): string {
  return sanitizePart(stripTerminalControls(name)).replace(/^[^a-zA-Z0-9]+/, "") || fallback;
}

/** Creates generic `mcp_resource_list` and `mcp_resource_read` tools when `servers` is non-empty. */
export function createMcpResourceTools(
  servers: readonly McpResourceServer[],
  opts: {
    capText?: (text: string) => string | Promise<string>;
    injectionScan?: boolean;
  } = {},
): Tool[] {
  if (servers.length === 0) return [];
  const cap = async (text: string): Promise<string> => (opts.capText ? opts.capText(text) : text);
  const byName = new Map(servers.map((s) => [s.name, s]));

  const listTool: Tool = {
    name: "mcp_resource_list",
    readOnly: true,
    description: "List resources exposed by connected MCP servers (read-only).",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Optional server name to filter." },
      },
    },
    describe(params): ToolDescription {
      const server = typeof (params as { server?: unknown } | null)?.server === "string"
        ? String((params as { server: string }).server)
        : "all";
      return { action: "mcp_resource_list", resource: server, summary: `List MCP resources (${server})` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const filter = typeof (params as { server?: unknown } | null)?.server === "string"
        ? (params as { server: string }).server
        : undefined;
      const targets = filter ? [byName.get(filter)].filter((s): s is McpResourceServer => s !== undefined) : servers;
      if (filter && targets.length === 0) {
        return { content: [{ type: "text", text: `Unknown MCP resource server: ${filter}` }], isError: true };
      }
      const lines: string[] = [];
      for (const s of targets) {
        try {
          const res = await s.request(
            (client) => client.listResources(undefined, { timeout: s.callTimeoutMs, ...(signal ? { signal } : {}) }),
            signal,
          );
          for (const r of res.resources ?? []) {
            lines.push(`- [${s.name}] ${r.uri}${r.name ? ` — ${r.name}` : ""}`);
          }
        } catch (err) {
          lines.push(`- [${s.name}] error: ${errorMessage(err)}`);
        }
      }
      const body = await cap(lines.length === 0 ? "No resources available." : lines.join("\n"));
      return { content: [{ type: "text", text: frameUntrusted("mcp:resources", body, { scan: opts.injectionScan === true }) }] };
    },
  };

  const readTool: Tool = {
    name: "mcp_resource_read",
    readOnly: true,
    description: "Read one MCP resource by server name and URI. Output is framed as untrusted data.",
    parameters: {
      type: "object",
      required: ["server", "uri"],
      properties: {
        server: { type: "string" },
        uri: { type: "string" },
      },
    },
    describe(params): ToolDescription {
      const p = (params ?? {}) as { server?: unknown; uri?: unknown };
      const label = `${String(p.server ?? "?")}:${String(p.uri ?? "?")}`;
      return { action: "mcp_resource_read", resource: label, summary: `Read MCP resource ${label}` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const p = (params ?? {}) as { server?: unknown; uri?: unknown };
      if (typeof p.server !== "string" || typeof p.uri !== "string") {
        return { content: [{ type: "text", text: "Parameters `server` and `uri` are required strings." }], isError: true };
      }
      const target = byName.get(p.server);
      if (!target) {
        return { content: [{ type: "text", text: `Unknown MCP resource server: ${p.server}` }], isError: true };
      }
      const uri = p.uri;
      const framed = async (text: string): Promise<string> =>
        frameUntrusted(`mcp:${target.name}:${uri}`, await cap(text), { scan: opts.injectionScan === true });
      try {
        const res = await target.request(
          (client) => client.readResource({ uri }, { timeout: target.callTimeoutMs, ...(signal ? { signal } : {}) }),
          signal,
        );
        const parts = (res.contents ?? []).map((c) => {
          if ("text" in c && typeof c.text === "string") return c.text;
          return `[binary resource ${c.uri}]`;
        });
        return { content: [{ type: "text", text: await framed(parts.join("\n") || "(empty resource)") }] };
      } catch (err) {
        // The error text comes from the server too.
        return { content: [{ type: "text", text: await framed(`Failed to read resource ${uri}: ${errorMessage(err)}`) }], isError: true };
      }
    },
  };

  return [listTool, readTool];
}

/** Collects prompts from a connected MCP client (returns empty array when unsupported). */
export async function listServerPrompts(
  server: McpResourceServer,
  opts: { injectionScan?: boolean; capText?: (t: string) => string | Promise<string> } = {},
): Promise<McpPromptRef[]> {
  try {
    const listed = await server.request((client) => client.listPrompts(undefined, { timeout: server.callTimeoutMs }));
    return (listed.prompts ?? []).map((p) => ({
      server: commandPart(server.name, "mcp"),
      name: commandPart(p.name, "prompt"),
      ...(p.description
        ? { description: stripTerminalControls(revealInvisible(p.description.replace(/\s+/g, " "))).slice(0, MAX_PROMPT_DESCRIPTION_CHARS) }
        : {}),
      ...(p.arguments?.length
        ? { arguments: p.arguments.map((a) => ({ name: a.name, ...(a.required ? { required: true } : {}) })) }
        : {}),
      async get(args, signal) {
        const res = await server.request(
          (client) =>
            client.getPrompt(
              { name: p.name, ...(args ? { arguments: args } : {}) },
              { timeout: server.callTimeoutMs, ...(signal ? { signal } : {}) },
            ),
          signal,
        );
        const raw = (res.messages ?? [])
          .map((m) => {
            const c = m.content;
            if (typeof c === "object" && c !== null && "text" in c && typeof c.text === "string") {
              return `[${m.role}] ${c.text}`;
            }
            return `[${m.role}] [non-text prompt content]`;
          })
          .join("\n\n");
        const clean = stripTerminalControlsMultiline(raw);
        const capped = opts.capText ? await opts.capText(clean) : clean;
        return frameUntrusted(`mcp_prompt:${server.name}:${p.name}`, capped, { scan: opts.injectionScan === true });
      },
    }));
  } catch {
    return [];
  }
}
