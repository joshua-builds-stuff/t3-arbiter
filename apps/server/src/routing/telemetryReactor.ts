import {
  CommandId,
  MessageId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import {
  isTerminalRunStatus,
  ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import { PersistenceDecodeError } from "../persistence/Errors.ts";
import { CooldownStore, type RecordUsageLimitInput } from "./cooldown.ts";
import { calculateTurnCost } from "./pricing.ts";
import { isNonMutatingTurnItem, isRefusalFailure, isRefusalNotice } from "./refusal.ts";
import { decodeRoutingAxes, RoutingService } from "./service.ts";
import { RoutingStore, type RoutingDecision } from "./store.ts";
import { RoutingConfigStore } from "./watcher.ts";

const initialMessageSuffix = ":initial-message";
const isProjectionReadError = Schema.is(ProjectionStoreReadError);
const isEventReadError = Schema.is(EventStoreReadEventsError);
const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);
const isReplayDecodeFailure = (error: EventSinkV2Error | SqlError) =>
  isEventReadError(error.cause) && isPersistenceDecodeError(error.cause.cause);
const valuesJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeValues = Schema.encodeEffect(valuesJson);
const decodeValues = Schema.decodeEffect(valuesJson);
const backoff = Schedule.exponential("25 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(5))),
  ),
);

interface RunRefusalState {
  refusalReason: string | null;
  hasMutatingActivity: boolean;
  userPromptText: string | null;
}

const initialRunRefusalState = (): RunRefusalState => ({
  refusalReason: null,
  hasMutatingActivity: false,
  userPromptText: null,
});

function trackTurnItem(state: RunRefusalState, item: OrchestrationV2TurnItem) {
  if (!isNonMutatingTurnItem(item)) state.hasMutatingActivity = true;
  if (item.type === "user_message" && item.text.trim()) state.userPromptText ??= item.text;
  if (item.type === "system_notice" && isRefusalNotice(`${item.title ?? ""} ${item.message}`)) {
    state.refusalReason ??= item.message || item.title;
  }
  if (item.type === "error" && isRefusalFailure(item.failure)) {
    state.refusalReason ??= item.failure.message;
  }
}

export const TelemetryReactorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* RoutingStore;
    const routing = yield* RoutingService;
    const eventSink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    const config = yield* RoutingConfigStore;
    const cooldowns = yield* CooldownStore;
    const threads = yield* ThreadManagementService;
    const refusalStates = new Map<RunId, RunRefusalState>();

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

    const fallbackOnTerminalRun = Effect.fn("RoutingTelemetry.fallbackOnTerminalRun")(function* ({
      event,
    }: OrchestrationV2StoredEvent) {
      if (event.type !== "run.updated") return;
      const run = event.payload;
      if (run.status !== "completed" && run.status !== "failed") return;
      const { config: current } = yield* config.current;
      if (!current.behavior.fallback_on_refusal || current.behavior.max_refusal_fallbacks === 0)
        return;

      let state = refusalStates.get(run.id);
      const refused = isRefusalFailure("failure" in run ? run.failure : undefined);
      if (
        state?.hasMutatingActivity ||
        (state !== undefined && !refused && state.refusalReason === null)
      ) {
        return;
      }
      const existing = yield* store.getRoutingEventByRunId(run.id);
      if (existing === null || existing.status !== "dispatched") return;
      // A concrete message can inherit ledger attribution from the thread without being Arbiter-routed.
      const decision = yield* store.getDecision(existing.commandId);
      if (decision === null) return;
      const prior =
        decision.excludedProvidersJson == null
          ? []
          : yield* decodeValues(decision.excludedProvidersJson);
      const excludedProviders = [...prior, run.providerInstanceId];
      if (excludedProviders.length > current.behavior.max_refusal_fallbacks) return;

      if (state === undefined) {
        // After restart, earlier turn items may already be behind the saved cursor.
        const projected = yield* projections.getThreadRecords(event.threadId, ["turnItems"], {
          turnItemRunIds: [run.id],
        });
        state = initialRunRefusalState();
        for (const item of projected.turnItems) trackTurnItem(state, item);
      }
      if (state.hasMutatingActivity || (!refused && state.refusalReason === null)) return;
      const thread = yield* projections.getThreadShell(event.threadId);
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
      const message = yield* projections.getRunMessage(event.threadId, run.id);
      const prompt = message?.text || state.userPromptText;
      if (!prompt?.trim()) return;

      const commandId = CommandId.make(`arbiter-refusal-fallback:${run.id}`);
      const committed = yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runHead);
      if (Option.isSome(committed)) return;
      const fallback = yield* routing.resolveCrossProviderFallbackForCommand(commandId, {
        requestedAlias: decision.requestedAlias,
        axes: decision.axesJson === null ? {} : yield* decodeRoutingAxes(decision.axesJson),
        excludedProviders,
        fallbackFrom: run.id,
        projectId: thread.projectId,
      });
      if (fallback === null) return;

      yield* threads.dispatch({
        commandId,
        type: "message.dispatch",
        createdBy: "system",
        creationSource: "server",
        threadId: event.threadId,
        messageId: MessageId.make(commandId),
        modelSelection: fallback.modelSelection,
        text: yield* routing.applyPromptDirectives(prompt),
        attachments: message?.attachments ?? [],
        ...(message?.context === undefined ? {} : { context: message.context }),
        ...(run.freshContext === undefined ? {} : { freshContext: run.freshContext }),
        ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
        dispatchMode: { type: "queue_after_active" },
      });
      yield* Effect.logInfo("Dispatched Arbiter refusal fallback", {
        runId: run.id,
        commandId,
        fromProvider: run.providerInstanceId,
        toProvider: fallback.modelSelection.instanceId,
        model: fallback.modelSelection.model,
      });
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
          if (decision !== null) {
            yield* writeThreadRouting(stored, decision);
            if (!refusalStates.has(run.id)) refusalStates.set(run.id, initialRunRefusalState());
          }
          return;
        }
        case "run.updated": {
          const run = event.payload;
          const state = refusalStates.get(run.id);
          if (state !== undefined && "failure" in run && isRefusalFailure(run.failure)) {
            state.refusalReason ??= "Provider refusal";
          }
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
          const runId = event.runId ?? event.payload.runId;
          if (runId === null) return;
          const state = refusalStates.get(runId);
          if (state !== undefined) trackTurnItem(state, event.payload);
          if (event.payload.type !== "error") return;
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

    const tryRefusalFallback = (stored: OrchestrationV2StoredEvent) => {
      const { event } = stored;
      if (event.type !== "run.updated" || !isTerminalRunStatus(event.payload.status)) {
        return Effect.void;
      }
      // Dispatch outside the ledger transaction, before advancing the cursor. On replay the same
      // command receipt prevents a second dispatch if the process stopped after the first commit.
      return fallbackOnTerminalRun(stored).pipe(
        Effect.timeout("5 seconds"),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Arbiter refusal fallback could not be dispatched", {
                runId: event.payload.id,
                sequence: stored.sequence,
              }),
        ),
      );
    };

    const process = (stored: OrchestrationV2StoredEvent) =>
      tryRefusalFallback(stored).pipe(
        Effect.andThen(store.withCursorTransaction(stored.sequence, () => handle(stored))),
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
          }).pipe(Effect.andThen(store.withCursorTransaction(stored.sequence, () => Effect.void)));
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
        Effect.tap(() => {
          const { event } = stored;
          if (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) {
            refusalStates.delete(event.payload.id);
            return routing.notifyTurnCompleted();
          }
          return Effect.void;
        }),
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
