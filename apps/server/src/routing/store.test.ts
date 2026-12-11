import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { calculateTurnCost, type TurnCostInput } from "./pricing.ts";
import {
  RoutingStore,
  type RoutingDecision,
  type RoutingEventInput,
  type ThreadRoutingRecord,
} from "./store.ts";

const withTempDirectory = <A, E, R>(
  use: (directory: string, path: Path.Path) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-" });
    return yield* use(directory, path);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const withStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  withTempDirectory((directory, path) =>
    effect.pipe(Effect.provide(RoutingStore.layerForFile(path.join(directory, "routing.sqlite")))),
  );

const decision: RoutingDecision = {
  commandId: "command-1",
  requestedAlias: "auto",
  resolvedProvider: "codex",
  resolvedModel: "gpt-5.3-codex",
  rationale: "Default route",
  axesJson: null,
  classifierStage: "heuristic",
  classifierModel: null,
  classifierLatencyMs: null,
  billing: "subscription",
  configEpoch: "epoch-1",
  ts: 1_000,
};

const event: RoutingEventInput = {
  commandId: decision.commandId,
  runId: "run-1",
  threadId: "thread-1",
  requestedAlias: decision.requestedAlias,
  resolvedProvider: decision.resolvedProvider,
  resolvedModel: decision.resolvedModel,
  rationale: decision.rationale,
  classifierStage: decision.classifierStage,
  billing: decision.billing,
  ts: decision.ts,
  status: "dispatched",
};

const uiRoute: ThreadRoutingRecord = {
  threadId: event.threadId,
  lastSequence: 12,
  lastAlias: "ui",
  resolvedProvider: "cursor",
  resolvedModel: "grok-4.7",
  rationale: "UI route",
  axesJson: '{"domain":"ui"}',
  updatedAt: 1_100,
};

describe("RoutingStore", () => {
  it.effect("keeps routing transactions isolated from the state SQLite client", () =>
    withTempDirectory((directory, path) => {
      const routing = RoutingStore.layerForFile(path.join(directory, "routing.sqlite"));
      const state = NodeSqliteClient.layer({ filename: path.join(directory, "statev2.sqlite") });
      return Effect.gen(function* () {
        const store = yield* RoutingStore;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE state_only (id INTEGER PRIMARY KEY)`;
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO state_only VALUES (1)`;
              yield* store.withCursorTransaction(7, () => store.insertRoutingEventIgnore(event));
              return yield* Effect.fail("roll back state");
            }),
          )
          .pipe(Effect.result);

        expect(result).toMatchObject({ _tag: "Failure", failure: "roll back state" });
        expect(yield* sql`SELECT id FROM state_only`).toEqual([]);
        expect(yield* store.getCursor()).toBe(7);
        expect(yield* store.getRoutingEventByRunId(event.runId)).toMatchObject(event);
        expect(yield* sql`SELECT name FROM sqlite_schema WHERE name LIKE 'routing_%'`).toEqual([]);
      }).pipe(Effect.provide(Layer.merge(routing, state)));
    }),
  );

  it.effect("returns the first persisted decision for the same command", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* RoutingStore;
        const alternative = { ...decision, resolvedModel: "gpt-6.2-sol" };
        expect(yield* store.getDecision(decision.commandId)).toBeNull();
        const persisted = { ...decision, excludedProvidersJson: null, fallbackFrom: null };
        expect(yield* store.getOrInsertDecision(decision)).toEqual(persisted);
        expect(yield* store.getOrInsertDecision(alternative)).toEqual(persisted);
        expect(yield* store.getDecision(decision.commandId)).toEqual(persisted);
      }),
    ),
  );

  it.effect("adds fallback provenance to an existing routing database", () =>
    withTempDirectory((directory, path) => {
      const filename = path.join(directory, "routing.sqlite");
      const legacy = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE routing_decisions (
          command_id TEXT PRIMARY KEY, requested_alias TEXT NOT NULL,
          resolved_provider TEXT NOT NULL, resolved_model TEXT NOT NULL,
          rationale TEXT NOT NULL, axes_json TEXT, classifier_stage TEXT NOT NULL,
          classifier_model TEXT, classifier_latency_ms INTEGER, billing TEXT NOT NULL,
          config_epoch TEXT NOT NULL, ts INTEGER NOT NULL
        )`;
        yield* sql`INSERT INTO routing_decisions VALUES (
          ${decision.commandId}, ${decision.requestedAlias}, ${decision.resolvedProvider},
          ${decision.resolvedModel}, ${decision.rationale}, NULL, ${decision.classifierStage},
          NULL, NULL, ${decision.billing}, ${decision.configEpoch}, ${decision.ts}
        )`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      const fallback = {
        ...decision,
        commandId: "fallback-command",
        excludedProvidersJson: '["claudeAgent"]',
        fallbackFrom: "refused-run",
      };
      const layer = RoutingStore.layerForFile(filename);
      return Effect.gen(function* () {
        yield* legacy;
        yield* Effect.gen(function* () {
          const store = yield* RoutingStore;
          expect(yield* store.getDecision(decision.commandId)).toEqual({
            ...decision,
            excludedProvidersJson: null,
            fallbackFrom: null,
          });
          yield* store.getOrInsertDecision(fallback);
        }).pipe(Effect.provide(layer));
        yield* Effect.gen(function* () {
          const store = yield* RoutingStore;
          expect(yield* store.getDecision(fallback.commandId)).toEqual(fallback);
        }).pipe(Effect.provide(layer));
      });
    }),
  );

  it.effect("commits the cursor with routing writes and rolls both back on failure", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* RoutingStore;
        expect(yield* store.getCursor()).toBeNull();
        expect(yield* store.initCursorIfMissing(10)).toBe(10);
        expect(yield* store.initCursorIfMissing(20)).toBe(10);

        const failed = yield* store
          .withCursorTransaction(11, () =>
            Effect.gen(function* () {
              yield* store.insertRoutingEventIgnore(event);
              yield* store.upsertThreadRoutingMonotonic(uiRoute);
              yield* store.upsertTurnUsageAndRecompute(
                event.runId,
                { providerTurnId: "rolled-back-turn", inputTokens: 500, usageStatus: "complete" },
                calculateTurnCost,
              );
              return yield* Effect.fail("reactor failure");
            }),
          )
          .pipe(Effect.result);
        expect(failed).toMatchObject({ _tag: "Failure", failure: "reactor failure" });
        expect(yield* store.getCursor()).toBe(10);
        expect(yield* store.getRoutingEventByRunId(event.runId)).toBeNull();
        expect(yield* store.getThreadRouting(event.threadId)).toBeNull();

        yield* store.withCursorTransaction(11, () =>
          Effect.gen(function* () {
            yield* store.insertRoutingEventIgnore(event);
            yield* store.upsertTurnUsageAndRecompute(
              event.runId,
              { providerTurnId: "committed-turn", inputTokens: 100, usageStatus: "complete" },
              calculateTurnCost,
            );
          }),
        );
        expect(yield* store.getCursor()).toBe(11);
        expect(yield* store.getRoutingEventByRunId(event.runId)).toMatchObject({
          inputTokens: 100,
        });
        for (const sequence of [9, 11]) {
          const result = yield* store.withCursorTransaction(sequence, () =>
            store.finalizeRunStatus(event.runId, { status: "failed", completedAt: 2_000 }),
          );
          expect(result).toBeUndefined();
        }
        expect(yield* store.getCursor()).toBe(11);
        expect(yield* store.getRoutingEventByRunId(event.runId)).toMatchObject({
          status: "dispatched",
        });
      }),
    ),
  );

  it.effect("keeps a newer UI route when an older auto launch or clear is replayed", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* RoutingStore;
        yield* store.upsertThreadRoutingMonotonic(uiRoute);
        yield* store.upsertThreadRoutingMonotonic({
          ...uiRoute,
          lastSequence: 11,
          lastAlias: "auto",
          resolvedProvider: "codex",
          resolvedModel: "gpt-5.3-codex",
        });
        yield* store.clearThreadRoutingMonotonic(uiRoute.threadId, 11);
        expect(yield* store.getThreadRouting(uiRoute.threadId)).toEqual(uiRoute);
        yield* store.clearThreadRoutingMonotonic(uiRoute.threadId, 12);
        expect(yield* store.getThreadRouting(uiRoute.threadId)).toBeNull();
      }),
    ),
  );

  it.effect("replaces duplicate turn snapshots and recomputes the rollup after reopening", () =>
    withTempDirectory((directory, path) => {
      const layer = RoutingStore.layerForFile(path.join(directory, "routing.sqlite"));
      const firstTurn = {
        providerTurnId: "turn-1",
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 40,
        reasoningTokens: 10,
        usageStatus: "complete",
      } as const;
      const secondTurn = {
        providerTurnId: "turn-2",
        inputTokens: 80,
        outputTokens: 10,
        cachedInputTokens: 20,
        reasoningTokens: 5,
        usageStatus: "complete",
      } as const;
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const store = yield* RoutingStore;
          yield* store.insertRoutingEventIgnore(event);
          yield* store.upsertTurnUsageAndRecompute(event.runId, firstTurn, calculateTurnCost);
          yield* store.upsertTurnUsageAndRecompute(event.runId, secondTurn, calculateTurnCost);
        }).pipe(Effect.provide(layer));

        yield* Effect.gen(function* () {
          const store = yield* RoutingStore;
          const preview = yield* store.getRoutingEventByRunId(event.runId);
          expect(preview?.usageStatus).toBe("complete");
          yield* store.upsertTurnUsageAndRecompute(event.runId, secondTurn, calculateTurnCost);
          expect(yield* store.getRoutingEventByRunId(event.runId)).toMatchObject({
            inputTokens: 180,
            outputTokens: 30,
            cachedInputTokens: 60,
            cacheCreationTokens: 0,
            reasoningTokens: 15,
            usageStatus: "complete",
            virtualCostUsd: expect.closeTo(0.0006405, 9),
            actualCostUsd: 0,
            costSource: "modelPriced",
          });
          yield* store.upsertTurnUsageAndRecompute(
            event.runId,
            { ...firstTurn, inputTokens: 110, usageStatus: "partial" },
            calculateTurnCost,
          );
          expect(yield* store.getRoutingEventByRunId(event.runId)).toMatchObject({
            inputTokens: 190,
            usageStatus: "partial",
          });
        }).pipe(Effect.provide(layer));
      });
    }),
  );

  it.effect("retains root nodes from both steering attempts and excludes subagent nodes", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* RoutingStore;
        expect(yield* store.hasRunRootNodes(event.runId)).toBe(false);
        yield* store.addRunRootNode(event.runId, "attempt-1-root");
        yield* store.addRunRootNode(event.runId, "attempt-2-root");
        yield* store.addRunRootNode(event.runId, "attempt-2-root");
        expect(yield* store.hasRunRootNodes(event.runId)).toBe(true);
        expect(yield* store.isRunRootNode(event.runId, "attempt-1-root")).toBe(true);
        expect(yield* store.isRunRootNode(event.runId, "attempt-2-root")).toBe(true);
        expect(yield* store.isRunRootNode(event.runId, "subagent-node")).toBe(false);
        expect(yield* store.hasRunRootNodes("another-run")).toBe(false);
      }),
    ),
  );

  it.effect("reads the latest 20 events with the current route and run updates", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* RoutingStore;
        yield* store.upsertThreadRoutingMonotonic(uiRoute);
        for (let index = 0; index < 21; index++) {
          yield* store.insertRoutingEventIgnore({
            ...event,
            runId: `run-${index}`,
            commandId: `command-${index}`,
            ts: event.ts + index,
          });
        }
        yield* store.insertRoutingEventIgnore({ ...event, runId: "duplicate-command" });
        yield* store.insertRoutingEventIgnore({ ...event, commandId: "duplicate-run" });
        yield* store.updateRunTargetModel("run-20", "claudeAgent", "claude-sonnet-4-6");
        yield* store.finalizeRunStatus("run-20", { status: "failed", completedAt: event.ts });
        yield* store.recordRunError("run-20", { errorClass: "usage_limit", errorMessage: "Quota" });
        expect(yield* store.getRoutingEventByRunId("duplicate-command")).toBeNull();

        const detail = yield* store.getThreadRoutingDetail(event.threadId);
        expect(detail.current).toEqual(uiRoute);
        expect(detail.recentEvents).toHaveLength(20);
        expect(detail.recentEvents[0]).toMatchObject({
          runId: "run-20",
          resolvedProvider: "claudeAgent",
          resolvedModel: "claude-sonnet-4-6",
          status: "failed",
          completedAt: event.ts,
          latencyMs: 0,
          errorClass: "usage_limit",
          errorMessage: "Quota",
        });
        expect(detail.recentEvents.at(-1)?.runId).toBe("run-1");
      }),
    ),
  );

  it.effect(
    "ranks routes, folds the tail and excludes unavailable usage from cache hit rates",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* RoutingStore;
          const now = 10_000;
          const seed = (id: string, fields: Partial<RoutingEventInput>) =>
            store.insertRoutingEventIgnore({
              ...event,
              commandId: id,
              runId: id,
              ts: now - 100,
              status: "completed",
              ...fields,
            });
          for (let index = 0; index < 12; index++) {
            yield* seed(`top-${index}`, {
              threadId: `thread-${index}`,
              resolvedModel: `model-${index}`,
              inputTokens: 100,
              outputTokens: 10,
              cachedInputTokens: 50,
              usageStatus: "complete",
              virtualCostUsd: 20 - index,
            });
          }
          yield* seed("duplicate-thread", {
            threadId: "thread-1",
            resolvedModel: "model-1",
            usageStatus: "complete",
            ts: now - 20,
            rationale: "Most recent run for this thread",
          });
          yield* seed("tail-metered", {
            threadId: "thread-tail",
            resolvedModel: "tail-metered",
            inputTokens: 200,
            outputTokens: 20,
            cachedInputTokens: 20,
            usageStatus: "partial",
            status: "failed",
            actualCostUsd: 1,
            virtualCostUsd: 1,
          });
          yield* seed("tail-cursor", {
            threadId: "thread-tail",
            resolvedProvider: "cursor",
            resolvedModel: "grok-4.7",
            inputTokens: 800,
            usageStatus: "unavailable",
            ts: now - 10,
          });
          yield* seed("tail-antigravity", {
            threadId: "thread-antigravity",
            resolvedProvider: "antigravity",
            resolvedModel: "gemini-3.1-pro-preview",
            usageStatus: "unavailable",
          });
          yield* seed("past", { ts: now - 1_001 });
          yield* seed("future", { ts: now + 1 });

          const overview = yield* store.getOverview(1_000, now);
          expect(overview.kpis).toEqual({
            requests: 16,
            sessions: 14,
            tokens: 2_340,
            inputTokens: 2_200,
            outputTokens: 140,
            cachedInputTokens: 620,
            actualCostUsd: 1,
            virtualCostUsd: 175,
            cacheHitRate: 620 / 1_400,
            usageCoverage: { reportedRequests: 14, totalRequests: 16 },
            errorRate: 1 / 16,
          });
          expect(overview.edges).toHaveLength(13);
          expect(overview.edges.slice(0, 2).map((edge) => edge.resolvedModel)).toEqual([
            "model-1",
            "model-0",
          ]);
          expect(overview.edges[0]?.recentThreads).toEqual([
            {
              threadId: "thread-1",
              ts: now - 20,
              rationale: "Most recent run for this thread",
              status: "completed",
            },
          ]);
          expect(overview.edges.at(-1)).toMatchObject({
            requestedAlias: "__other__",
            resolvedProvider: "other",
            resolvedModel: "other",
            isRemainder: true,
            requests: 3,
            sessions: 2,
            tokens: 1_020,
            actualCostUsd: 1,
            virtualCostUsd: 1,
            cacheHitRate: 0.1,
            errorRate: 1 / 3,
            recentThreads: [
              { threadId: "thread-tail", ts: now - 10 },
              { threadId: "thread-antigravity", ts: now - 100 },
            ],
          });
          const empty = yield* store.getOverview(1_000, now + 5_000);
          expect(empty.kpis).toMatchObject({ requests: 0, cacheHitRate: null, errorRate: 0 });
          expect(empty.edges).toEqual([]);
        }),
      ),
  );
});

describe("calculateTurnCost", () => {
  const base: TurnCostInput = {
    provider: "claudeAgent",
    model: "claude-sonnet-4-6",
    billing: "subscription",
    inputTokens: 10_000,
    outputTokens: 1_000,
    cachedInputTokens: 6_000,
    cacheCreationTokens: 3_000,
    reasoningTokens: 500,
    reportedCostUsd: null,
    usageStatus: "complete",
  };

  it("prices Claude's cache reads and writes without counting either twice", () => {
    // 1k uncached at $3/M, 6k reads at $0.30/M, 3k writes at $3.75/M, 1k output at $15/M.
    const expected = 0.03105;
    expect(calculateTurnCost(base)).toEqual({
      actualCostUsd: 0,
      virtualCostUsd: expect.closeTo(expected, 9),
      costSource: "modelPriced",
    });
    expect(calculateTurnCost({ ...base, billing: "metered" })).toEqual({
      actualCostUsd: expect.closeTo(expected, 9),
      virtualCostUsd: expect.closeTo(expected, 9),
      costSource: "modelPriced",
    });
    expect(calculateTurnCost({ ...base, billing: "metered", reportedCostUsd: 0 })).toEqual({
      actualCostUsd: 0,
      virtualCostUsd: expect.closeTo(expected, 9),
      costSource: "providerReported",
    });
    expect(calculateTurnCost({ ...base, reportedCostUsd: 2 }).costSource).toBe("modelPriced");
  });

  it("prices Codex cache reads and includes reasoning only once", () => {
    expect(
      calculateTurnCost({
        ...base,
        provider: "codex",
        model: "gpt-5.3-codex",
        cacheCreationTokens: 0,
        billing: "metered",
        reportedCostUsd: 0.03,
      }),
    ).toEqual({
      actualCostUsd: 0.03,
      virtualCostUsd: expect.closeTo(0.02205, 9),
      costSource: "providerReported",
    });
  });

  it.each([
    ["cursor", "grok-4.7"],
    ["antigravity", "gemini-3.1-pro-preview"],
  ])("leaves %s usage unavailable even when a cost is present", (provider, model) => {
    expect(
      calculateTurnCost({
        ...base,
        provider,
        model,
        billing: "metered",
        usageStatus: "unavailable",
        reportedCostUsd: 0.5,
      }),
    ).toEqual({ actualCostUsd: 0, virtualCostUsd: 0, costSource: "unpriced" });
  });

  it("uses case-normalized exact overrides with a separate cache write rate", () => {
    const input = {
      ...base,
      model: " Claude-Sonnet-4-6 ",
      overrides: {
        " CLAUDE-SONNET-4-6 ": {
          inputCostPerMillionTokens: 10,
          outputCostPerMillionTokens: 20,
          cacheReadCostPerMillionTokens: 1,
          cacheWriteCostPerMillionTokens: 40,
        },
      },
    };
    expect(calculateTurnCost(input)).toEqual({
      actualCostUsd: 0,
      virtualCostUsd: expect.closeTo(0.156, 9),
      costSource: "modelPriced",
    });
    expect(
      calculateTurnCost({ ...input, model: "claude-sonnet-4-6[1m]" }).virtualCostUsd,
    ).toBeCloseTo(0.03105, 9);
  });
});
