// The chat's `/model` picker.

import type { ModelPicker } from "../../session/model-command";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";
import type { ChatUi } from "./chat-ui";

export const createModelPicker =
  (ui: ChatUi): ModelPicker =>
  async (choices, note) => {
    ui.releaseReader();
    try {
      return await interactiveSelect(ui.deps.stdin, ui.deps.stdout, "Switch model", choices, 0, ui.color, {
        ...(note ? { subtitle: note } : {}),
        search: true,
        showDefaultTag: false,
        footer: "type to filter · ↑/↓ move · enter switch · esc cancel",
        signal: ui.stop.signal,
      });
    } catch (e) {
      if (e instanceof PromptCancelledError) return undefined;
      throw e;
    }
  };
