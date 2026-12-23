// The chat's `/model` picker.

import type { ModelPicker } from "../../session/model-command";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";
import type { ChatUi } from "./chat-ui";

export const createModelPicker =
  (ui: ChatUi): ModelPicker =>
  async (list, toggleFavorite, note) => {
    ui.releaseReader();
    try {
      return await interactiveSelect(ui.deps.stdin, ui.deps.stdout, "Switch model", list("").items, 0, ui.color, {
        subtitle: ["type to filter; @provider or @vendor narrows", note].filter(Boolean).join("\n"),
        view: list,
        onCtrlF: toggleFavorite,
        footer: "↑/↓ move · Enter switch · Ctrl+F favorite · Esc cancel",
        signal: ui.stop.signal,
      });
    } catch (e) {
      if (e instanceof PromptCancelledError) return undefined;
      throw e;
    }
  };
