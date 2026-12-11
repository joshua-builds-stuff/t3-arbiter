import * as Schema from "effect/Schema";

import { NonNegativeInt, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Time windows the routing overview can aggregate over. */
export const RoutingWindow = Schema.Literals(["24h", "72h", "7d"]);
export type RoutingWindow = typeof RoutingWindow.Type;

/** Classifier axes an alias may force, or that Arbiter inferred for a thread. */
export const RoutingAxes = Schema.Struct({
  domain: Schema.optionalKey(Schema.String),
  difficulty: Schema.optionalKey(Schema.String),
  capabilities: Schema.optionalKey(Schema.Array(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RoutingAxes = typeof RoutingAxes.Type;

export const RoutingAliasType = Schema.Literals(["auto", "pinned"]);
export type RoutingAliasType = typeof RoutingAliasType.Type;

export const RoutingAliasSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  type: RoutingAliasType,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  force: Schema.optionalKey(RoutingAxes),
  targetProvider: Schema.optionalKey(Schema.String),
  targetModel: Schema.optionalKey(Schema.String),
});
export type RoutingAliasSummary = typeof RoutingAliasSummary.Type;

export const RoutingAliasesResponse = Schema.Struct({
  enabled: Schema.Boolean,
  configEpoch: Schema.String,
  aliases: Schema.Array(RoutingAliasSummary),
});
export type RoutingAliasesResponse = typeof RoutingAliasesResponse.Type;

export const ThreadRoutingCurrent = Schema.Struct({
  threadId: ThreadId,
  lastAlias: Schema.String,
  resolvedProvider: Schema.String,
  resolvedModel: Schema.String,
  rationale: Schema.String,
  axes: Schema.optionalKey(RoutingAxes),
  updatedAt: Schema.Number,
});
export type ThreadRoutingCurrent = typeof ThreadRoutingCurrent.Type;

export const ThreadRoutingEventSummary = Schema.Struct({
  runId: RunId,
  requestedAlias: Schema.String,
  resolvedProvider: Schema.String,
  resolvedModel: Schema.String,
  rationale: Schema.String,
  classifierStage: Schema.String,
  status: Schema.String,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  virtualCostUsd: Schema.Number,
  actualCostUsd: Schema.Number,
  ts: Schema.Number,
  completedAt: Schema.NullOr(Schema.Number),
});
export type ThreadRoutingEventSummary = typeof ThreadRoutingEventSummary.Type;

export const ThreadRoutingResponse = Schema.Struct({
  threadId: ThreadId,
  current: Schema.NullOr(ThreadRoutingCurrent),
  recentEvents: Schema.Array(ThreadRoutingEventSummary),
});
export type ThreadRoutingResponse = typeof ThreadRoutingResponse.Type;

export const RoutingRecentThreadLink = Schema.Struct({
  threadId: ThreadId,
  ts: Schema.Number,
  rationale: Schema.String,
  status: Schema.String,
});
export type RoutingRecentThreadLink = typeof RoutingRecentThreadLink.Type;

export const RoutingFlowEdge = Schema.Struct({
  requestedAlias: Schema.String,
  resolvedProvider: Schema.String,
  resolvedModel: Schema.String,
  /** True for the folded "other" bucket that carries the tail beyond the top routes. */
  isRemainder: Schema.Boolean,
  requests: NonNegativeInt,
  sessions: NonNegativeInt,
  tokens: NonNegativeInt,
  actualCostUsd: Schema.Number,
  virtualCostUsd: Schema.Number,
  cacheHitRate: Schema.NullOr(Schema.Number),
  errorRate: Schema.Number,
  recentThreads: Schema.Array(RoutingRecentThreadLink),
});
export type RoutingFlowEdge = typeof RoutingFlowEdge.Type;

export const RoutingUsageCoverage = Schema.Struct({
  reportedRequests: NonNegativeInt,
  totalRequests: NonNegativeInt,
});
export type RoutingUsageCoverage = typeof RoutingUsageCoverage.Type;

export const RoutingOverviewKpis = Schema.Struct({
  requests: NonNegativeInt,
  sessions: NonNegativeInt,
  tokens: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  actualCostUsd: Schema.Number,
  virtualCostUsd: Schema.Number,
  cacheHitRate: Schema.NullOr(Schema.Number),
  usageCoverage: RoutingUsageCoverage,
  errorRate: Schema.Number,
});
export type RoutingOverviewKpis = typeof RoutingOverviewKpis.Type;

export const RoutingOverviewResponse = Schema.Struct({
  window: RoutingWindow,
  generatedAt: Schema.Number,
  configEpoch: Schema.String,
  kpis: RoutingOverviewKpis,
  edges: Schema.Array(RoutingFlowEdge),
});
export type RoutingOverviewResponse = typeof RoutingOverviewResponse.Type;

export const RoutingDefaultEffort = Schema.Literals([
  "default",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type RoutingDefaultEffort = typeof RoutingDefaultEffort.Type;

export const RoutingBehaviorConfig = Schema.Struct({
  fallbackOnRefusal: Schema.Boolean,
  maxRefusalFallbacks: NonNegativeInt,
  alwaysMaximizeAgents: Schema.Boolean,
  defaultEffort: RoutingDefaultEffort,
  balanceUsage: Schema.Boolean,
  balanceUsageDeltaPercent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
});
export type RoutingBehaviorConfig = typeof RoutingBehaviorConfig.Type;

export const RoutingConfigResponse = Schema.Struct({
  filePath: Schema.String,
  configEpoch: Schema.String,
  loadedAt: Schema.Number,
  rawYaml: Schema.String,
  behavior: RoutingBehaviorConfig,
  lastError: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Schema.Number),
});
export type RoutingConfigResponse = typeof RoutingConfigResponse.Type;

export const RoutingBehaviorUpdateRequest = Schema.Struct({
  fallbackOnRefusal: Schema.optionalKey(Schema.Boolean),
  maxRefusalFallbacks: Schema.optionalKey(NonNegativeInt),
  alwaysMaximizeAgents: Schema.optionalKey(Schema.Boolean),
  defaultEffort: Schema.optionalKey(RoutingDefaultEffort),
  balanceUsage: Schema.optionalKey(Schema.Boolean),
  balanceUsageDeltaPercent: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  ),
});
export type RoutingBehaviorUpdateRequest = typeof RoutingBehaviorUpdateRequest.Type;

export const RoutingBehaviorUpdateResponse = Schema.Struct({
  ok: Schema.Boolean,
  configEpoch: Schema.String,
  behavior: RoutingBehaviorConfig,
  rawYaml: Schema.String,
  error: Schema.NullOr(Schema.String),
});
export type RoutingBehaviorUpdateResponse = typeof RoutingBehaviorUpdateResponse.Type;

export const RoutingAutoconfigureRequest = Schema.Struct({
  prompt: Schema.optionalKey(Schema.String),
});
export type RoutingAutoconfigureRequest = typeof RoutingAutoconfigureRequest.Type;

export const RoutingAutoconfigureResponse = Schema.Struct({
  ok: Schema.Boolean,
  configEpoch: Schema.String,
  rawYaml: Schema.String,
  matchedModelsCount: NonNegativeInt,
  providersUsed: Schema.Array(Schema.String),
  summary: Schema.String,
  error: Schema.NullOr(Schema.String),
});
export type RoutingAutoconfigureResponse = typeof RoutingAutoconfigureResponse.Type;

export const RoutingReloadResponse = Schema.Struct({
  ok: Schema.Boolean,
  configEpoch: Schema.String,
  reloadedAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
export type RoutingReloadResponse = typeof RoutingReloadResponse.Type;

export const RoutingOverviewQuery = Schema.Struct({
  window: Schema.optionalKey(RoutingWindow),
});
export type RoutingOverviewQuery = typeof RoutingOverviewQuery.Type;

export const RoutingThreadParams = Schema.Struct({
  threadId: ThreadId,
});
export type RoutingThreadParams = typeof RoutingThreadParams.Type;

export const RoutingUsageWindowSummary = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  label: Schema.String,
  usedPercent: Schema.Number,
  remainingPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.String),
});
export type RoutingUsageWindowSummary = typeof RoutingUsageWindowSummary.Type;

export const RoutingProviderUsageStatus = Schema.Literals([
  "ok",
  "exhausted",
  "cooling_down",
  "unavailable",
  "unmeasured",
]);
export type RoutingProviderUsageStatus = typeof RoutingProviderUsageStatus.Type;

export const RoutingProviderModelUsage = Schema.Struct({
  model: Schema.String,
  remainingPercent: Schema.NullOr(Schema.Number),
  usedPercent: Schema.NullOr(Schema.Number),
  bindingWindowLabel: Schema.NullOr(Schema.String),
  resetsAt: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
});
export type RoutingProviderModelUsage = typeof RoutingProviderModelUsage.Type;

export const RoutingProviderUsageSummary = Schema.Struct({
  provider: Schema.String,
  driver: Schema.String,
  displayName: Schema.String,
  billing: Schema.Literals(["subscription", "metered"]),
  available: Schema.Boolean,
  status: RoutingProviderUsageStatus,
  remainingPercent: Schema.NullOr(Schema.Number),
  usedPercent: Schema.NullOr(Schema.Number),
  bindingWindowLabel: Schema.NullOr(Schema.String),
  bindingWindowResetsAt: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
  cooldownUntil: Schema.NullOr(Schema.Number),
  windows: Schema.Array(RoutingUsageWindowSummary),
  models: Schema.Array(RoutingProviderModelUsage),
});
export type RoutingProviderUsageSummary = typeof RoutingProviderUsageSummary.Type;

export const RoutingUsageResponse = Schema.Struct({
  checkedAt: Schema.Number,
  monitorActive: Schema.Boolean,
  pollIntervalMs: NonNegativeInt,
  balanceUsage: Schema.Boolean,
  balanceUsageDeltaPercent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  providers: Schema.Array(RoutingProviderUsageSummary),
});
export type RoutingUsageResponse = typeof RoutingUsageResponse.Type;
