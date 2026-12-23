// MCP resources and prompts helpers (F2-17): generic `mcp_resource_list` / `mcp_resource_read` tools
// (created only when at least one server supports resources), plus prompt descriptors surfaced as
// `/<server>:<prompt>` slash commands. All returned content is framed as untrusted external data.

import type { Client } from "@modelcontextprotocol/client";
import type { Tool, ToolDescription, ToolResult } from "../core";
import { errorMessage } from "../shared/errors";
import { frameUntrusted } from "../shared/untrusted";

export interface McpResourceServer {
  name: string;
  client: Client;
  callTimeoutMs: number;
}

export interface McpPromptRef {
  server: string;
  name: string;
  description?: string;
  /** Returns the prompt text (already framed as untrusted), shown before sending as a user message. */
  get(args?: Record<string, string>, signal?: AbortSignal): Promise<string>;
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
          const res = await s.client.listResources(undefined, { timeout: s.callTimeoutMs, ...(signal ? { signal } : {}) });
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
      try {
        const res = await target.client.readResource({ uri: p.uri }, { timeout: target.callTimeoutMs, ...(signal ? { signal } : {}) });
        const parts = (res.contents ?? []).map((c) => {
          if ("text" in c && typeof c.text === "string") return c.text;
          return `[binary resource ${c.uri}]`;
        });
        const body = await cap(parts.join("\n") || "(empty resource)");
        return {
          content: [{ type: "text", text: frameUntrusted(`mcp:${target.name}:${p.uri}`, body, { scan: opts.injectionScan === true }) }],
        };
      } catch (err) {
        return { content: [{ type: "text", text: `Failed to read resource ${p.uri}: ${errorMessage(err)}` }], isError: true };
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
    const listed = await server.client.listPrompts(undefined, { timeout: server.callTimeoutMs });
    return (listed.prompts ?? []).map((p) => ({
      server: server.name,
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      async get(args, signal) {
        const res = await server.client.getPrompt(
          { name: p.name, ...(args ? { arguments: args } : {}) },
          { timeout: server.callTimeoutMs, ...(signal ? { signal } : {}) },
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
        const capped = opts.capText ? await opts.capText(raw) : raw;
        return frameUntrusted(`mcp_prompt:${server.name}:${p.name}`, capped, { scan: opts.injectionScan === true });
      },
    }));
  } catch {
    return [];
  }
}
