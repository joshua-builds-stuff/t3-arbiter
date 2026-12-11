import {
  ClaudeSettings,
  ProviderInstanceId,
  RoutingAxes,
  RunId,
  ThreadId,
  isProviderAvailable,
  type ProjectId,
  type RoutingAliasesResponse,
  type RoutingConfigResponse,
  type RoutingOverviewResponse,
  type RoutingReloadResponse,
  type RoutingWindow,
  type ThreadRoutingResponse,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ServerConfig } from "../config.ts";
import type { EventSinkV2Shape } from "../orchestration-v2/EventSink.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeClaudeClassifier, type Stage2Classifier } from "./claudeClassifier.ts";
import { redactRoutingYaml } from "./config.ts";
import { CooldownStore } from "./cooldown.ts";
import { listRoutingAliases, makeProviderAvailabilityChecker, resolveRoute } from "./engine.ts";
import type { RoutingAttachmentHint } from "./heuristics.ts";
import { RoutingStore, type RoutingDecision } from "./store.ts";
import { RoutingConfigStore } from "./watcher.ts";

interface CommandRoutingInput {
  readonly alias: string;
  readonly prompt?: string | undefined;
  readonly title?: string | undefined;
  readonly projectId: ProjectId;
  readonly projectWorkspaceRoot?: string | undefined;
  readonly attachments?: ReadonlyArray<RoutingAttachmentHint> | undefined;
}

const windowHours = { "24h": 24, "72h": 72, "7d": 168 } satisfies Record<RoutingWindow, number>;

const routingAxesJson = Schema.fromJsonString(RoutingAxes);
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

const make = Effect.fn("RoutingService.make")(function* (classifier?: Stage2Classifier) {
  const config = yield* RoutingConfigStore;
  const store = yield* RoutingStore;
  const cooldowns = yield* CooldownStore;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const { stateDir } = yield* ServerConfig;
  const scope = yield* Effect.scope;
  const classifierContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof makeClaudeClassifier>>>();
  const cursor = yield* SubscriptionRef.make(0);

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

  const inFlight = new Map<
    string,
    Deferred.Deferred<
      Effect.Success<ReturnType<typeof decide>>,
      Effect.Error<ReturnType<typeof decide>>
    >
  >();

  const resolveForCommand = Effect.fn("RoutingService.resolveForCommand")(function* (
    commandId: string,
    input: CommandRoutingInput,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = inFlight.get(commandId);
        if (existing !== undefined) return yield* restore(Deferred.await(existing));

        const pending = Deferred.makeUnsafe<
          Effect.Success<ReturnType<typeof decide>>,
          Effect.Error<ReturnType<typeof decide>>
        >();
        inFlight.set(commandId, pending);
        // All callers can disconnect while the service-scoped worker finishes persisting the decision.
        yield* restore(decide(commandId, input)).pipe(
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

  return {
    resolveForCommand,
    getStoredDecision: store.getDecision,
    listAliases,
    getOverview,
    getConfigSnapshot,
    reloadConfig,
    getThreadRouting,
    awaitCursor,
    notifyCursor,
  };
});

export class RoutingService extends Context.Service<
  RoutingService,
  Effect.Success<ReturnType<typeof make>>
>()("t3/routing/service/RoutingService") {
  static readonly layer = Layer.effect(RoutingService, make());
  static readonly layerWithClassifier = (classifier: Stage2Classifier) =>
    Layer.effect(RoutingService, make(classifier));
}
