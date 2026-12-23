// Modes, models and config options of an open session: what is advertised, and switching it.

import type { Entry } from "./entry";
import { ErrorCode, invalidParams, RpcError, type Connection } from "./jsonrpc";
import { MODE_IDS, type AcpModel, type ConfigOptionDef, type HostSession } from "./types";

const MODE_NAMES: Record<string, string> = { minimal: "Minimal (read-only)", standard: "Standard", parallel: "Parallel" };

const modeIds = (session: HostSession): readonly string[] => session.modeIds ?? MODE_IDS;
const modeName = (id: string): string => (Object.hasOwn(MODE_NAMES, id) ? MODE_NAMES[id]! : id);

export function modesBlock(session: HostSession): unknown {
  // Advertised only when the session can actually switch: advertising modes that
  // `session/set_mode` then refuses (-32601) would be a broken promise in the response.
  if (session.setMode === undefined) return undefined;
  return {
    availableModes: modeIds(session).map((id) => ({ id, name: modeName(id) })),
    currentModeId: session.mode ?? "standard",
  };
}

/**
 * The models to offer: the host's list, plus the one the session opened with and the one in use (a
 * `--model` outside the list), so the current value is always an option and can be picked again.
 */
function selectableModels(entry: Entry): readonly AcpModel[] | undefined {
  const listed = entry.session.availableModels;
  // No list leaves the choice to the host; an empty one means there is nothing to pick.
  if (listed === undefined || listed.length === 0) return listed;
  const out = [...listed];
  for (const id of [entry.openedModel, entry.session.model]) {
    if (id !== undefined && !out.some((m) => m.modelId === id)) out.push({ modelId: id });
  }
  return out;
}

export function modelsBlock(entry: Entry): unknown {
  const { session } = entry;
  if (session.setModel === undefined) return undefined;
  const listed = selectableModels(entry);
  // An explicitly empty list means "nothing selectable here" — advertise nothing rather than
  // an empty availableModels array with a stray currentModelId.
  if (listed !== undefined && listed.length === 0) return undefined;
  const available = listed ?? (session.model !== undefined ? [{ modelId: session.model }] : []);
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
      type: "select",
      category: "mode",
      currentValue: session.mode ?? "standard",
      options: modeIds(session).map((id) => ({ value: id, name: modeName(id) })),
    });
  }
  const models = selectableModels(entry);
  if (session.setModel !== undefined && models !== undefined && models.length > 0) {
    out.push({
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: session.model ?? models[0]!.modelId,
      options: models.map((m) => ({ value: m.modelId, name: m.name ?? m.modelId })),
    });
  }
  out.push({
    id: "thinking",
    name: "Show thinking",
    type: "select",
    category: "thought_level",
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
  const models = modelsBlock(entry);
  const modes = modesBlock(entry.session);
  return {
    ...(modes !== undefined ? { modes } : {}),
    ...(models !== undefined ? { models } : {}),
    configOptions: configOptionsOf(entry),
  };
}

/** Tells the client every option again, so its pickers follow a change made by any method. */
async function sendConfigOptions(conn: Connection, entry: Entry): Promise<void> {
  await conn.notify("session/update", {
    sessionId: entry.id,
    update: { sessionUpdate: "config_option_update", configOptions: configOptionsOf(entry) },
  });
}

export async function applyMode(conn: Connection, entry: Entry, modeId: string): Promise<void> {
  if (!modeIds(entry.session).includes(modeId)) {
    throw invalidParams(`Unknown mode "${modeId}". Available modes: ${modeIds(entry.session).join(", ")}.`);
  }
  if (!entry.session.setMode) {
    throw new RpcError(ErrorCode.MethodNotFound, "session/set_mode is not supported by this session.");
  }
  await entry.session.setMode(modeId);
  await conn.notify("session/update", {
    sessionId: entry.id,
    update: { sessionUpdate: "current_mode_update", currentModeId: modeId },
  });
  await sendConfigOptions(conn, entry);
}

export async function applyModel(conn: Connection, entry: Entry, modelId: string): Promise<void> {
  const available = selectableModels(entry);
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
  // v1 has no update kind of its own for the model: it is a config option.
  await sendConfigOptions(conn, entry);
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
      await sendConfigOptions(conn, entry);
      break;
    }
    default:
      throw invalidParams(`Unknown config option "${configId}". Known options: mode, model, thinking.`);
  }
}
