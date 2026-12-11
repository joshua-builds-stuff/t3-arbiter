import {
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  type ProviderInstanceId,
  type RoutingProviderModelUsage,
  type RoutingProviderUsageStatus,
  type RoutingProviderUsageSummary,
  type RoutingUsageResponse,
  type RoutingUsageWindowSummary,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings,
} from "@t3tools/contracts";

import { windowLimitsModel as claudeWindowLimitsModel } from "../provider/claudeUsageLimits.ts";
import type { CooldownStoreImpl } from "./cooldown.ts";
import type { CandidateRef, ProviderCandidate, RoutingConfig } from "./schema.ts";

/** Background usage-monitor refresh cadence while usage balancing is active. */
export const ROUTING_USAGE_POLL_INTERVAL_MS = 120_000;

/** Minimum gap between post-turn automatic usage refreshes so bursts don't spam probes. */
export const ROUTING_USAGE_POST_TURN_DEBOUNCE_MS = 30_000;

/** Readings older than 30 minutes are surfaced as stale and excluded from rebalancing shifts. */
export const ROUTING_USAGE_STALE_AFTER_MS = 30 * 60_000;

export interface CandidateUsageReading {
  readonly provider: string;
  readonly model: string;
  /** Binding (most-constrained) window utilization, 0-100. */
  readonly usedPercent: number;
  /** Binding remaining headroom (`100 - usedPercent`), 0-100. */
  readonly remainingPercent: number;
  readonly windowId: string;
  readonly windowLabel: string;
  readonly windowKind: ServerProviderUsageWindow["kind"];
  readonly resetsAt: string | null;
  readonly checkedAt: string;
  readonly stale: boolean;
}

export type CandidateUsageReader = (
  candidate: Pick<ProviderCandidate, "provider" | "model">,
  now: number,
) => CandidateUsageReading | null;

const clampPercent = (value: number) => Math.max(0, Math.min(100, value));
const roundPercent = (value: number) => Math.round(clampPercent(value) * 10) / 10;

const parseIsoMs = (value: string | undefined): number | null => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Resolves an alias to its canonical model slug when the provider advertises aliases. */
function canonicalModelSlug(provider: ServerProvider, model: string): string {
  return provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
}

/**
 * Selects the subset of `provider.usageLimits.windows` that govern `model` (or the provider's
 * core plan when `model` is omitted), mirroring `exhaustedUsageWindow` across all drivers.
 */
export function applicableUsageWindows(
  provider: ServerProvider,
  model?: string,
): readonly ServerProviderUsageWindow[] {
  const windows = provider.usageLimits?.windows ?? [];
  if (windows.length === 0) return [];

  const canonical = model === undefined ? undefined : canonicalModelSlug(provider, model);
  const base = windows.filter((window) => {
    if (model !== undefined && window.modelIds !== undefined) {
      if (
        !window.modelIds.includes(model) &&
        (canonical === undefined || !window.modelIds.includes(canonical))
      ) {
        return false;
      }
    }
    if (model !== undefined && window.providerIds !== undefined) {
      if (!window.providerIds.includes(model.split("/")[0] ?? "")) {
        return false;
      }
    }
    return true;
  });

  switch (provider.driver) {
    case "claudeAgent": {
      const hasPlanWindows = base.some(
        (window) =>
          window.id === "five_hour" ||
          window.id === "seven_day" ||
          window.id.startsWith("seven_day_"),
      );
      return base.filter((window) => {
        if (window.id === "monthly_spend" && hasPlanWindows) return false;
        if (model === undefined) {
          return !window.id.startsWith("seven_day_");
        }
        return claudeWindowLimitsModel(window, canonical ?? model);
      });
    }
    case "codex": {
      const hasPlanWindows = base.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return base.filter((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "antigravity": {
      if (canonical === undefined) return base;
      const family = canonical.match(/^(gemini|claude|gpt)-/)?.[1];
      if (family === undefined) return base;
      const matched = base.filter((window) => {
        const pool = window.id.match(/^(gemini|3p)-/)?.[1];
        return pool === undefined || (pool === "gemini") === (family === "gemini");
      });
      return matched.length > 0 ? matched : base;
    }
    case "cursor": {
      if (model === undefined) {
        const specific = base.filter((window) => window.id !== "totalPercentUsed");
        return specific.length > 0 ? specific : base;
      }
      const isAutoPool = /^(auto|default|grok|composer)/.test(model);
      const preferredId = isAutoPool ? "autoPercentUsed" : "apiPercentUsed";
      const preferred = base.filter((window) => window.id === preferredId);
      if (preferred.length > 0) return preferred;
      const total = base.filter((window) => window.id === "totalPercentUsed");
      return total.length > 0 ? total : base;
    }
    case "opencode": {
      if (model === undefined) return base;
      return base.filter(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    }
    default:
      return base;
  }
}

/** Effective used % at `now`: an expired reset window has already refilled to 0% used. */
export function effectiveWindowUsedPercent(window: ServerProviderUsageWindow, now: number): number {
  const resetsAtMs = parseIsoMs(window.resetsAt);
  if (resetsAtMs !== null && resetsAtMs <= now) return 0;
  return roundPercent(window.usedPercent);
}

/**
 * Computes the binding (most-constrained) quota reading for `(provider, model)` at `now`.
 * Returns `null` when the provider has no measured usage windows.
 */
export function measureProviderUsage(
  provider: ServerProvider,
  now: number,
  model?: string,
): CandidateUsageReading | null {
  const limits = provider.usageLimits;
  if (limits === undefined || limits.windows.length === 0) return null;
  const windows = applicableUsageWindows(provider, model);
  if (windows.length === 0) return null;

  let bindingWindow = windows[0]!;
  let bindingUsed = effectiveWindowUsedPercent(bindingWindow, now);
  for (let index = 1; index < windows.length; index += 1) {
    const window = windows[index]!;
    const used = effectiveWindowUsedPercent(window, now);
    if (used > bindingUsed) {
      bindingWindow = window;
      bindingUsed = used;
    }
  }

  const checkedAtMs = parseIsoMs(limits.checkedAt);
  const stale = checkedAtMs === null || now - checkedAtMs > ROUTING_USAGE_STALE_AFTER_MS;

  return {
    provider: provider.instanceId,
    model: model ?? "",
    usedPercent: bindingUsed,
    remainingPercent: roundPercent(100 - bindingUsed),
    windowId: bindingWindow.id,
    windowLabel: bindingWindow.label,
    windowKind: bindingWindow.kind,
    resetsAt: bindingWindow.resetsAt ?? null,
    checkedAt: limits.checkedAt,
    stale,
  };
}

/** Creates a synchronous usage reader over the current provider snapshots for `resolveRoute`. */
export function makeCandidateUsageReader(
  providers: readonly ServerProvider[],
): CandidateUsageReader {
  const byInstance = new Map<string, ServerProvider>(
    providers.map((provider) => [provider.instanceId, provider]),
  );
  return (candidate, now) => {
    const snapshot = byInstance.get(candidate.provider);
    if (snapshot === undefined) return null;
    return measureProviderUsage(snapshot, now, candidate.model);
  };
}

function collectConfiguredModelsByProvider(config: RoutingConfig): Map<string, string[]> {
  const result = new Map<string, Set<string>>();
  const add = (provider: string, model: string) => {
    let models = result.get(provider);
    if (models === undefined) {
      models = new Set();
      result.set(provider, models);
    }
    models.add(model);
  };
  const visitRef = (ref: CandidateRef) => {
    if (typeof ref === "string") {
      const target = config.targets[ref];
      if (target?.type === "pinned") {
        add(target.provider, target.model);
      }
      return;
    }
    add(ref.provider, ref.model);
  };

  for (const target of Object.values(config.targets)) {
    if (target.type === "pinned") {
      add(target.provider, target.model);
      target.fallback?.forEach(visitRef);
    }
  }
  for (const policy of config.policies) {
    visitRef(policy.target);
    policy.fallback?.forEach(visitRef);
  }
  config.fallback_chain?.forEach(visitRef);

  return new Map([...result.entries()].map(([provider, models]) => [provider, [...models]]));
}

/** Builds the live provider quota snapshot served by `GET /api/routing/usage`. */
export function buildRoutingUsageSummary(input: {
  readonly config: RoutingConfig;
  readonly providers: readonly ServerProvider[];
  readonly settings?: Pick<ServerSettings, "providerModelPreferences"> | undefined;
  readonly cooldowns?: CooldownStoreImpl | undefined;
  readonly now: number;
  readonly monitorActive: boolean;
}): RoutingUsageResponse {
  const liveById = new Map<string, ServerProvider>(
    input.providers.map((provider) => [provider.instanceId, provider]),
  );
  const configuredModels = collectConfiguredModelsByProvider(input.config);
  const providerIds = new Set<string>([
    ...Object.keys(input.config.providers),
    ...input.providers
      .filter((provider) => provider.enabled)
      .map((provider) => provider.instanceId),
  ]);

  const summaries: RoutingProviderUsageSummary[] = [];
  for (const providerId of providerIds) {
    const snapshot = liveById.get(providerId);
    const configProvider = input.config.providers[providerId];
    const billing = configProvider?.billing ?? "subscription";
    const available =
      snapshot !== undefined &&
      snapshot.enabled &&
      snapshot.installed &&
      isProviderAvailable(snapshot) &&
      snapshot.auth.status !== "unauthenticated";

    const hiddenModels = new Set(
      input.settings?.providerModelPreferences?.[providerId as ProviderInstanceId]?.hiddenModels ??
        [],
    );
    const modelsToInspect = (configuredModels.get(providerId) ?? []).filter((model) => {
      if (!hiddenModels.has(model)) return true;
      return snapshot?.models.some((entry) => entry.slug === model && entry.isCustom) ?? false;
    });

    const modelReadings: RoutingProviderModelUsage[] = modelsToInspect.map((model) => {
      const reading =
        snapshot === undefined ? null : measureProviderUsage(snapshot, input.now, model);
      return {
        model,
        remainingPercent: reading?.remainingPercent ?? null,
        usedPercent: reading?.usedPercent ?? null,
        bindingWindowLabel: reading?.windowLabel ?? null,
        resetsAt: reading?.resetsAt ?? null,
        stale: reading?.stale ?? false,
      };
    });

    const providerReading =
      snapshot === undefined ? null : measureProviderUsage(snapshot, input.now);
    const firstModelReading =
      modelReadings.find((entry) => entry.remainingPercent !== null) ?? null;
    const effectiveRemaining =
      providerReading?.remainingPercent ?? firstModelReading?.remainingPercent ?? null;
    const effectiveUsed = providerReading?.usedPercent ?? firstModelReading?.usedPercent ?? null;
    const bindingWindowLabel =
      providerReading?.windowLabel ?? firstModelReading?.bindingWindowLabel ?? null;
    const bindingWindowResetsAt = providerReading?.resetsAt ?? firstModelReading?.resetsAt ?? null;
    const stale = providerReading?.stale ?? firstModelReading?.stale ?? false;
    const cooldownUntil = input.cooldowns?.getCooldownUntil(providerId, input.now) ?? null;

    let status: RoutingProviderUsageStatus;
    if (!available) {
      status = "unavailable";
    } else if (cooldownUntil !== null) {
      status = "cooling_down";
    } else if (effectiveRemaining !== null && effectiveRemaining <= 0) {
      status = "exhausted";
    } else if (effectiveRemaining === null) {
      status = "unmeasured";
    } else {
      status = "ok";
    }

    const windows: RoutingUsageWindowSummary[] = (snapshot?.usageLimits?.windows ?? []).map(
      (window) => {
        const usedPercent = effectiveWindowUsedPercent(window, input.now);
        return {
          id: window.id,
          kind: window.kind,
          label: window.label,
          usedPercent,
          remainingPercent: roundPercent(100 - usedPercent),
          resetsAt: window.resetsAt ?? null,
        };
      },
    );

    const driver = snapshot?.driver ?? providerId;
    const displayName =
      snapshot?.displayName ??
      PROVIDER_DISPLAY_NAMES[driver as keyof typeof PROVIDER_DISPLAY_NAMES] ??
      providerId;

    summaries.push({
      provider: providerId,
      driver,
      displayName,
      billing,
      available,
      status,
      remainingPercent: effectiveRemaining,
      usedPercent: effectiveUsed,
      bindingWindowLabel,
      bindingWindowResetsAt,
      checkedAt: snapshot?.usageLimits?.checkedAt ?? null,
      stale,
      cooldownUntil,
      windows,
      models: modelReadings,
    });
  }

  // Sort available measured providers first (highest remaining % first), then unmeasured/unavailable.
  summaries.sort((left, right) => {
    const rank = (entry: RoutingProviderUsageSummary) =>
      entry.status === "ok"
        ? 0
        : entry.status === "cooling_down"
          ? 1
          : entry.status === "exhausted"
            ? 2
            : entry.status === "unmeasured"
              ? 3
              : 4;
    const diff = rank(left) - rank(right);
    if (diff !== 0) return diff;
    const leftRem = left.remainingPercent ?? -1;
    const rightRem = right.remainingPercent ?? -1;
    if (rightRem !== leftRem) return rightRem - leftRem;
    return left.displayName.localeCompare(right.displayName);
  });

  return {
    checkedAt: input.now,
    monitorActive: input.monitorActive,
    pollIntervalMs: ROUTING_USAGE_POLL_INTERVAL_MS,
    balanceUsage: input.config.behavior.balance_usage,
    balanceUsageDeltaPercent: input.config.behavior.balance_usage_delta_percent,
    providers: summaries,
  };
}
