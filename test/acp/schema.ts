// Checks what Karsa sends, as an ACP agent and as an ACP client, against the ACP v1 JSON schema
// (fixtures/acp-v1-schema.json). Only the keywords that schema uses are implemented; there is no
// validator package.

import schema from "./fixtures/acp-v1-schema.json";
import type { AcpPeer, Msg } from "./helpers";

type Node = Record<string, any>;
const defs = schema.$defs as unknown as Record<string, Node>;

function isType(v: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return v === null;
    case "array":
      return Array.isArray(v);
    case "object":
      return typeof v === "object" && v !== null && !Array.isArray(v);
    case "integer":
      return Number.isInteger(v);
    default:
      return typeof v === type;
  }
}

function check(node: Node, v: unknown, path: string): string[] {
  const errors: string[] = [];
  const fail = (what: string): void => void errors.push(`${path}: ${what}`);
  if (node.$ref !== undefined) {
    const target = defs[node.$ref.split("/").pop()!];
    if (!target) return [`${path}: the fixture has no definition ${node.$ref}`];
    errors.push(...check(target, v, path));
  }
  if (node.type !== undefined) {
    const types: string[] = [node.type].flat();
    if (!types.some((t) => isType(v, t))) return [...errors, `${path}: expected ${types.join("|")}, got ${JSON.stringify(v)}`];
  }
  if ("const" in node && v !== node.const) fail(`expected ${JSON.stringify(node.const)}, got ${JSON.stringify(v)}`);
  if (typeof v === "string" && node.minLength !== undefined && v.length < node.minLength) fail("string is too short");
  if (typeof v === "number" && node.minimum !== undefined && v < node.minimum) fail(`below ${node.minimum}`);
  if (typeof v === "number" && node.maximum !== undefined && v > node.maximum) fail(`above ${node.maximum}`);
  if (isType(v, "object")) {
    const obj = v as Record<string, unknown>;
    for (const key of node.required ?? []) if (obj[key] === undefined) fail(`"${key}" is required`);
    for (const [key, value] of Object.entries(obj)) {
      const sub = node.properties?.[key] ?? node.additionalProperties;
      if (typeof sub === "object") errors.push(...check(sub, value, `${path}.${key}`));
    }
  }
  if (Array.isArray(v) && node.items !== undefined) v.forEach((item, i) => errors.push(...check(node.items, item, `${path}[${i}]`)));
  for (const sub of node.allOf ?? []) errors.push(...check(sub, v, path));
  if (node.anyOf !== undefined && !node.anyOf.some((sub: Node) => check(sub, v, path).length === 0)) {
    fail(`matches no anyOf branch: ${JSON.stringify(v).slice(0, 200)}`);
  }
  if (node.oneOf !== undefined) {
    const matches = node.oneOf.filter((sub: Node) => check(sub, v, path).length === 0).length;
    if (matches !== 1) fail(`matches ${matches} oneOf branches: ${JSON.stringify(v).slice(0, 200)}`);
  }
  if (node.not !== undefined && check(node.not, v, path).length === 0) fail("matches a forbidden shape");
  return errors;
}

/** Problems of `value` as the schema definition `definition`; empty when it conforms. */
export function validate(definition: string, value: unknown): string[] {
  const node = defs[definition];
  return node ? check(node, value, definition) : [`the fixture has no definition ${definition}`];
}

/** Requests and notifications the agent sends, by method. */
const OUTGOING: Record<string, string> = {
  "session/update": "SessionNotification",
  "session/request_permission": "RequestPermissionRequest",
  "elicitation/create": "CreateElicitationRequest",
  "fs/read_text_file": "ReadTextFileRequest",
  "fs/write_text_file": "WriteTextFileRequest",
  "terminal/create": "CreateTerminalRequest",
  "terminal/output": "TerminalOutputRequest",
  "terminal/wait_for_exit": "WaitForTerminalExitRequest",
  "terminal/kill": "KillTerminalRequest",
  "terminal/release": "ReleaseTerminalRequest",
};

/** Results of the client's requests, by method. `session/set_model` is not part of v1. */
const RESULTS: Record<string, string | null> = {
  initialize: "InitializeResponse",
  authenticate: "AuthenticateResponse",
  "session/new": "NewSessionResponse",
  "session/load": "LoadSessionResponse",
  "session/resume": "ResumeSessionResponse",
  "session/list": "ListSessionsResponse",
  "session/close": "CloseSessionResponse",
  "session/delete": "DeleteSessionResponse",
  "session/set_mode": "SetSessionModeResponse",
  "session/set_config_option": "SetSessionConfigOptionResponse",
  "session/set_title": "SetSessionTitleResponse",
  "session/prompt": "PromptResponse",
  "session/set_model": null,
  "session/cancel": null,
};

/** What the schema cannot say: the current value of a picker is one of its choices. */
function choiceProblems(body: any): string[] {
  const out: string[] = [];
  for (const option of body?.configOptions ?? []) {
    if (option.type !== "select" || option.options.some((o: any) => o.value === option.currentValue)) continue;
    out.push(`config option "${option.id}": currentValue ${JSON.stringify(option.currentValue)} is not one of its options`);
  }
  const models = body?.models;
  if (models && !models.availableModels.some((m: any) => m.modelId === models.currentModelId)) {
    out.push(`models: currentModelId ${JSON.stringify(models.currentModelId)} is not an available model`);
  }
  return out;
}

/** Every schema problem in what `peer` received from the agent. Error responses are not checked. */
export function schemaProblems(peer: AcpPeer): string[] {
  const out: string[] = [];
  for (const msg of peer.messages) {
    if (msg.method === "$/cancel_request") continue;
    out.push(...choiceProblems(msg.method === "session/update" ? msg.params?.update : msg.result));
    if (msg.method !== undefined) {
      const definition = OUTGOING[msg.method];
      out.push(...(definition ? validate(definition, msg.params) : [`unknown outgoing method ${msg.method}`]));
      continue;
    }
    if (msg.result === undefined) continue;
    const method = peer.sent.get(msg.id!);
    if (method === undefined) continue; // a request the test wrote by hand
    const definition = RESULTS[method];
    if (definition) out.push(...validate(definition, msg.result));
    else if (definition === undefined) out.push(`a result for the unknown method ${method}`);
  }
  return out;
}

/** Requests and notifications Karsa sends as a client, by method. */
const CLIENT_OUTGOING: Record<string, string> = {
  initialize: "InitializeRequest",
  "session/new": "NewSessionRequest",
  "session/load": "LoadSessionRequest",
  "session/resume": "ResumeSessionRequest",
  "session/close": "CloseSessionRequest",
  "session/prompt": "PromptRequest",
  "session/cancel": "CancelNotification",
  "session/set_config_option": "SetSessionConfigOptionRequest",
  "auth/status": "AuthStatusRequest",
  "$/cancel_request": "CancelRequestNotification",
};

/** Karsa's answers to the agent's requests, by method. */
const CLIENT_RESULTS: Record<string, string> = {
  "session/request_permission": "RequestPermissionResponse",
};

/**
 * Every schema problem in what Karsa wrote as a client. `agentMethods` maps the id of each request the
 * agent sent to its method. Error responses are only checked against the JSON-RPC error shape.
 */
export function clientSchemaProblems(written: readonly Msg[], agentMethods: ReadonlyMap<number | string, string>): string[] {
  const out: string[] = [];
  for (const msg of written) {
    if (msg.jsonrpc !== "2.0") out.push(`not JSON-RPC 2.0: ${JSON.stringify(msg)}`);
    if (msg.method !== undefined) {
      const definition = CLIENT_OUTGOING[msg.method];
      out.push(...(definition ? validate(definition, msg.params) : [`unknown outgoing method ${msg.method}`]));
      continue;
    }
    if (msg.error !== undefined) {
      out.push(...validate("Error", msg.error));
      continue;
    }
    const method = agentMethods.get(msg.id!);
    const definition = method === undefined ? undefined : CLIENT_RESULTS[method];
    out.push(...(definition ? validate(definition, msg.result) : [`a result for ${method ?? "an unknown request"}`]));
  }
  return out;
}
