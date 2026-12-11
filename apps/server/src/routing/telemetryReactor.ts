import type { OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { isSqlError, type SqlError } from "effect/sql/SqlError";

import {
  EventSinkStreamError,
  EventSinkV2,
  type EventSinkV2Error,
} from "../orchestration-v2/EventSink.ts";
import { EventStoreReadEventsError } from "../orchestration-v2/EventStore.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";
import { PersistenceDecodeError } from "../persistence/Errors.ts";
import { CooldownStore, type RecordUsageLimitInput } from "./cooldown.ts";
import { calculateTurnCost } from "./pricing.ts";
import { decodeRoutingAxes, RoutingService } from "./service.ts";
import { RoutingStore, type RoutingDecision } from "./store.ts";
import { RoutingConfigStore } from "./watcher.ts";

const initialMessageSuffix = ":initial-message";
const isProjectionReadError = Schema.is(ProjectionStoreReadError);
const isEventReadError = Schema.is(EventStoreReadEventsError);
const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);
const isReplayDecodeFailure = (error: EventSinkV2Error | SqlError) =>
  isEventReadError(error.cause) && isPersistenceDecodeError(error.cause.cause);
const encodeValues = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const backoff = Schedule.exponential("25 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(5))),
  ),
);

export const TelemetryReactorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* RoutingStore;
    const routing = yield* RoutingService;
    const eventSink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    const config = yield* RoutingConfigStore;
    const cooldowns = yield* CooldownStore;

    const findRunDecision = Effect.fn("RoutingTelemetry.findRunDecision")(function* (
      commandId: string | null,
    ) {
      if (commandId === null) return null;
      const direct = yield* store.getDecision(commandId);
      if (direct !== null || !commandId.endsWith(initialMessageSuffix)) return direct;
      return yield* store.getDecision(commandId.slice(0, -initialMessageSuffix.length));
    });

    const writeThreadRouting = (
      { event, sequence }: OrchestrationV2StoredEvent,
      decision: RoutingDecision,
    ) =>
      store.upsertThreadRoutingMonotonic({
        threadId: event.threadId,
        lastSequence: sequence,
        lastAlias: decision.requestedAlias,
        resolvedProvider: decision.resolvedProvider,
        resolvedModel: decision.resolvedModel,
        rationale: decision.rationale,
        axesJson: decision.axesJson,
        updatedAt: DateTime.toEpochMillis(event.occurredAt),
      });

    const handle = Effect.fn("RoutingTelemetry.handle")(function* (
      stored: OrchestrationV2StoredEvent,
    ) {
      const { event, commandId, sequence } = stored;
      switch (event.type) {
        case "thread.created": {
          if (commandId === null) return;
          const decision = yield* store.getDecision(commandId);
          if (decision !== null) yield* writeThreadRouting(stored, decision);
          return;
        }
        case "run.created": {
          const run = event.payload;
          const decision = yield* findRunDecision(commandId);
          const cfg = (yield* config.current).config;
          const attribution = yield* Effect.gen(function* () {
            if (decision !== null) return decision;
            const active = yield* store.getThreadRouting(event.threadId);
            if (active === null) return null;
            if (
              active.resolvedProvider !== run.providerInstanceId ||
              active.resolvedModel !== run.modelSelection.model
            ) {
              yield* store.clearThreadRoutingMonotonic(event.threadId, sequence);
              return null;
            }
            return {
              commandId: commandId ?? `run:${run.id}`,
              requestedAlias: active.lastAlias,
              rationale: `pinned: ${active.rationale}`,
              axesJson: active.axesJson,
              classifierStage: "pinned" as const,
              classifierModel: null,
              classifierLatencyMs: null,
              billing: cfg.providers[run.providerInstanceId]?.billing ?? "subscription",
            } satisfies Pick<
              RoutingDecision,
              | "commandId"
              | "requestedAlias"
              | "rationale"
              | "axesJson"
              | "classifierStage"
              | "classifierModel"
              | "classifierLatencyMs"
              | "billing"
            >;
          });
          if (attribution === null) return;

          const axes =
            attribution.axesJson === null
              ? undefined
              : yield* decodeRoutingAxes(attribution.axesJson);
          const thread = yield* projections.getThreadShell(event.threadId);
          yield* store.insertRoutingEventIgnore({
            ...attribution,
            runId: run.id,
            threadId: event.threadId,
            projectId: thread?.projectId ?? null,
            ts: DateTime.toEpochMillis(run.requestedAt),
            resolvedProvider: run.providerInstanceId,
            resolvedModel: run.modelSelection.model,
            domain: axes?.domain ?? null,
            difficulty: axes?.difficulty ?? null,
            capabilitiesJson:
              axes?.capabilities === undefined ? null : yield* encodeValues(axes.capabilities),
            tagsJson: axes?.tags === undefined ? null : yield* encodeValues(axes.tags),
            status: "dispatched",
          });
          if (run.rootNodeId !== null) yield* store.addRunRootNode(run.id, run.rootNodeId);
          if (decision !== null) yield* writeThreadRouting(stored, decision);
          return;
        }
        case "run.updated": {
          const run = event.payload;
          const existing = yield* store.getRoutingEventByRunId(run.id);
          if (existing === null) return;
          if (run.rootNodeId !== null) yield* store.addRunRootNode(run.id, run.rootNodeId);
          if (
            existing.resolvedProvider !== run.providerInstanceId ||
            existing.resolvedModel !== run.modelSelection.model
          ) {
            yield* store.updateRunTargetModel(
              run.id,
              run.providerInstanceId,
              run.modelSelection.model,
            );
          }
          if (isTerminalRunStatus(run.status)) {
            yield* store.finalizeRunStatus(run.id, {
              status: run.status,
              completedAt: DateTime.toEpochMillis(run.completedAt ?? event.occurredAt),
            });
          }
          return;
        }
        case "provider-turn.updated": {
          const runId = event.runId;
          const turn = event.payload;
          const usage = turn.turnTokenUsage;
          if (runId === undefined || turn.runAttemptId === null || usage?.localCommand === true)
            return;
          const existing = yield* store.getRoutingEventByRunId(runId);
          if (existing === null || event.threadId !== existing.threadId) return;
          if (
            (yield* store.hasRunRootNodes(runId)) &&
            !(yield* store.isRunRootNode(runId, turn.nodeId))
          )
            return;
          if (usage === undefined && (turn.status === "pending" || turn.status === "running"))
            return;

          const { config: current } = yield* config.current;
          yield* store.upsertTurnUsageAndRecompute(
            runId,
            {
              providerTurnId: turn.id,
              inputTokens: usage?.inputTokens ?? 0,
              outputTokens: usage?.outputTokens ?? 0,
              cachedInputTokens: usage?.cachedInputTokens ?? 0,
              cacheCreationTokens: usage?.cacheCreationTokens ?? 0,
              reasoningTokens: usage?.reasoningTokens ?? 0,
              usageStatus: usage?.usageStatus ?? "unavailable",
              durationMs:
                turn.startedAt === null || turn.completedAt === null
                  ? null
                  : DateTime.toEpochMillis(turn.completedAt) -
                    DateTime.toEpochMillis(turn.startedAt),
            },
            (totals) =>
              calculateTurnCost({
                ...totals,
                billing: current.providers[totals.provider]?.billing ?? totals.billing,
                overrides: current.pricing_overrides ?? {},
              }),
          );
          return;
        }
        case "turn-item.updated": {
          const runId = event.runId;
          if (runId === undefined || event.payload.type !== "error") return;
          const existing = yield* store.getRoutingEventByRunId(runId);
          if (existing === null) return;
          const { failure } = event.payload;
          yield* store.recordRunError(runId, {
            errorClass: failure.class,
            errorMessage: failure.message,
          });
          if (failure.class === "usage_limit") {
            const { config: current } = yield* config.current;
            return {
              providerInstanceId: existing.resolvedProvider,
              resetAt: failure.resetAt,
              defaultCooldownMs: current.providers[existing.resolvedProvider]?.cooldown_default_ms,
              now: DateTime.toEpochMillis(event.occurredAt),
            } satisfies RecordUsageLimitInput;
          }
          return;
        }
        case "thread.model-selection-updated":
        case "thread.provider-switched": {
          const active = yield* store.getThreadRouting(event.threadId);
          const selection = event.payload.modelSelection;
          if (
            active !== null &&
            (active.resolvedProvider !== selection.instanceId ||
              active.resolvedModel !== selection.model)
          ) {
            yield* store.clearThreadRoutingMonotonic(event.threadId, sequence);
          }
          return;
        }
      }
    });

    const process = (stored: OrchestrationV2StoredEvent) =>
      store
        .withCursorTransaction(stored.sequence, () => handle(stored))
        .pipe(
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            const sqlError = isProjectionReadError(error) ? error.cause : error;
            if (
              isSqlError(sqlError) &&
              sqlError.reason._tag !== "ConstraintError" &&
              sqlError.reason._tag !== "UniqueViolation"
            ) {
              return Effect.fail(sqlError);
            }
            // The failed transaction rolled back before the poison event is marked handled.
            return Effect.logWarning("Skipping invalid routing telemetry event", {
              sequence: stored.sequence,
              type: stored.event.type,
              error,
            }).pipe(
              Effect.andThen(store.withCursorTransaction(stored.sequence, () => Effect.void)),
            );
          }),
          Effect.tapError((cause) =>
            Effect.logWarning("Retrying routing telemetry event", {
              sequence: stored.sequence,
              cause,
            }),
          ),
          Effect.retry(backoff),
          Effect.tap((cooldown) =>
            cooldown === undefined
              ? Effect.void
              : Effect.sync(() => cooldowns.recordUsageLimit(cooldown)),
          ),
          Effect.andThen(routing.notifyCursor(stored.sequence)),
        );

    // A replay page can fail before yielding any rows. Bisect bounded reads to identify
    // the exact invalid sequence without skipping earlier events from that page.
    const replayRange = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
    ): Effect.fn.Return<void, EventSinkV2Error | SqlError> {
      if (throughSequence <= afterSequence) return;
      yield* eventSink.stream({ afterSequence, throughSequence, bounded: false }).pipe(
        Stream.runForEach(process),
        Effect.catchIf(isReplayDecodeFailure, (error) =>
          Effect.gen(function* () {
            if (throughSequence - afterSequence === 1) {
              yield* Effect.logWarning("Skipping undecodable stored routing event", {
                sequence: throughSequence,
                error,
              });
              yield* store.withCursorTransaction(throughSequence, () => Effect.void);
              yield* routing.notifyCursor(throughSequence);
              return;
            }
            const middle = afterSequence + Math.floor((throughSequence - afterSequence) / 2);
            yield* replayRange(afterSequence, middle);
            yield* replayRange(middle, throughSequence);
          }),
        ),
      );
    });

    const savedCursor = Effect.gen(function* () {
      const current = yield* store.getCursor();
      if (current !== null) return current;
      return yield* store.initCursorIfMissing(yield* eventSink.latestSequence());
    });
    const initialCursor = yield* savedCursor.pipe(Effect.retry(backoff));
    yield* routing.notifyCursor(initialCursor);

    yield* Effect.gen(function* () {
      const afterSequence = yield* savedCursor;
      yield* routing.notifyCursor(afterSequence);
      yield* eventSink.stream({ afterSequence, bounded: false }).pipe(
        Stream.runForEach(process),
        Effect.catchIf(isReplayDecodeFailure, () =>
          Effect.gen(function* () {
            const saved = yield* savedCursor;
            yield* replayRange(saved, yield* eventSink.latestSequence());
          }),
        ),
      );
      return yield* new EventSinkStreamError({ afterSequence, cause: "Stream ended." });
    }).pipe(
      Effect.catchDefect((cause) => Effect.fail(new EventSinkStreamError({ cause }))),
      Effect.tapError((error) =>
        Effect.logWarning("Restarting routing telemetry stream", { error }),
      ),
      Effect.retry(backoff),
      Effect.forkScoped,
    );
  }),
);
