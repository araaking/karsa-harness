import type { ContextProvider } from "../../core/hooks";

/** Wraps the brief text for the first user message; an empty brief yields no block. */
export function wrapBrief(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  return `<ingatan-context>\n${trimmed}\n</ingatan-context>`;
}

type CallFn = (name: string, args: Record<string, unknown>) => Promise<{ texts: string[]; isError: boolean }>;

/** Reads business and agent from the header `# Ingatan brief: <business> / <agent>` (first non-empty line). */
export function parseBriefIdentity(text: string): { business: string; agent: string } | undefined {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "");
  if (first === undefined) return undefined;
  const m = /^# Ingatan brief:\s*(.+?)\s*\/\s*(.+?)\s*$/.exec(first.trim());
  return m ? { business: m[1]!, agent: m[2]! } : undefined;
}

export interface BriefResult {
  /** The wrapped block; undefined when the brief is empty. */
  block?: string;
  /** Status-line label from the header, when it parses. */
  label?: string;
}

/** Calls the MCP `brief` tool once. Throws on a tool error. */
export async function fetchBrief(call: CallFn): Promise<BriefResult> {
  const res = await call("brief", {});
  if (res.isError) throw new Error(`brief failed: ${res.texts.join("\n")}`);
  const text = res.texts.join("\n");
  const id = parseBriefIdentity(text);
  return { block: wrapBrief(text), label: id ? `ingatan: ${id.business} / ${id.agent}` : undefined };
}

export function createBriefContextProvider(block: string | undefined): ContextProvider {
  return {
    async blocks() {
      return block === undefined ? [] : [block];
    },
  };
}
