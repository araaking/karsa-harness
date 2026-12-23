// What a session spends: the ledger lines of its prompts and the daily / monthly caps checked
// against them, for the main agent, its children and calls made outside any agent.

import type { Config } from "../../config";
import type { Agent } from "../../core";
import { costOf, type PriceOverrides } from "../../llm";
import { createSpendMeter, type CapCheck, type SpendMeter, type SpendSurface } from "../store/spend";

export interface SessionSpendInputs {
  limits: Pick<Config["limits"], "maxCostUsdPerDay" | "maxCostUsdPerMonth">;
  home: string;
  sessionId: string;
  surface: SpendSurface;
  priceOverrides: PriceOverrides;
  /** The model in use until the agent exists. */
  model: string;
  agent: () => Agent | undefined;
  /** The configured provider in use, where there are several. */
  provider?: () => string | undefined;
  now: () => number;
  onWarning: (message: string) => void;
}

export function createSessionSpend(i: SessionSpendInputs) {
  const { priceOverrides: overrides } = i;
  const meter: SpendMeter = createSpendMeter({
    home: i.home, sessionId: i.sessionId, now: i.now, onWarning: i.onWarning,
    surface: i.surface,
    caps: { day: i.limits.maxCostUsdPerDay, month: i.limits.maxCostUsdPerMonth },
    ...(i.provider ? { provider: i.provider } : {}),
    priced: (m) => costOf(m, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, overrides) !== undefined,
  });
  let overCap: CapCheck | undefined;
  let ledger: ReturnType<SpendMeter["follow"]> | undefined;
  const currentModel = (): string => i.agent()?.model ?? i.model;
  return {
    meter,
    /** The price of a call on `model`, by default the current one. */
    priced: (usage: Parameters<typeof costOf>[1], model: string = currentModel()) => costOf(model, usage, overrides),
    follow(agent: Agent): void {
      ledger = meter.follow(agent, "prompt");
    },
    /** `Hooks.spendCheck`: reads the ledger as a prompt starts. */
    async spendCheck(): Promise<(() => string | undefined) | undefined> {
      overCap = await meter.load(currentModel());
      const check = overCap;
      return check && (() => check(ledger?.pending() ?? 0));
    },
    /** What the running prompt's check says with the children's cost on top. */
    overCapWith: (childrenCost: number) => overCap?.((ledger?.pending() ?? 0) + childrenCost),
    overSpendCap: async (model: string) => (await meter.load(model))?.(ledger?.pending() ?? 0),
    record: (model: string, usage: Parameters<typeof costOf>[1], cost: number | undefined) =>
      meter.record({ model, usage, cost }, "prompt"),
    flush: async () => ledger?.flush(),
  };
}
