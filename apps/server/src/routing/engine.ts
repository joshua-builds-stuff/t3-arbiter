import {
  isProviderAvailable,
  type ProjectId,
  type RoutingAxes,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Stage2Classifier, Stage2Result } from "./claudeClassifier.ts";
import type { CooldownStoreImpl } from "./cooldown.ts";
import {
  applySelection,
  emptySignals,
  evaluateHeuristics,
  type RoutingAttachmentHint,
  stripDispatchPreamble,
} from "./heuristics.ts";
import {
  ARBITER_INSTANCE_ID,
  AUTO_ALIAS,
  type AxisSelection,
  type CandidateRef,
  type ClassificationSignals,
  type ClassifierStage,
  LLM_CLASSIFIER_DEFAULTS,
  type LlmClassifier,
  type LoadedRoutingConfig,
  type ProviderAvailabilityChecker,
  type ProviderCandidate,
  type RoutingAliasInfo,
  type RoutingConfig,
  type RoutingResolution,
  type RoutingSkippedCandidate,
} from "./schema.ts";
import type { CandidateUsageReader, CandidateUsageReading } from "./usageMonitor.ts";

export class UnknownRoutingAliasError extends Schema.TaggedError<UnknownRoutingAliasError>()(
  "UnknownRoutingAliasError",
  { alias: Schema.String, known: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Unknown Arbiter alias "${this.alias}". Known aliases: ${this.known.join(", ")}.`;
  }
}

export class NoRoutingCandidateError extends Schema.TaggedError<NoRoutingCandidateError>()(
  "NoRoutingCandidateError",
  {
    alias: Schema.String,
    rationale: Schema.String,
    skipped: Schema.Array(
      Schema.Struct({ provider: Schema.String, model: Schema.String, reason: Schema.String }),
    ),
  },
) {
  override get message(): string {
    return `Arbiter alias "${this.alias}" has no available provider: ${this.rationale}`;
  }
}

export type RoutingResolveError = UnknownRoutingAliasError | NoRoutingCandidateError;

export interface ResolveRouteInput {
  /** `modelSelection.model` of an `instanceId: "arbiter"` selection (`auto` when empty). */
  readonly requestedAlias: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<RoutingAttachmentHint> | undefined;
  readonly contextChars?: number | undefined;
  readonly projectHints?: { readonly repoWide?: boolean | undefined } | undefined;
  /** Defaults to the Effect clock. */
  readonly now?: number | undefined;
}

export interface ResolveRouteDeps {
  readonly loaded: Pick<LoadedRoutingConfig, "config" | "configEpoch">;
  readonly availability: ProviderAvailabilityChecker;
  readonly cooldowns?: CooldownStoreImpl | undefined;
  /** Optional live quota reader used when `behavior.balance_usage` is enabled. */
  readonly usageReader?: CandidateUsageReader | undefined;
  /** Stage 2 runs only when provided (and enabled in config). */
  readonly stage2?: Stage2Classifier | undefined;
}

/** `arbiter`, empty and `auto` all mean the auto target. */
const normalizeRoutingAlias = (alias: string) => {
  const normalized = alias.trim().toLowerCase();
  return normalized.length === 0 || normalized === ARBITER_INSTANCE_ID ? AUTO_ALIAS : normalized;
};

export function listRoutingAliases(config: RoutingConfig): RoutingAliasInfo[] {
  const names = Object.keys(config.targets).toSorted((left, right) =>
    left === AUTO_ALIAS ? -1 : right === AUTO_ALIAS ? 1 : left.localeCompare(right),
  );
  return names.map((name) => {
    const target = config.targets[name]!;
    return target.type === "pinned"
      ? {
          name,
          type: "pinned",
          description: target.description ?? null,
          force: null,
          provider: target.provider,
          model: target.model,
        }
      : {
          name,
          type: "auto",
          description: target.description ?? null,
          force: target.force ?? {},
          provider: null,
          model: null,
        };
  });
}

/** Expands a candidate reference (pinned alias names recurse into their fallbacks). */
function expandRef(
  config: RoutingConfig,
  ref: CandidateRef,
  source: ProviderCandidate["source"],
  fallbackSource: ProviderCandidate["source"],
): ProviderCandidate[] {
  const visit = (
    current: CandidateRef,
    currentSource: ProviderCandidate["source"],
    seen: ReadonlySet<string>,
  ): ProviderCandidate[] => {
    if (typeof current !== "string") {
      return [{ provider: current.provider, model: current.model, source: currentSource }];
    }
    const target = config.targets[current];
    if (target === undefined || target.type !== "pinned" || seen.has(current)) return [];
    const nextSeen = new Set(seen).add(current);
    return [
      { provider: target.provider, model: target.model, source: currentSource },
      ...(target.fallback ?? []).flatMap((fallback) => visit(fallback, fallbackSource, nextSeen)),
    ];
  };
  return visit(ref, source, new Set());
}

const dedupeCandidates = (candidates: readonly ProviderCandidate[]) => {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.provider}\u0000${candidate.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

function policyMatches(when: AxisSelection, signals: ClassificationSignals): boolean {
  return (
    (when.domain === undefined || when.domain === signals.domain) &&
    (when.difficulty === undefined || when.difficulty === signals.difficulty) &&
    (when.capabilities ?? []).every((capability) => signals.capabilities.includes(capability)) &&
    (when.tags ?? []).every((tag) => signals.tags.includes(tag))
  );
}

/** First matching policy (ordered, first-match-wins), or null. */
function matchPolicy(config: RoutingConfig, signals: ClassificationSignals) {
  const index = config.policies.findIndex((policy) => policyMatches(policy.when, signals));
  return index < 0 ? null : { index, policy: config.policies[index]! };
}

const policyCandidates = (config: RoutingConfig, policy: RoutingConfig["policies"][number]) => [
  ...expandRef(config, policy.target, "policy", "policy-fallback"),
  ...(policy.fallback ?? []).flatMap((ref) =>
    expandRef(config, ref, "policy-fallback", "policy-fallback"),
  ),
];

const globalCandidates = (config: RoutingConfig) =>
  (config.fallback_chain ?? []).flatMap((ref) =>
    expandRef(config, ref, "global-fallback", "global-fallback"),
  );

export const resolveCrossProviderFallback = Effect.fn("routing.resolveCrossProviderFallback")(
  function* ({
    config,
    requestedAlias,
    axes,
    excludedProviders,
    availability,
    now,
  }: {
    config: RoutingConfig;
    requestedAlias: string;
    axes: RoutingAxes;
    excludedProviders: ReadonlyArray<string>;
    availability: ProviderAvailabilityChecker;
    now?: number;
  }) {
    const alias = normalizeRoutingAlias(requestedAlias);
    const target = Object.hasOwn(config.targets, alias) ? config.targets[alias] : undefined;
    const signals = applySelection(
      applySelection(emptySignals(), axes),
      target?.type === "auto" ? target.force : undefined,
    );
    const matched = target?.type === "pinned" ? null : matchPolicy(config, signals);
    const preferred =
      target?.type === "pinned"
        ? expandRef(config, alias, "pinned", "pinned")
        : matched === null
          ? []
          : policyCandidates(config, matched.policy);
    const excluded = new Set(excludedProviders);
    const at = now ?? (yield* Clock.currentTimeMillis);
    const candidates = dedupeCandidates([
      ...preferred,
      ...globalCandidates(config),
      ...config.policies.flatMap((policy) => policyCandidates(config, policy)),
      ...Object.keys(config.targets).flatMap((name) => expandRef(config, name, "pinned", "pinned")),
    ]);
    const candidate = candidates.find(
      (candidate) => !excluded.has(candidate.provider) && availability(candidate, at) === null,
    );
    if (candidate === undefined) return null;
    const { provider, model } = candidate;
    const rationale = `Refusal fallback after ${excludedProviders.join(", ")}: ${formatRationale({
      alias,
      signals,
      skipped: [],
      resolved: candidate,
    })}`;
    return {
      decision: {
        requestedAlias: alias,
        resolvedProvider: provider,
        resolvedModel: model,
        rationale,
        classifierStage: "fallback" as const,
        billing: config.providers[provider]?.billing ?? "subscription",
      },
      provider,
      model,
      rationale,
    };
  },
);

interface UsageBalanceShift {
  readonly from: ProviderCandidate;
  readonly fromRemaining: number;
  readonly to: ProviderCandidate;
  readonly toRemaining: number;
  readonly deltaPercent: number;
}

const formatPercent = (value: number) =>
  Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;

function formatRationale(input: {
  readonly alias: string;
  readonly signals: Pick<ClassificationSignals, "domain" | "difficulty" | "capabilities" | "tags">;
  readonly skipped: readonly RoutingSkippedCandidate[];
  readonly balanceShift?: UsageBalanceShift | null | undefined;
  readonly resolved: { readonly provider: string; readonly model: string } | null;
}): string {
  let head: string;
  if (input.alias !== AUTO_ALIAS) {
    head = `alias=${input.alias}`;
  } else {
    const parts = [
      input.signals.domain === null ? null : `domain=${input.signals.domain}`,
      input.signals.difficulty === null ? null : `difficulty=${input.signals.difficulty}`,
      input.signals.capabilities.length === 0
        ? null
        : `capabilities=${input.signals.capabilities.toSorted().join(",")}`,
      input.signals.tags.length === 0 ? null : `tags=${input.signals.tags.toSorted().join(",")}`,
    ].filter((part) => part !== null);
    head = parts.length > 0 ? parts.join(" ") : "unclassified";
  }
  const reasons = [...new Set(input.skipped.map((skip) => `${skip.provider} ${skip.reason}`))];
  const fallback = reasons.length > 0 ? ` (fallback: ${reasons.join(", ")})` : "";
  const balance =
    input.balanceShift != null
      ? ` (usage-balance: ${input.balanceShift.from.provider}/${input.balanceShift.from.model} ${formatPercent(input.balanceShift.fromRemaining)} left -> ${input.balanceShift.to.provider}/${input.balanceShift.to.model} ${formatPercent(input.balanceShift.toRemaining)} left, +${formatPercent(Math.round((input.balanceShift.toRemaining - input.balanceShift.fromRemaining) * 10) / 10)} >= ${input.balanceShift.deltaPercent}% delta)`
      : "";
  const tail = input.resolved
    ? ` -> ${input.resolved.provider}/${input.resolved.model}`
    : " -> no available provider";
  return `${head}${fallback}${balance}${tail}`;
}

/** Availability from provider snapshots + project enablement (cooldowns are checked by the engine). */
export function makeProviderAvailabilityChecker(input: {
  readonly providers: readonly ServerProvider[];
  readonly settings?:
    | Pick<
        ServerSettings,
        "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
      >
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): ProviderAvailabilityChecker {
  return (candidate, now) => {
    const instanceId = candidate.provider as ProviderInstanceId;
    if (
      input.settings !== undefined &&
      !resolveProjectProviderInstanceEnabled(input.settings, input.projectId ?? null, instanceId)
    ) {
      return "disabled";
    }
    const snapshot = input.providers.find((provider) => provider.instanceId === instanceId);
    if (snapshot === undefined) return "unavailable";
    if (!snapshot.enabled) return "disabled";
    if (!snapshot.installed || !isProviderAvailable(snapshot)) return "unavailable";
    if (snapshot.auth.status === "unauthenticated") return "unauthenticated";
    const hidden = input.settings?.providerModelPreferences?.[instanceId]?.hiddenModels;
    if (hidden !== undefined && hidden.includes(candidate.model)) {
      const isCustom = snapshot.models.some(
        (model) => model.slug === candidate.model && model.isCustom,
      );
      if (!isCustom) return "disabled";
    }
    if (exhaustedUsageWindow(snapshot, now, candidate.model)) return "quota-exhausted";
    return null;
  };
}

interface Classification {
  readonly signals: ClassificationSignals;
  readonly stage: ClassifierStage;
  readonly stage2: Stage2Result | null;
}

const classify = Effect.fn("routing.classify")(function* (
  config: RoutingConfig,
  force: AxisSelection | undefined,
  input: ResolveRouteInput,
  stage2: Stage2Classifier | undefined,
) {
  const stripped = stripDispatchPreamble(input.prompt);
  const forced = applySelection(emptySignals(), force);
  const stage1 = evaluateHeuristics(
    config,
    {
      prompt: stripped.prompt,
      taskType: stripped.taskType,
      attachments: input.attachments,
      contextChars: input.contextChars,
      projectHints: input.projectHints,
    },
    forced,
  );

  const llm = config.classifiers.find(
    (classifier): classifier is LlmClassifier => classifier.type === "llm",
  );
  const enabled = llm !== undefined && (llm.enabled ?? LLM_CLASSIFIER_DEFAULTS.enabled);
  const onlyIfUnset = llm?.only_if_unset ?? LLM_CLASSIFIER_DEFAULTS.only_if_unset;
  const unset = stage1.signals.domain === null || stage1.signals.difficulty === null;
  if (llm === undefined || !enabled || stage2 === undefined || stage1.decisive) {
    return { signals: stage1.signals, stage: "heuristic", stage2: null } satisfies Classification;
  }
  if (onlyIfUnset && !unset) {
    return { signals: stage1.signals, stage: "heuristic", stage2: null } satisfies Classification;
  }

  const result = yield* stage2({
    prompt: stripped.prompt,
    domains: config.axes.domain,
    difficulties: config.axes.difficulty,
    model: llm.model ?? LLM_CLASSIFIER_DEFAULTS.model,
    timeoutMs: llm.timeout_ms ?? LLM_CLASSIFIER_DEFAULTS.timeout_ms,
    maxInputChars: llm.max_input_chars ?? LLM_CLASSIFIER_DEFAULTS.max_input_chars,
  });
  if (!result.ok) {
    yield* Effect.logWarning("Arbiter Stage 2 classifier failed; using Stage 1 signals", {
      model: result.model,
      latencyMs: result.latencyMs,
      error: result.error,
    });
    return { signals: stage1.signals, stage: "fallback", stage2: result } satisfies Classification;
  }

  // Forced axes always win; only_if_unset also keeps Stage 1 values.
  const keep = (axis: "domain" | "difficulty") =>
    force?.[axis] !== undefined || (onlyIfUnset && stage1.signals[axis] !== null);
  const domain = keep("domain") ? stage1.signals.domain : (result.domain ?? stage1.signals.domain);
  const difficulty = keep("difficulty")
    ? stage1.signals.difficulty
    : (result.difficulty ?? stage1.signals.difficulty);
  return {
    signals: {
      ...stage1.signals,
      domain,
      difficulty,
      confidence: {
        domain: domain === stage1.signals.domain ? stage1.signals.confidence.domain : 1,
        difficulty:
          difficulty === stage1.signals.difficulty ? stage1.signals.confidence.difficulty : 1,
      },
    },
    stage: "llm",
    stage2: result,
  } satisfies Classification;
});

/**
 * Resolves an Arbiter alias to one concrete, currently usable `(provider, model)`:
 * alias -> force axes -> Stage 1 -> optional Stage 2 -> first matching policy ->
 * `[primary, ...policy fallbacks, ...global fallbacks]` filtered by availability and cooldowns.
 */
export const resolveRoute = Effect.fn("routing.resolveRoute")(function* (
  input: ResolveRouteInput,
  deps: ResolveRouteDeps,
) {
  const { config, configEpoch } = deps.loaded;
  const alias = normalizeRoutingAlias(input.requestedAlias);
  const target = Object.hasOwn(config.targets, alias) ? config.targets[alias] : undefined;
  if (target === undefined) {
    return yield* new UnknownRoutingAliasError({
      alias: input.requestedAlias,
      known: listRoutingAliases(config).map((info) => info.name),
    });
  }
  const now = input.now ?? (yield* Clock.currentTimeMillis);
  const globalFallbacks = globalCandidates(config);

  let classification: Classification;
  let policyIndex: number | null = null;
  let chain: ProviderCandidate[];
  if (target.type === "pinned") {
    classification = { signals: emptySignals(), stage: "pinned", stage2: null };
    chain = [...expandRef(config, alias, "pinned", "pinned"), ...globalFallbacks];
  } else {
    classification = yield* classify(config, target.force, input, deps.stage2);
    const matched = matchPolicy(config, classification.signals);
    policyIndex = matched?.index ?? null;
    chain = matched
      ? [...policyCandidates(config, matched.policy), ...globalFallbacks]
      : globalFallbacks;
  }

  const deduped = dedupeCandidates(chain);
  const checkCandidate = (candidate: ProviderCandidate) =>
    deps.availability(candidate, now) ??
    (deps.cooldowns?.isCoolingDown(candidate.provider, now, candidate.model)
      ? ("rate-limited" as const)
      : null);

  const skipped: RoutingSkippedCandidate[] = [];
  let primaryIndex = -1;
  let resolved: ProviderCandidate | null = null;
  for (let index = 0; index < deduped.length; index += 1) {
    const candidate = deduped[index]!;
    const reason = checkCandidate(candidate);
    if (reason === null) {
      resolved = candidate;
      primaryIndex = index;
      break;
    }
    skipped.push({ provider: candidate.provider, model: candidate.model, reason });
  }

  let balanceShift: UsageBalanceShift | null = null;
  if (
    resolved !== null &&
    target.type === "auto" &&
    config.behavior.balance_usage &&
    deps.usageReader !== undefined
  ) {
    const primary = resolved;
    const primaryUsage = deps.usageReader(primary, now);
    if (primaryUsage !== null && !primaryUsage.stale) {
      const sameTier = (candidate: ProviderCandidate) =>
        primary.source === "global-fallback"
          ? candidate.source === "global-fallback"
          : candidate.source === "policy" || candidate.source === "policy-fallback";
      const deltaPercent = config.behavior.balance_usage_delta_percent;
      let bestCandidate: ProviderCandidate | null = null;
      let bestUsage: CandidateUsageReading | null = null;

      for (let index = primaryIndex + 1; index < deduped.length; index += 1) {
        const candidate = deduped[index]!;
        if (!sameTier(candidate)) continue;
        if (checkCandidate(candidate) !== null) continue;
        const usage = deps.usageReader(candidate, now);
        if (usage === null || usage.stale) continue;
        if (bestUsage === null || usage.remainingPercent > bestUsage.remainingPercent) {
          bestCandidate = candidate;
          bestUsage = usage;
        }
      }

      if (
        bestCandidate !== null &&
        bestUsage !== null &&
        bestUsage.remainingPercent - primaryUsage.remainingPercent >= deltaPercent
      ) {
        resolved = bestCandidate;
        balanceShift = {
          from: primary,
          fromRemaining: primaryUsage.remainingPercent,
          to: bestCandidate,
          toRemaining: bestUsage.remainingPercent,
          deltaPercent,
        };
      }
    }
  }

  const rationale = formatRationale({
    alias,
    signals: classification.signals,
    skipped,
    balanceShift,
    resolved,
  });
  if (resolved === null) {
    return yield* new NoRoutingCandidateError({ alias, rationale, skipped });
  }

  const stage2 = classification.stage2;
  const resolution: RoutingResolution = {
    requestedAlias: alias,
    resolvedProvider: resolved.provider,
    resolvedModel: resolved.model,
    rationale,
    axes: {
      domain: classification.signals.domain,
      difficulty: classification.signals.difficulty,
      capabilities: classification.signals.capabilities.toSorted(),
      tags: classification.signals.tags.toSorted(),
    },
    classifierStage: classification.stage,
    classifierModel: stage2?.model ?? null,
    classifierLatencyMs: stage2?.latencyMs ?? null,
    classifierError: stage2 !== null && !stage2.ok ? stage2.error : null,
    billing: config.providers[resolved.provider]?.billing ?? "subscription",
    configEpoch,
    policyIndex,
    skipped,
    taskType: classification.signals.taskType,
  };
  return resolution;
});
