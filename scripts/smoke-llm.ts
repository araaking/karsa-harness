// Manual smoke test against a real provider. NOT part of `bun test`.
//
//   bun run scripts/smoke-llm.ts --provider anthropic|openai-compat --model <id> --key-env <ENV_NAME> [--base-url <url>]
//
// The API key is read from the environment variable NAMED by --key-env. It is never printed.

import { createAnthropicClient, createOpenAiCompatClient, costOf, type LlmClient, type LlmRequest } from "../src/llm";

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a?.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[a.slice(2)] = next;
        i++;
      } else {
        out[a.slice(2)] = "";
      }
    }
  }
  return out;
}

const USAGE =
  "Usage: bun run scripts/smoke-llm.ts --provider anthropic|openai-compat --model <id> --key-env <ENV_NAME> [--base-url <url>]";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const provider = args.provider;
  const model = args.model;
  const keyEnv = args["key-env"];
  const baseUrl = args["base-url"];

  if ((provider !== "anthropic" && provider !== "openai-compat") || !model || !keyEnv) {
    console.error(USAGE);
    return 2;
  }
  const apiKey = process.env[keyEnv];
  if (!apiKey) {
    console.error(`Environment variable ${keyEnv} is not set (or empty). Set it to your API key and run again.`);
    console.error(USAGE);
    return 2;
  }
  if (provider === "openai-compat" && !baseUrl && !args["base-url"]) {
    console.error("Note: no --base-url given; using https://api.openai.com/v1");
  }

  const client: LlmClient =
    provider === "anthropic"
      ? createAnthropicClient({ apiKey, ...(baseUrl ? { baseUrl } : {}) })
      : createOpenAiCompatClient({ apiKey, baseUrl: baseUrl || "https://api.openai.com/v1" });

  const request: LlmRequest = {
    model,
    system: "You are a terse assistant. When asked to echo, you must use the echo tool.",
    messages: [{ role: "user", content: [{ type: "text", text: "Use the echo tool with text 'ping', then tell me you are done." }] }],
    tools: [
      {
        name: "echo",
        description: "Returns the given text unchanged.",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ],
    maxTokens: 512,
  };

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  let failed = false;
  for await (const event of client.stream(request, controller.signal)) {
    if (event.type === "done") {
      console.log("[done]", JSON.stringify({ stopReason: event.stopReason, content: event.message.content }));
      console.log("[usage]", JSON.stringify(event.usage));
      const cost = costOf(model, event.usage);
      console.log("[cost]", cost === undefined ? "unknown (model not in price table)" : `$${cost.toFixed(6)}`);
    } else {
      if (event.type === "error") failed = true;
      console.log(`[${event.type}]`, JSON.stringify(event));
    }
  }
  return failed ? 1 : 0;
}

process.exit(await main());
