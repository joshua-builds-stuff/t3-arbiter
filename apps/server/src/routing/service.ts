import {
  ClaudeSettings,
  ProviderInstanceId,
  RoutingAxes,
  RunId,
  ThreadId,
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  type RoutingAliasesResponse,
  type RoutingAutoconfigureRequest,
  type RoutingAutoconfigureResponse,
  type RoutingBehaviorUpdateRequest,
  type RoutingBehaviorUpdateResponse,
  type RoutingConfigResponse,
  type RoutingOverviewResponse,
  type RoutingReloadResponse,
  type RoutingUsageResponse,
  type RoutingWindow,
  type ThreadRoutingResponse,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { stringify } from "yaml";

import { ServerConfig } from "../config.ts";
import type { EventSinkV2Shape } from "../orchestration-v2/EventSink.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { fetchArtificialAnalysisLeaderboard, generateRoutingConfig } from "./autoconfig.ts";
import { makeClaudeClassifier, type Stage2Classifier } from "./claudeClassifier.ts";
import { parseRoutingConfigYaml, redactRoutingYaml, updateRoutingBehaviorYaml } from "./config.ts";
import { CooldownStore } from "./cooldown.ts";
import { applyDefaultEffortOption, applyRoutingPromptDirectives } from "./directives.ts";
import {
  listRoutingAliases,
  makeProviderAvailabilityChecker,
  resolveCrossProviderFallback,
  resolveRoute,
} from "./engine.ts";
import type { RoutingAttachmentHint } from "./heuristics.ts";
import { RoutingConfigError, toRoutingBehaviorConfig } from "./schema.ts";
import { RoutingStore, type RoutingDecision } from "./store.ts";
import {
  buildRoutingUsageSummary,
  makeCandidateUsageReader,
  ROUTING_USAGE_POLL_INTERVAL_MS,
  ROUTING_USAGE_POST_TURN_DEBOUNCE_MS,
} from "./usageMonitor.ts";
import { RoutingConfigStore } from "./watcher.ts";

interface CommandRoutingInput {
  readonly alias: string;
  readonly prompt?: string | undefined;
  readonly title?: string | undefined;
  readonly projectId: ProjectId;
  readonly projectWorkspaceRoot?: string | undefined;
  readonly attachments?: ReadonlyArray<RoutingAttachmentHint> | undefined;
}

interface FallbackRoutingInput {
  readonly requestedAlias: string;
  readonly axes: RoutingAxes;
  readonly excludedProviders: ReadonlyArray<string>;
  readonly fallbackFrom: string;
  readonly projectId: ProjectId;
}

const windowHours = { "24h": 24, "72h": 72, "7d": 168 } satisfies Record<RoutingWindow, number>;

const routingAxesJson = Schema.fromJsonString(RoutingAxes);
const encodeProviderIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeRoutingAxes = Schema.encodeEffect(routingAxesJson);
export const decodeRoutingAxes = Schema.decodeEffect(routingAxesJson);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

export const selectionFromDecision = (decision: RoutingDecision) => ({
  modelSelection: {
    instanceId: ProviderInstanceId.make(decision.resolvedProvider),
    model: decision.resolvedModel,
  },
  decision,
});

const make = Effect.fn("RoutingService.make")(function* (
  classifier?: Stage2Classifier,
  leaderboardFetcher?: typeof fetch,
) {
  const config = yield* RoutingConfigStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configWriteLock = yield* Semaphore.make(1);
  const store = yield* RoutingStore;
  const cooldowns = yield* CooldownStore;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const { stateDir } = yield* ServerConfig;
  const scope = yield* Effect.scope;
  const classifierContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof makeClaudeClassifier>>>();
  const cursor = yield* SubscriptionRef.make(0);
  const lastUsagePollAtRef = yield* Ref.make(0);

  const pollProviderUsage = Effect.fn("RoutingService.pollProviderUsage")(function* (options?: {
    readonly fresh?: boolean;
  }) {
    yield* providers.refreshUsageLimits(undefined, options).pipe(Effect.ignore());
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.set(lastUsagePollAtRef, now);
  });

  // Periodic background usage monitor: warms ProviderRegistry quota windows once shortly after
  // boot and polls every 2 minutes whenever usage-balanced routing is enabled, without blocking
  // route resolution on network probes.
  yield* Effect.sleep(Duration.seconds(5)).pipe(
    Effect.andThen(pollProviderUsage()),
    Effect.andThen(
      Effect.gen(function* () {
        const { config: active } = yield* config.current;
        if (active.behavior.balance_usage) {
          yield* pollProviderUsage();
        }
      }).pipe(Effect.repeat(Schedule.spaced(Duration.millis(ROUTING_USAGE_POLL_INTERVAL_MS)))),
    ),
    Effect.ignore(),
    Effect.forkIn(scope),
  );

  const notifyTurnCompleted = Effect.fn("RoutingService.notifyTurnCompleted")(function* () {
    const { config: active } = yield* config.current;
    if (!active.behavior.balance_usage) return;
    const now = yield* Clock.currentTimeMillis;
    const shouldRefresh = yield* Ref.modify(lastUsagePollAtRef, (last) =>
      now - last >= ROUTING_USAGE_POST_TURN_DEBOUNCE_MS ? [true, now] : [false, last],
    );
    if (!shouldRefresh) return;
    yield* providers
      .refreshUsageLimits(undefined, { fresh: false })
      .pipe(Effect.ignore(), Effect.forkIn(scope));
  });

  const decide = Effect.fn("RoutingService.decide")(function* (
    commandId: string,
    input: CommandRoutingInput,
  ) {
    const stored = yield* store.getDecision(commandId);
    if (stored !== null) return selectionFromDecision(stored);

    const loaded = yield* config.current;
    const liveProviders = yield* providers.getProviders;
    const liveSettings = yield* settings.getSettings;
    const now = yield* Clock.currentTimeMillis;
    const claude = liveProviders.find(
      (provider) =>
        provider.driver === "claudeAgent" &&
        provider.enabled &&
        provider.installed &&
        isProviderAvailable(provider) &&
        provider.auth.status !== "unauthenticated",
    );
    const instance =
      claude === undefined ? undefined : liveSettings.providerInstances[claude.instanceId];
    const stage2: Stage2Classifier | undefined =
      classifier ??
      (claude === undefined
        ? undefined
        : (request) =>
            Effect.gen(function* () {
              const claudeSettings = decodeClaudeSettings(instance?.config ?? {});
              if (claudeSettings._tag === "None") {
                return {
                  ok: false as const,
                  model: request.model,
                  error: "Invalid Claude classifier settings.",
                  latencyMs: 0,
                };
              }
              const classify = yield* makeClaudeClassifier({
                instanceId: claude.instanceId,
                claudeSettings: claudeSettings.value,
                instanceEnvironment: instance?.environment,
                stateDir,
              });
              return yield* classify(request);
            }).pipe(Effect.provide(classifierContext)));
    const resolution = yield* resolveRoute(
      {
        requestedAlias: input.alias,
        prompt: input.prompt?.trim() ? input.prompt : (input.title ?? ""),
        attachments: input.attachments,
        now,
      },
      {
        loaded,
        availability: makeProviderAvailabilityChecker({
          providers: liveProviders,
          settings: liveSettings,
          projectId: input.projectId,
        }),
        cooldowns,
        usageReader: makeCandidateUsageReader(liveProviders),
        stage2,
      },
    );
    if (resolution.classifierError !== null) {
      yield* Effect.logWarning("Arbiter classifier failed; using heuristic signals", {
        commandId,
        projectWorkspaceRoot: input.projectWorkspaceRoot,
        model: resolution.classifierModel,
        error: resolution.classifierError,
      });
    }

    const { domain, difficulty, capabilities, tags } = resolution.axes;
    const axesJson = yield* encodeRoutingAxes({
      ...(domain === null ? {} : { domain }),
      ...(difficulty === null ? {} : { difficulty }),
      capabilities,
      tags,
    });
    const decision = yield* store.getOrInsertDecision({
      commandId,
      requestedAlias: resolution.requestedAlias,
      resolvedProvider: resolution.resolvedProvider,
      resolvedModel: resolution.resolvedModel,
      rationale: resolution.rationale,
      axesJson,
      classifierStage: resolution.classifierStage,
      classifierModel: resolution.classifierModel,
      classifierLatencyMs: resolution.classifierLatencyMs,
      billing: resolution.billing,
      configEpoch: resolution.configEpoch,
      ts: now,
    });
    return selectionFromDecision(decision);
  });

  const decideFallback = Effect.fn("RoutingService.decideFallback")(function* (
    commandId: string,
    input: FallbackRoutingInput,
  ) {
    const selectFallback = (decision: RoutingDecision) =>
      decision.fallbackFrom === input.fallbackFrom &&
      !input.excludedProviders.includes(decision.resolvedProvider)
        ? selectionFromDecision(decision)
        : null;

    const stored = yield* store.getDecision(commandId);
    if (stored !== null) return selectFallback(stored);

    const { config: active, configEpoch } = yield* config.current;
    const now = yield* Clock.currentTimeMillis;
    const checkAvailability = makeProviderAvailabilityChecker({
      providers: yield* providers.getProviders,
      settings: yield* settings.getSettings,
      projectId: input.projectId,
    });
    const fallback = yield* resolveCrossProviderFallback({
      ...input,
      config: active,
      now,
      availability: (candidate, at) =>
        checkAvailability(candidate, at) ??
        (cooldowns.isCoolingDown(candidate.provider, at, candidate.model) ? "rate-limited" : null),
    });
    if (fallback === null) return null;
    const decision = yield* store.getOrInsertDecision({
      ...fallback.decision,
      commandId,
      axesJson: yield* encodeRoutingAxes(input.axes),
      classifierModel: null,
      classifierLatencyMs: null,
      configEpoch,
      ts: now,
      excludedProvidersJson: yield* encodeProviderIds(input.excludedProviders),
      fallbackFrom: input.fallbackFrom,
    });
    return selectFallback(decision);
  });

  function singleFlight<A, E, Input>(
    resolve: (commandId: string, input: Input) => Effect.Effect<A, E>,
  ) {
    const inFlight = new Map<string, Deferred.Deferred<A, E>>();
    return (commandId: string, input: Input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = inFlight.get(commandId);
          if (existing !== undefined) return yield* restore(Deferred.await(existing));

          const pending = Deferred.makeUnsafe<A, E>();
          inFlight.set(commandId, pending);
          // A caller can disconnect while the service-scoped worker persists the decision.
          yield* restore(resolve(commandId, input)).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => inFlight.delete(commandId)).pipe(
                Effect.andThen(Deferred.done(pending, exit)),
              ),
            ),
            Effect.forkIn(scope),
          );
          return yield* restore(Deferred.await(pending));
        }),
      );
  }

  const resolveForCommand = singleFlight(decide);
  const resolveCrossProviderFallbackForCommand = singleFlight(decideFallback);

  const applyPromptDirectives = (text: string) =>
    Effect.map(config.current, ({ config }) => applyRoutingPromptDirectives(text, config));

  const hasDefaultEffortOverride = () =>
    Effect.map(
      config.current,
      ({ config: active }) => active.behavior.default_effort !== "default",
    );

  const applyDefaultEffort = Effect.fn("RoutingService.applyDefaultEffort")(function* (
    selection: ModelSelection,
  ) {
    const { config: active } = yield* config.current;
    if (active.behavior.default_effort === "default") return selection;
    const liveProviders = yield* providers.getProviders;
    return applyDefaultEffortOption(selection, liveProviders, active.behavior.default_effort);
  });

  const listAliases = Effect.fn("RoutingService.listAliases")(
    function* (): Effect.fn.Return<RoutingAliasesResponse> {
      const { config: active, configEpoch } = yield* config.current;
      return {
        enabled: true,
        configEpoch,
        aliases: listRoutingAliases(active).map((alias) => ({
          name: alias.name,
          type: alias.type,
          label: alias.name === "auto" ? "Arbiter (Auto)" : alias.name,
          ...(alias.description === null ? {} : { description: alias.description }),
          ...(alias.force === null ? {} : { force: alias.force }),
          ...(alias.provider === null ? {} : { targetProvider: alias.provider }),
          ...(alias.model === null ? {} : { targetModel: alias.model }),
        })),
      };
    },
  );

  const getOverview = Effect.fn("RoutingService.getOverview")(function* (window: RoutingWindow) {
    const generatedAt = yield* Clock.currentTimeMillis;
    const { configEpoch } = yield* config.current;
    const overview = yield* store.getOverview(windowHours[window] * 3_600_000, generatedAt);
    return { window, generatedAt, configEpoch, ...overview } satisfies RoutingOverviewResponse;
  });

  const getConfigSnapshot = Effect.fn("RoutingService.getConfigSnapshot")(function* () {
    const { current, filePath, lastError, lastErrorAt } = yield* config.state;
    return {
      filePath,
      configEpoch: current.configEpoch,
      loadedAt: current.loadedAt,
      behavior: toRoutingBehaviorConfig(current.config),
      rawYaml: redactRoutingYaml(current.rawYaml),
      lastError: lastError === null ? null : redactRoutingYaml(lastError),
      lastErrorAt,
    } satisfies RoutingConfigResponse;
  });

  const reloadConfig = Effect.fn("RoutingService.reloadConfig")(function* () {
    const result = yield* config.reload;
    const { configEpoch } = yield* config.current;
    return {
      ok: result.ok,
      configEpoch: result.ok ? result.configEpoch : configEpoch,
      reloadedAt: yield* Clock.currentTimeMillis,
      error: result.ok ? null : redactRoutingYaml(result.error),
    } satisfies RoutingReloadResponse;
  });

  const configError = (cause: unknown) =>
    redactRoutingYaml(cause instanceof Error ? cause.message : String(cause));
  const writeYaml = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const readYaml = fileSystem.readFileString(config.filePath);
  const saveYaml = Effect.fn("RoutingService.saveYaml")(function* (
    contents: string,
    backup?: string,
  ) {
    yield* Effect.fromResult(parseRoutingConfigYaml(contents));
    if (backup !== undefined) yield* writeYaml(`${config.filePath}.bak`, backup);
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* writeYaml(config.filePath, contents);
        const result = yield* config.reload;
        if (!result.ok) return yield* new RoutingConfigError({ issues: [result.error] });
      }),
    );
  });

  const updateBehavior = Effect.fn("RoutingService.updateBehavior")(function* (
    patch: RoutingBehaviorUpdateRequest,
  ): Effect.fn.Return<RoutingBehaviorUpdateResponse> {
    return yield* configWriteLock.withPermits(1)(
      Effect.gen(function* () {
        const updated = yield* Effect.gen(function* () {
          const rawYaml = yield* readYaml;
          yield* Effect.fromResult(parseRoutingConfigYaml(rawYaml));
          const contents = yield* Effect.try({
            try: () => updateRoutingBehaviorYaml(rawYaml, patch),
            catch: configError,
          });
          yield* saveYaml(contents);
        }).pipe(Effect.result);
        const snapshot = yield* getConfigSnapshot();
        if (updated._tag === "Success" && patch.balanceUsage === true) {
          yield* pollProviderUsage().pipe(Effect.forkIn(scope));
        }
        return {
          ok: updated._tag === "Success",
          configEpoch: snapshot.configEpoch,
          rawYaml: snapshot.rawYaml,
          behavior: snapshot.behavior,
          error: updated._tag === "Failure" ? configError(updated.failure) : null,
        };
      }),
    );
  });

  const autoconfigureConfig = Effect.fn("RoutingService.autoconfigureConfig")(function* ({
    prompt,
  }: RoutingAutoconfigureRequest): Effect.fn.Return<RoutingAutoconfigureResponse> {
    const leaderboard = yield* Effect.tryPromise({
      try: () => fetchArtificialAnalysisLeaderboard(leaderboardFetcher),
      catch: configError,
    }).pipe(Effect.result);
    const failure = (error: string) =>
      Effect.map(getConfigSnapshot(), ({ configEpoch, rawYaml }): RoutingAutoconfigureResponse => ({
        ok: false,
        configEpoch,
        rawYaml,
        matchedModelsCount: 0,
        providersUsed: [],
        summary: "Routing configuration was not changed.",
        error,
      }));
    if (leaderboard._tag === "Failure") return yield* failure(leaderboard.failure);
    return yield* configWriteLock.withPermits(1)(
      Effect.gen(function* () {
        const configured = yield* Effect.gen(function* () {
          const rawYaml = yield* readYaml;
          const active = yield* Effect.fromResult(parseRoutingConfigYaml(rawYaml));
          const snapshots = yield* providers.getProviders;
          const liveSettings = yield* settings.getSettings;
          const configured = yield* Effect.try({
            try: () => {
              const generated = generateRoutingConfig(
                active,
                snapshots,
                leaderboard.success,
                prompt,
                liveSettings.providerModelPreferences,
              );
              return { ...generated, contents: stringify(generated.config) };
            },
            catch: configError,
          });
          yield* saveYaml(configured.contents, rawYaml);
          return configured;
        }).pipe(Effect.result);
        if (configured._tag === "Failure") return yield* failure(configError(configured.failure));
        const { matchedModelsCount, providersUsed } = configured.success;
        const { configEpoch, rawYaml } = yield* getConfigSnapshot();
        return {
          ok: true,
          configEpoch,
          rawYaml,
          matchedModelsCount,
          providersUsed,
          summary: `Configured routes using ${matchedModelsCount} matched models across ${providersUsed.length} providers.`,
          error: null,
        };
      }),
    );
  });

  const awaitCursor = (targetSequence: number) =>
    SubscriptionRef.changes(cursor).pipe(
      Stream.filter((sequence) => sequence >= targetSequence),
      Stream.runHead,
      Effect.asVoid,
    );
  const notifyCursor = (sequence: number) =>
    SubscriptionRef.update(cursor, (previous) => Math.max(previous, sequence));

  const getThreadRouting = Effect.fn("RoutingService.getThreadRouting")(function* (
    threadId: ThreadId,
    eventSink: Pick<EventSinkV2Shape, "latestSequence">,
  ) {
    const targetSeq = yield* eventSink.latestSequence();
    yield* awaitCursor(targetSeq).pipe(Effect.timeoutOption("250 millis"));
    const { current, recentEvents } = yield* store.getThreadRoutingDetail(threadId);
    const axes = current?.axesJson == null ? undefined : yield* decodeRoutingAxes(current.axesJson);
    return {
      threadId,
      current:
        current === null
          ? null
          : {
              threadId,
              lastAlias: current.lastAlias,
              resolvedProvider: current.resolvedProvider,
              resolvedModel: current.resolvedModel,
              rationale: current.rationale,
              ...(axes === undefined ? {} : { axes }),
              updatedAt: current.updatedAt,
            },
      recentEvents: recentEvents.map((event) => ({
        runId: RunId.make(event.runId),
        requestedAlias: event.requestedAlias,
        resolvedProvider: event.resolvedProvider,
        resolvedModel: event.resolvedModel,
        rationale: event.rationale,
        classifierStage: event.classifierStage,
        status: event.status,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        cachedInputTokens: event.cachedInputTokens,
        virtualCostUsd: event.virtualCostUsd,
        actualCostUsd: event.actualCostUsd,
        ts: event.ts,
        completedAt: event.completedAt,
      })),
    } satisfies ThreadRoutingResponse;
  });

  const getUsage = Effect.fn("RoutingService.getUsage")(
    function* (): Effect.fn.Return<RoutingUsageResponse> {
      const { config: active } = yield* config.current;
      const liveProviders = yield* providers.getProviders;
      const liveSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      const now = yield* Clock.currentTimeMillis;
      return buildRoutingUsageSummary({
        config: active,
        providers: liveProviders,
        settings: liveSettings,
        cooldowns,
        now,
        monitorActive: active.behavior.balance_usage,
      });
    },
  );

  const refreshUsage = Effect.fn("RoutingService.refreshUsage")(
    function* (): Effect.fn.Return<RoutingUsageResponse> {
      yield* pollProviderUsage({ fresh: true });
      return yield* getUsage();
    },
  );

  return {
    resolveForCommand,
    resolveCrossProviderFallbackForCommand,
    applyPromptDirectives,
    hasDefaultEffortOverride,
    applyDefaultEffort,
    getStoredDecision: store.getDecision,
    listAliases,
    getOverview,
    getConfigSnapshot,
    getUsage,
    refreshUsage,
    reloadConfig,
    updateBehavior,
    autoconfigureConfig,
    getThreadRouting,
    awaitCursor,
    notifyCursor,
    notifyTurnCompleted,
  };
});

export class RoutingService extends Context.Service<
  RoutingService,
  Effect.Success<ReturnType<typeof make>>
>()("t3/routing/service/RoutingService") {
  static readonly layer = Layer.effect(RoutingService, make());
  static readonly layerWithClassifier = (
    classifier: Stage2Classifier,
    leaderboardFetcher?: typeof fetch,
  ) => Layer.effect(RoutingService, make(classifier, leaderboardFetcher));
}
