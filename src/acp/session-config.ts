// Modes, models and config options of an open session: what is advertised, and switching it.

import type { Entry } from "./entry";
import { ErrorCode, invalidParams, RpcError, type Connection } from "./jsonrpc";
import { MODE_IDS, type ConfigOptionDef, type HostSession } from "./types";

const MODE_NAMES: Record<string, string> = { minimal: "Minimal (read-only)", standard: "Standard", parallel: "Parallel" };

export function modesBlock(session: HostSession): unknown {
  // Advertised only when the session can actually switch: advertising modes that
  // `session/set_mode` then refuses (-32601) would be a broken promise in the response.
  if (session.setMode === undefined) return undefined;
  return {
    availableModes: MODE_IDS.map((id) => ({ id, name: MODE_NAMES[id] ?? id })),
    currentModeId: session.mode ?? "standard",
  };
}

export function modelsBlock(session: HostSession): unknown {
  if (session.setModel === undefined) return undefined;
  // An explicitly empty list means "nothing selectable here" — advertise nothing rather than
  // an empty availableModels array with a stray currentModelId.
  if (session.availableModels !== undefined && session.availableModels.length === 0) return undefined;
  const available = session.availableModels ?? (session.model !== undefined ? [{ modelId: session.model }] : []);
  if (available.length === 0) return undefined;
  return {
    availableModels: available.map((m) => ({ modelId: m.modelId, ...(m.name !== undefined ? { name: m.name } : {}) })),
    currentModelId: session.model ?? available[0]?.modelId,
  };
}

export function configOptionsOf(entry: Entry): ConfigOptionDef[] {
  const out: ConfigOptionDef[] = [];
  const { session } = entry;
  if (session.setMode !== undefined) {
    out.push({
      id: "mode",
      name: "Mode",
      type: "enum",
      currentValue: session.mode ?? "standard",
      options: MODE_IDS.map((id) => ({ value: id, name: MODE_NAMES[id] ?? id })),
    });
  }
  if (session.setModel !== undefined && session.availableModels !== undefined && session.availableModels.length > 0) {
    out.push({
      id: "model",
      name: "Model",
      type: "enum",
      currentValue: session.model ?? session.availableModels[0]!.modelId,
      options: session.availableModels.map((m) => ({ value: m.modelId, name: m.name ?? m.modelId })),
    });
  }
  out.push({
    id: "thinking",
    name: "Show thinking",
    type: "enum",
    currentValue: entry.translator.showThinkingOn ? "on" : "off",
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  });
  return out;
}

/** The modes/models/configOptions fields of a session/new|load|resume response. */
export function sessionExtras(entry: Entry): Record<string, unknown> {
  const models = modelsBlock(entry.session);
  const modes = modesBlock(entry.session);
  return {
    ...(modes !== undefined ? { modes } : {}),
    ...(models !== undefined ? { models } : {}),
    configOptions: configOptionsOf(entry),
  };
}

export async function applyMode(conn: Connection, entry: Entry, modeId: string): Promise<void> {
  if (!(MODE_IDS as readonly string[]).includes(modeId)) {
    throw invalidParams(`Unknown mode "${modeId}". Available modes: ${MODE_IDS.join(", ")}.`);
  }
  if (!entry.session.setMode) {
    throw new RpcError(ErrorCode.MethodNotFound, "session/set_mode is not supported by this session.");
  }
  await entry.session.setMode(modeId);
  await conn.notify("session/update", {
    sessionId: entry.id,
    update: { sessionUpdate: "current_mode_update", currentModeId: modeId },
  });
}

export async function applyModel(conn: Connection, entry: Entry, modelId: string): Promise<void> {
  const available = entry.session.availableModels;
  // An explicitly provided list (even empty) bounds what may be picked; only an ABSENT list
  // leaves the choice to the host.
  if (available !== undefined && !available.some((m) => m.modelId === modelId)) {
    throw invalidParams(
      `Unknown model "${modelId}". Available models: ${available.map((m) => m.modelId).join(", ")}.`,
    );
  }
  if (!entry.session.setModel) {
    throw new RpcError(ErrorCode.MethodNotFound, "session/set_model is not supported by this session.");
  }
  await entry.session.setModel(modelId);
  await conn.notify("session/update", {
    sessionId: entry.id,
    update: { sessionUpdate: "current_model_update", currentModelId: modelId },
  });
}

export async function applyConfigOption(conn: Connection, entry: Entry, configId: string, value: string): Promise<void> {
  switch (configId) {
    case "mode":
      await applyMode(conn, entry, value);
      break;
    case "model":
      await applyModel(conn, entry, value);
      break;
    case "thinking": {
      if (value !== "on" && value !== "off") {
        throw invalidParams(`The thinking option takes "on" or "off" (got "${value}").`);
      }
      const on = value === "on";
      // Host first: if applying the option throws, the translator (and thus configOptionsOf)
      // must not already claim the new state.
      await entry.session.setShowThinking?.(on);
      entry.translator.setShowThinking(on);
      break;
    }
    default:
      throw invalidParams(`Unknown config option "${configId}". Known options: mode, model, thinking.`);
  }
}
