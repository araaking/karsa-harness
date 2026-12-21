// Runs several `afterToolCall` hooks as one: each gets the previous one's result, and one that throws
// is reported and skipped, so it cannot lose what the others added.

import type { Hooks } from "../../core";
import { errorMessage } from "../../shared/errors";

type AfterToolCall = NonNullable<Hooks["afterToolCall"]>;

export function composeAfterToolCall(
  onWarning: (message: string) => void,
  ...hooks: (AfterToolCall | undefined)[]
): AfterToolCall {
  return async (call, result, signal) => {
    let out = result;
    for (const hook of hooks) {
      if (!hook) continue;
      try {
        out = await hook(call, out, signal);
      } catch (e) {
        onWarning(`a hook after ${call.name} failed: ${errorMessage(e)}`);
      }
    }
    return out;
  };
}
