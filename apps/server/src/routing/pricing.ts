import type { TurnTokenUsage, UsageCostSource, UsageModelPriceOverride } from "@t3tools/contracts";

import { createOverrideRateTable, parseRateTable, priceUsage } from "../usage/usagePricing.ts";
import type { RoutingBilling } from "./schema.ts";

export type RoutingUsageStatus = TurnTokenUsage["usageStatus"];
export type RoutingPricingOverrides = Readonly<Record<string, UsageModelPriceOverride>>;

export interface TurnCostInput {
  readonly provider: string;
  readonly model: string;
  readonly billing: RoutingBilling;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly reasoningTokens: number;
  readonly reportedCostUsd?: number | null;
  readonly usageStatus: RoutingUsageStatus | null;
  readonly overrides?: RoutingPricingOverrides;
}

export interface TurnCost {
  readonly virtualCostUsd: number;
  readonly actualCostUsd: number;
  readonly costSource: UsageCostSource;
}

type Rate = readonly [input: number, output: number, cacheRead?: number, cacheWrite?: number];

function tokenRates([input, output, cacheRead, cacheWrite]: Rate, suffix = "") {
  return {
    [`input_cost_per_token${suffix}`]: input / 1_000_000,
    [`output_cost_per_token${suffix}`]: output / 1_000_000,
    ...(cacheRead === undefined
      ? {}
      : { [`cache_read_input_token_cost${suffix}`]: cacheRead / 1_000_000 }),
    ...(cacheWrite === undefined
      ? {}
      : { [`cache_creation_input_token_cost${suffix}`]: cacheWrite / 1_000_000 }),
  };
}

function rate(base: Rate, contextTier?: readonly [thresholdK: number, rates: Rate]) {
  return contextTier === undefined
    ? tokenRates(base)
    : { ...tokenRates(base), ...tokenRates(contextTier[1], `_above_${contextTier[0]}k_tokens`) };
}

// Standard USD per million tokens from UsageService's LiteLLM source (6a1a4ee5).
const bundledRates = parseRateTable({
  "claude-fable-5": rate([10, 50, 1, 12.5]),
  "claude-fable-5-1": rate([10, 50, 0.25, 12.5]),
  "claude-fable-5-2": rate([8, 40, 0.2, 10]),
  "claude-haiku-4-5": rate([1, 5, 0.1, 1.25]),
  "claude-haiku-4-5-20251001": rate([1, 5, 0.1, 1.25]),
  "claude-haiku-5-5": rate([0.1, 0.5, 0.01, 0.125], [100, [0.5, 2.5, 0.05, 0.625]]),
  "claude-opus-4-5": rate([5, 25, 0.5, 6.25]),
  "claude-opus-4-5-20251101": rate([5, 25, 0.5, 6.25]),
  "claude-opus-4-6": rate([5, 25, 0.5, 6.25]),
  "claude-opus-4-6-20260205": rate([5, 25, 0.5, 6.25]),
  "claude-opus-4-7": rate([5, 25, 0.5, 6.25]),
  "claude-opus-4-7-20260416": rate([5, 25, 0.5, 6.25]),
  "claude-opus-4-8": rate([5, 25, 0.5, 6.25]),
  "claude-opus-5": rate([5, 25, 0.5, 6.25]),
  "claude-opus-5-5": rate([4, 20, 0.2, 5]),
  "claude-sonnet-4-5": rate([3, 15, 0.3, 3.75]),
  "claude-sonnet-4-5-20250929": rate([3, 15, 0.3, 3.75]),
  "claude-sonnet-4-6": rate([3, 15, 0.3, 3.75]),
  "claude-sonnet-5": rate([2, 10, 0.2, 2.5]),
  "claude-sonnet-5-5": rate([2, 10, 0.1, 2.5]),
  "gemini/gemini-2.5-flash": rate([0.3, 2.5, 0.03]),
  "gemini/gemini-2.5-flash-lite": rate([0.1, 0.4, 0.01]),
  "gemini/gemini-2.5-pro": rate([1.25, 10, 0.125], [200, [2.5, 15, 0.25]]),
  "gemini/gemini-3-flash-preview": rate([0.5, 3, 0.05]),
  "gemini/gemini-3.1-flash-lite": rate([0.25, 1.5, 0.025]),
  "gemini/gemini-3.1-flash-lite-preview": rate([0.25, 1.5, 0.025]),
  "gemini/gemini-3.1-pro-preview": rate([2, 12, 0.2], [200, [4, 18, 0.4]]),
  "gemini/gemini-3.5-flash": rate([1.5, 9, 0.15]),
  "gemini/gemini-3.5-flash-lite": rate([0.3, 2.5, 0.03]),
  "gemini/gemini-3.6-flash": rate([0.75, 3.75, 0.075]),
  "gemini/gemini-3.7-flash": rate([0.75, 3.75, 0.075]),
  "gemini/gemini-3.8-flash": rate([0.75, 3.75, 0.075]),
  "gpt-5": rate([1.25, 10, 0.125]),
  "gpt-5-2025-08-07": rate([1.25, 10, 0.125]),
  "gpt-5-codex": rate([1.25, 10, 0.125]),
  "gpt-5-mini": rate([0.25, 2, 0.025]),
  "gpt-5-mini-2025-08-07": rate([0.25, 2, 0.025]),
  "gpt-5-nano": rate([0.05, 0.4, 0.005]),
  "gpt-5-nano-2025-08-07": rate([0.05, 0.4, 0.005]),
  "gpt-5-pro": rate([15, 120]),
  "gpt-5-pro-2025-10-06": rate([15, 120]),
  "gpt-5.1": rate([1.25, 10, 0.125]),
  "gpt-5.1-2025-11-13": rate([1.25, 10, 0.125]),
  "gpt-5.1-codex": rate([1.25, 10, 0.125]),
  "gpt-5.1-codex-max": rate([1.25, 10, 0.125]),
  "gpt-5.1-codex-mini": rate([0.25, 2, 0.025]),
  "gpt-5.2": rate([1.75, 14, 0.175]),
  "gpt-5.2-2025-12-11": rate([1.75, 14, 0.175]),
  "gpt-5.2-codex": rate([1.75, 14, 0.175]),
  "gpt-5.2-pro": rate([21, 168]),
  "gpt-5.2-pro-2025-12-11": rate([21, 168]),
  "gpt-5.3-codex": rate([1.75, 14, 0.175]),
  "gpt-5.4": rate([2.5, 15, 0.25], [272, [5, 22.5, 0.5]]),
  "gpt-5.4-2026-03-05": rate([2.5, 15, 0.25], [272, [5, 22.5, 0.5]]),
  "gpt-5.4-mini": rate([0.75, 4.5, 0.075]),
  "gpt-5.4-mini-2026-03-17": rate([0.75, 4.5, 0.075]),
  "gpt-5.4-nano": rate([0.2, 1.25, 0.02]),
  "gpt-5.4-nano-2026-03-17": rate([0.2, 1.25, 0.02]),
  "gpt-5.4-pro": rate([30, 180], [272, [60, 270]]),
  "gpt-5.4-pro-2026-03-05": rate([30, 180], [272, [60, 270]]),
  "gpt-5.5": rate([5, 30, 0.5], [272, [10, 45, 1]]),
  "gpt-5.5-2026-04-23": rate([5, 30, 0.5], [272, [10, 45, 1]]),
  "gpt-5.5-pro": rate([30, 180], [272, [60, 270]]),
  "gpt-5.5-pro-2026-04-23": rate([30, 180], [272, [60, 270]]),
  "gpt-5.6": rate([5, 30, 0.5, 6.25], [272, [10, 45, 1, 12.5]]),
  "gpt-5.6-luna": rate([0.2, 1.2, 0.02, 0.25], [272, [0.4, 1.8, 0.04, 0.5]]),
  "gpt-5.6-sol": rate([5, 30, 0.5, 6.25], [272, [10, 45, 1, 12.5]]),
  "gpt-5.6-terra": rate([2, 12, 0.2, 2.5], [272, [4, 18, 0.4, 5]]),
  "gpt-6-astra": rate([10, 50, 1, 12.5], [272, [20, 75, 2, 25]]),
  "gpt-6-luna": rate([0.1, 0.5, 0.01, 0.125], [272, [0.2, 0.75, 0.02, 0.25]]),
  "gpt-6-sol": rate([2, 10, 0.2, 2.5], [272, [4, 15, 0.4, 5]]),
  "gpt-6.1-sol": rate([2, 10, 0.1, 2.5], [272, [4, 15, 0.2, 5]]),
  "gpt-6.1-terra": rate([1, 5, 0.05, 1.25], [272, [2, 7.5, 0.1, 2.5]]),
  "gpt-6.2-astra": rate([8, 40, 0.4, 10], [272, [16, 60, 0.8, 20]]),
  "gpt-6.2-sol": rate([2, 10, 0.1, 2.5], [272, [4, 15, 0.2, 5]]),
  "xai/grok-4.20": rate([1.25, 2.5, 0.2], [200, [2.5, 5, 0.4]]),
  "xai/grok-4.3": rate([1.25, 2.5, 0.2], [200, [2.5, 5, 0.4]]),
  "xai/grok-4.3-latest": rate([1.25, 2.5, 0.2], [200, [2.5, 5, 0.4]]),
  "xai/grok-4.5": rate([2, 6, 0.3], [200, [4, 12, 0.6]]),
  "xai/grok-4.5-latest": rate([2, 6, 0.3], [200, [4, 12, 0.6]]),
  "xai/grok-4.6": rate([2, 6, 0.5], [200, [4, 12, 1]]),
  "xai/grok-4.6-latest": rate([2, 6, 0.5], [200, [4, 12, 1]]),
  "xai/grok-4.7": rate([2, 6, 0.5], [200, [4, 12, 1]]),
  "xai/grok-4.7-latest": rate([2, 6, 0.5], [200, [4, 12, 1]]),
  "xai/grok-build-0.1": rate([1, 2, 0.2], [200, [2, 4, 0.4]]),
  "xai/grok-build-latest": rate([2, 6, 0.3], [200, [4, 12, 0.6]]),
  "xai/grok-code-fast-1": rate([1, 2, 0.2], [200, [2, 4, 0.4]]),
});

export function calculateTurnCost(input: TurnCostInput): TurnCost {
  if (input.usageStatus === "unavailable") {
    return { virtualCostUsd: 0, actualCostUsd: 0, costSource: "unpriced" };
  }

  const overrides =
    input.overrides === undefined
      ? undefined
      : createOverrideRateTable(
          Object.fromEntries(
            Object.entries(input.overrides).map(([model, rates]) => [
              model.trim().toLowerCase(),
              rates,
            ]),
          ),
        );

  const listPrice = priceUsage(
    bundledRates,
    {
      model: input.model.trim().toLowerCase(),
      totals: {
        uncachedInputTokens: Math.max(
          0,
          input.inputTokens - input.cachedInputTokens - input.cacheCreationTokens,
        ),
        cachedInputTokens: input.cachedInputTokens,
        cacheCreationTokens: input.cacheCreationTokens,
        outputTokens: input.outputTokens,
        reasoningTokens: input.reasoningTokens,
      },
      speed: "standard",
      reportedCostUsd: null,
    },
    overrides,
  );

  const reported = input.billing === "metered" ? input.reportedCostUsd : null;
  return {
    virtualCostUsd: listPrice.costUsd,
    actualCostUsd: input.billing === "metered" ? (reported ?? listPrice.costUsd) : 0,
    costSource: reported == null ? listPrice.costSource : "providerReported",
  };
}
