import type { MemoryProvider, MemorySession } from "./types";

export function createNoneSession(): MemorySession {
  return {
    guidance: "",
    tools: [],
    async onTurnEnd() {},
    async stop() {},
  };
}

/** The provider that does nothing. */
export function createNoneProvider(): MemoryProvider {
  return {
    name: "none",
    async setup() {},
    async doctor() {
      return [];
    },
    async start() {
      return createNoneSession();
    },
  };
}
